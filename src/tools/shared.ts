import type { AppContext } from "../context.js";
import type { CacheEntry } from "../cache/trip-cache.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { SentOp, ShareDBClient } from "../transport/sharedb.js";
import { type DaySection, resolveDay } from "../resolvers/day.js";
import { defined } from "../guards.js";
import { type DeltaOp, LINE_FORMATS, markdownToDelta } from "../rich-text.js";
import type {
  AirportEndpoint,
  Block,
  ChecklistItem,
  Geo,
  PlaceData,
  QuillDelta,
  RentalCarEndpoint,
  Section,
  TransitEndpoint,
  TripPlan,
} from "../types.js";
import { isPlaceBlock } from "../types.js";

/**
 * Per-trip mutex — serializes submits against the same trip so concurrent
 * callers can't race each other on the ShareDB version vector. Without this,
 * parallel Promise.all batches of mutations all read the cache at version N
 * simultaneously and submit stale ops that the server rejects as conflicts.
 */
const submitLocks = new Map<string, Promise<unknown>>();

async function withSubmitLock<T>(tripKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = submitLocks.get(tripKey) ?? Promise.resolve();
  // Chain regardless of whether the previous op succeeded or failed —
  // one failed op should not permanently block the queue.
  const next = prev.then(fn, fn);
  // The map always holds a never-rejecting tail so the next caller can chain
  // onto it safely. Dead promises are negligible; the map is keyed by trip.
  submitLocks.set(
    tripKey,
    next.catch(() => undefined),
  );
  return next;
}

/**
 * Run a mutation transaction against a fresh cache entry while holding the
 * per-trip lock. The callback resolves targets and constructs paths from the
 * locked snapshot, then uses `submit` for one or more batches.
 *
 * Rules:
 * - Per-trip mutex: concurrent calls on the same trip serialize automatically.
 * - When `submit` returns, the stable entry holds the server's document: our batch applied to
 *   it, or a new snapshot if anything else was committed around the batch.
 * - Server rejections, ambiguous submit failures and local apply failures invalidate the cache:
 *   Wanderlog can report an op as rejected and have applied it.
 * - Failures before the op was processed and callback errors leave the cache intact.
 */
export async function submitOp<T>(
  ctx: AppContext,
  tripKey: string,
  mutate: (entry: CacheEntry, submit: (ops: Json0Op[]) => Promise<void>) => Promise<T> | T,
): Promise<T> {
  return withSubmitLock(tripKey, async () => {
    const entry = await ctx.tripCache.getEntry(tripKey);
    let client = ctx.pool.get(tripKey);
    const submit = async (ops: Json0Op[]): Promise<void> => {
      try {
        if (!client.isSubscribed) {
          throw new WanderlogError(`Trip ${tripKey} is not subscribed`, "not_subscribed");
        }
        await submitWithRateLimitRetry(client, ops);
      } catch (err) {
        if (!isNeverProcessed(err)) {
          ctx.tripCache.invalidate(tripKey);
        }
        throw err;
      }

      try {
        ctx.tripCache.applyLocalOp(tripKey, ops, client.version);
      } catch (err) {
        ctx.tripCache.invalidate(tripKey);
        throw err;
      }
      if (!entry.outOfDate) return;

      const refresh = () => ctx.tripCache.refresh(tripKey, entry);
      try {
        await refresh().catch(refresh);
      } catch {
        // The cause may carry transport details; all the caller needs is that the write landed
        throw new WanderlogError(
          "Wanderlog accepted a change, but the trip could not be re-read afterwards, so any later steps of this request may not have been made.",
          "reread_failed",
          "Check the trip with wanderlog_get_trip, and redo only what is missing.",
        );
      }
      client = entry.client;
    };

    // Held for the whole call, rate-limit waits included, when no op is pending
    entry.writing = true;
    try {
      return await mutate(entry, submit);
    } finally {
      entry.writing = false;
    }
  });
}

const NEVER_PROCESSED_CODES = new Set(["empty_op", "rate_limited", "ws_not_open"]);

function isNeverProcessed(err: unknown): boolean {
  return err instanceof WanderlogError && NEVER_PROCESSED_CODES.has(err.code);
}

const RATE_LIMIT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000];
const VERSION_AHEAD_RETRY_MS = 750;

// A rate-limited op (code 4001) is rejected before the server processes it —
// it never acks and never applies — so resubmitting the same ops at the same
// version is safe. Every retry goes out under the first send's `src` and `seq`, so
// that a server which did apply it says so rather than applying it again. Burst mutations (e.g. an LLM building a full itinerary)
// hit the limit routinely; waiting out the window beats surfacing an error.
async function submitWithRateLimitRetry(
  client: Pick<ShareDBClient, "version" | "submit" | "lastSent">,
  ops: Json0Op[],
): Promise<void> {
  // Edits that arrive during a backoff move the client on, but not the paths in these ops
  const writtenFor = client.version;
  let attempt = 0;
  let caughtUp = false;
  let resend: SentOp | undefined;
  for (;;) {
    try {
      await client.submit(ops, writtenFor, resend);
      return;
    } catch (err) {
      const code = err instanceof WanderlogError ? err.code : undefined;
      resend = client.lastSent;
      // The server gave us this version, so whatever it checked against was behind, and a
      // moment later it may not be. ShareDB applies nothing before refusing this way
      if (code === "version_ahead" && !caughtUp) {
        caughtUp = true;
        await new Promise((r) => setTimeout(r, VERSION_AHEAD_RETRY_MS));
      } else if (code === "rate_limited" && attempt < RATE_LIMIT_RETRY_DELAYS_MS.length) {
        await new Promise((r) => setTimeout(r, RATE_LIMIT_RETRY_DELAYS_MS[attempt]));
        attempt += 1;
      } else if (code === "version_ahead") {
        throw new WanderlogError(
          (err as WanderlogError).message,
          code,
          "Check the trip with wanderlog_get_trip, and try again if the change is not there.",
        );
      } else {
        throw err;
      }
    }
  }
}

/** Wanderlog block IDs are 9-digit numeric. Sections use the same format. */
export function generateBlockId(): number {
  return Math.floor(Math.random() * 1_000_000_000);
}

/**
 * Build a new custom section matching the shape Wanderlog inserts from its UI.
 * Always type "normal" / mode "placeList" — day sections are managed by update-trip-dates.
 */
export function buildSectionObject(heading: string): Section {
  return {
    id: generateBlockId(),
    type: "normal",
    mode: "placeList",
    heading,
    date: null,
    blocks: [],
    text: { ops: [{ insert: "\n" }] },
    placeMarkerColor: "#3498db",
    placeMarkerIcon: "map-marker",
  };
}

/**
 * Resolves a natural-language section reference to its index and Section object.
 * Resolution order:
 *   1. "places to visit" / "places" → the default placeList section (via findPlacesToVisitSection)
 *   2. Case-insensitive heading match across all sections
 * Returns null when no section matches.
 */
export function findSectionByRef(
  trip: TripPlan,
  ref: string,
): { index: number; section: Section } | null {
  const resolved = resolveSectionRef(trip, ref);
  return resolved.kind === "unique" ? resolved.match : null;
}

/**
 * The section that the `section` parameter of an add tool names. It asks for a
 * list, so a day sharing a list's heading is not in the running.
 */
export function requireSectionByRef(trip: TripPlan, ref: string): SectionMatch {
  const resolved = resolveSectionRef(trip, ref);
  if (resolved.kind === "unique") return resolved.match;
  if (resolved.kind === "none") {
    throw new WanderlogValidationError(
      `Section "${ref}" not found in trip "${trip.title}". Use wanderlog_get_trip to see available sections.`,
    );
  }
  const [list, ...others] = resolved.candidates.filter((each) => each.section.mode !== "dayPlan");
  if (list && others.length === 0) return list;
  throw new WanderlogValidationError(
    `Section "${ref}" is ambiguous: ${String(resolved.candidates.length)} sections have that heading. Nothing was added.`,
    'No tool can tell them apart. Ask the user to rename one in Wanderlog and retry, or add to another list, or to a day with "day".',
  );
}

/** How a reply names the list it added to: an untitled one is never passed off as another. */
export function listLabel(section: Section, heading: string): string {
  return section.heading ? heading : "the (untitled) list";
}

export interface SectionMatch {
  index: number;
  section: Section;
}

export type SectionRefResult =
  | { kind: "unique"; match: SectionMatch }
  | { kind: "ambiguous"; candidates: SectionMatch[] }
  | { kind: "none" };

const DASHES = /[\u2010-\u2015\u2212]/g;

/**
 * Resolve a section heading without silently picking the first duplicate.
 * The default list aliases remain unambiguous because they resolve by section
 * identity instead of heading. All other headings return every match so
 * mutation tools can fail safely when a trip contains duplicate list names.
 */
export function resolveSectionRef(trip: TripPlan, ref: string): SectionRefResult {
  const normalized = ref.trim().toLowerCase();
  if (normalized === "places to visit" || normalized === "places") {
    const found = findPlacesToVisitSection(trip);
    return found ? { kind: "unique", match: found } : { kind: "none" };
  }

  const headed = (fold: (heading: string) => string): SectionMatch[] =>
    trip.itinerary.sections.flatMap((section, index) =>
      fold(section.heading.trim().toLowerCase()) === fold(normalized) ? [{ index, section }] : [],
    );
  // A hyphen typed for an en or em dash finds the heading, after one spelled exactly
  const exact = headed((heading) => heading);
  const candidates = exact.length > 0 ? exact : headed((heading) => heading.replace(DASHES, "-"));
  const [first, ...others] = candidates;
  if (!first) return { kind: "none" };
  if (others.length === 0) return { kind: "unique", match: first };
  return { kind: "ambiguous", candidates };
}

const SYSTEM_SECTION_TYPES = new Set(["hotels", "flights", "transit", "rentalCars"]);

export function isSystemSection(section: Section): boolean {
  return SYSTEM_SECTION_TYPES.has(section.type);
}

/** Custom undated lists that users may rename, delete, or reorder. */
export function isCustomSection(trip: TripPlan, index: number): boolean {
  const section = trip.itinerary.sections[index];
  if (!section || section.mode === "dayPlan" || isSystemSection(section)) return false;
  return findPlacesToVisitSection(trip)?.index !== index;
}

/**
 * A section's heading for a reply. A booking section without one is named by its
 * kind; a list never is, as no tool accepts "normal" for one.
 */
export function headingLabel(section: { heading?: string; type?: string }): string {
  const { heading, type = "" } = section;
  if (heading) return heading;
  return SYSTEM_SECTION_TYPES.has(type) ? type : "(untitled)";
}

export function describeSection(section: Section): string {
  if (section.mode === "dayPlan" && section.date) return `day ${section.date}`;
  return `section "${headingLabel(section)}"`;
}

export function findBlockById(
  trip: TripPlan,
  blockId: number,
): { sectionIndex: number; blockIndex: number; section: Section; block: Block } | null {
  for (const [sectionIndex, section] of trip.itinerary.sections.entries()) {
    const blockIndex = section.blocks.findIndex((block) => block.id === blockId);
    if (blockIndex >= 0) {
      return {
        sectionIndex,
        blockIndex,
        section,
        block: defined(section.blocks[blockIndex]),
      };
    }
  }
  return null;
}

export function assertBlockAtPath(
  trip: TripPlan,
  sectionIndex: number,
  blockIndex: number,
  blockId: number,
): Block {
  const block = trip.itinerary.sections[sectionIndex]?.blocks[blockIndex];
  if (block?.id !== blockId) {
    throw new WanderlogError(
      `Block ${String(blockId)} moved while preparing the mutation`,
      "stale_target",
    );
  }
  return block;
}

export function requireUserId(ctx: AppContext): number {
  if (ctx.userId == null) {
    throw new WanderlogError("User ID not available — auth probe has not completed", "no_user_id");
  }
  return ctx.userId;
}

/**
 * Build a newly-inserted place block matching Wanderlog's schema.
 * Based on the shape captured in HAR during real trip-add operations.
 */
export function buildPlaceBlock(
  place: PlaceData,
  userId: number,
  extras: {
    hotel?: {
      checkIn: string;
      checkOut: string;
      travelerNames?: string[];
      confirmationNumber?: string | null;
    };
    startTime?: string;
    endTime?: string;
  } = {},
): Block {
  const base: Record<string, unknown> = {
    id: generateBlockId(),
    type: "place",
    place,
    text: { ops: [{ insert: "\n" }] },
    addedBy: { type: "user", userId },
    imageSize: "small",
    upvotedBy: [],
    travelMode: null,
    attachments: [],
  };
  if (extras.hotel) {
    base["hotel"] = {
      checkIn: extras.hotel.checkIn,
      checkOut: extras.hotel.checkOut,
      travelerNames: extras.hotel.travelerNames ?? [],
      confirmationNumber: extras.hotel.confirmationNumber ?? null,
    };
  }
  if (extras.startTime) base["startTime"] = extras.startTime;
  if (extras.endTime) base["endTime"] = extras.endTime;
  return base as unknown as Block;
}

/**
 * Finds the "Places to visit" section (the default normal+placeList section
 * at the top of every trip). Returns its index in trip.itinerary.sections.
 */
export function findPlacesToVisitSection(trip: TripPlan): {
  index: number;
  section: Section;
} | null {
  const lists = trip.itinerary.sections.flatMap((section, index) =>
    section.type === "normal" && section.mode === "placeList" ? [{ index, section }] : [],
  );
  // A trip can hold an untitled list besides this one, on either side of it
  return (
    lists.find(({ section }) => section.heading === "Places to visit") ??
    lists.find(({ section }) => section.heading === "") ??
    null
  );
}

/** Finds the first hotels-type section in the trip. */
export function findHotelsSection(trip: TripPlan): {
  index: number;
  section: Section;
} | null {
  for (const [i, s] of trip.itinerary.sections.entries()) {
    if (s.type === "hotels") return { index: i, section: s };
  }
  return null;
}

/**
 * Finds a day section by ISO date. Returns null if no matching section exists
 * (e.g. the date is outside the trip range).
 */
export function findDaySectionByDate(
  trip: TripPlan,
  isoDate: string,
): { index: number; section: DaySection } | null {
  for (const [i, s] of trip.itinerary.sections.entries()) {
    if (isDaySectionOn(s, isoDate)) return { index: i, section: s };
  }
  return null;
}

function isDaySectionOn(section: Section, isoDate: string): section is DaySection {
  return section.mode === "dayPlan" && section.date === isoDate;
}

/**
 * Returns a search-biasing location for the trip. Tries in order:
 *   1. The first place block with geometry (most specific)
 *   2. The trip's first associated geo (from /api/tripPlans/{key} resources)
 *   3. Null if both are absent
 */
export function findTripCenter(trip: TripPlan, geos?: Geo[]): { lat: number; lng: number } | null {
  for (const section of trip.itinerary.sections) {
    for (const block of section.blocks) {
      if (!isPlaceBlock(block)) continue;
      const loc = block.place.geometry?.location;
      if (loc) return loc;
    }
  }
  const first = geos?.[0];
  if (first) return { lat: first.latitude, lng: first.longitude };
  return null;
}

/**
 * Resolves the target section for adding a block — either a specific day
 * or the "Places to visit" list. Shared by add-place, add-note, add-checklist.
 */
export interface TargetSection {
  index: number;
  section: Section;
  label: string;
}

export function findTargetSection(trip: TripPlan, day?: string): TargetSection {
  if (day) {
    const daySection = resolveDay(trip, day);
    const found = findDaySectionByDate(trip, daySection.date);
    if (!found) {
      throw new WanderlogValidationError(`Day ${day} not found in trip`);
    }
    return { index: found.index, section: found.section, label: `day ${daySection.date}` };
  }
  const places = findPlacesToVisitSection(trip);
  if (!places) {
    throw new WanderlogError(
      "Trip has no 'Places to visit' list",
      "no_places_section",
      "This is unexpected — Wanderlog usually creates one automatically. Try adding to a specific day instead.",
    );
  }
  const label = listLabel(places.section, "places to visit");
  return { index: places.index, section: places.section, label };
}

/**
 * Resolves a block target when callers support both dated days and named
 * undated sections. A named section takes precedence over a day, matching the
 * public add-note/add-checklist contract.
 */
export function findBlockTargetSection(
  trip: TripPlan,
  target: { day?: string | undefined; section?: string | undefined },
  blockLabel: string,
): TargetSection {
  if (target.section !== undefined) {
    const found = requireSectionByRef(trip, target.section);
    if (found.section.mode === "dayPlan") {
      throw new WanderlogValidationError(
        `Section "${found.section.heading || target.section}" is a dated section. Use the "day" parameter to add a ${blockLabel} to an itinerary day.`,
      );
    }
    return {
      index: found.index,
      section: found.section,
      label: listLabel(found.section, `section "${found.section.heading}"`),
    };
  }

  return findTargetSection(trip, target.day);
}

/** Build a note block matching the shape captured from the Wanderlog UI. */
export function buildNoteBlock(userId: number, text = ""): Record<string, unknown> {
  return {
    id: generateBlockId(),
    type: "note",
    text: buildNoteDelta(text),
    addedBy: { type: "user", userId },
    attachments: [],
  };
}

export function buildTransitBlock(
  type: "ferry" | "bus" | "train",
  userId: number,
  args: {
    carrier: string;
    depart: TransitEndpoint;
    arrive: TransitEndpoint;
    confirmationNumber?: string | undefined;
    travelerNames?: string[] | undefined;
    notes?: string | undefined;
  },
): Block {
  const block: Record<string, unknown> = {
    id: generateBlockId(),
    type,
    carrier: args.carrier,
    depart: args.depart,
    arrive: args.arrive,
    addedBy: { type: "user", userId },
    text: buildNoteDelta(args.notes),
    attachments: [],
  };
  if (args.confirmationNumber) block["confirmationNumber"] = args.confirmationNumber;
  if (args.travelerNames && args.travelerNames.length > 0) {
    block["travelerNames"] = args.travelerNames;
  }
  return block as unknown as Block;
}

export function buildRentalCarBlock(
  userId: number,
  args: {
    pickUp: RentalCarEndpoint;
    dropOff: RentalCarEndpoint;
    confirmationNumber?: string | undefined;
    travelerNames?: string[] | undefined;
    notes?: string | undefined;
  },
): Block {
  const block: Record<string, unknown> = {
    id: generateBlockId(),
    type: "rentalCar",
    addedBy: { type: "user", userId },
    pickUp: args.pickUp,
    dropOff: args.dropOff,
    text: buildNoteDelta(args.notes),
    attachments: [],
  };
  if (args.confirmationNumber) block["confirmationNumber"] = args.confirmationNumber;
  if (args.travelerNames && args.travelerNames.length > 0) {
    block["travelerNames"] = args.travelerNames;
  }
  return block as unknown as Block;
}

export function buildFlightBlock(
  userId: number,
  args: {
    airline: { iata?: string; name?: string };
    number: number | string;
    depart: AirportEndpoint;
    arrive: AirportEndpoint;
    confirmationNumber?: string | undefined;
    travelerNames?: string[] | undefined;
    notes?: string | undefined;
  },
): Block {
  const block: Record<string, unknown> = {
    id: generateBlockId(),
    type: "flight",
    flightInfo: { airline: args.airline, number: args.number },
    depart: args.depart,
    arrive: args.arrive,
    addedBy: { type: "user", userId },
    text: buildNoteDelta(args.notes),
    attachments: [],
  };
  if (args.confirmationNumber) block["confirmationNumber"] = args.confirmationNumber;
  if (args.travelerNames && args.travelerNames.length > 0) {
    block["travelerNames"] = args.travelerNames;
  }
  return block as unknown as Block;
}

type ReservationSectionType = "flights" | "transit" | "rentalCars";

const TRANSIT_SECTION_META: Record<
  ReservationSectionType,
  { heading: string; placeMarkerIcon: string; placeMarkerColor: string }
> = {
  // Flights marker icon/color are not confirmed from a captured trip; airports
  // render from the block, so these only matter if the UI reads them.
  flights: { heading: "Flights", placeMarkerIcon: "plane", placeMarkerColor: "#3498db" },
  transit: { heading: "Transit", placeMarkerIcon: "subway", placeMarkerColor: "#17b978" },
  rentalCars: { heading: "Rental cars", placeMarkerIcon: "car", placeMarkerColor: "#38a4a6" },
};

/**
 * Build a JSON0 `li` op that places `block` into the section of `sectionType`.
 * Appends to an existing section's blocks, or inserts a new section (block
 * embedded) at the end of itinerary.sections — except Flights, which Wanderlog
 * lists near the top (after the leading Notes section), mirroring how
 * add-hotel places "Hotels and lodging". Resolve-by-type keeps us safe
 * against unstable indices (invariant #6).
 */
export function sectionInsertOp(
  trip: TripPlan,
  sectionType: ReservationSectionType,
  block: Block,
): Json0Op {
  const sections = trip.itinerary.sections;
  const index = sections.findIndex((s) => s.type === sectionType);
  if (index >= 0) {
    return {
      p: ["itinerary", "sections", index, "blocks", defined(sections[index]).blocks.length],
      li: block,
    };
  }
  const meta = TRANSIT_SECTION_META[sectionType];
  const section = {
    id: generateBlockId(),
    type: sectionType,
    mode: "placeList",
    heading: meta.heading,
    date: null,
    blocks: [block],
    placeMarkerColor: meta.placeMarkerColor,
    placeMarkerIcon: meta.placeMarkerIcon,
    text: { ops: [{ insert: "\n" }] },
  };
  const insertAt = sectionType === "flights" ? Math.min(1, sections.length) : sections.length;
  return { p: ["itinerary", "sections", insertAt], li: section };
}

export function validateChronology(
  startLabel: string,
  startDate: string,
  startTime: string,
  endLabel: string,
  endDate: string,
  endTime: string,
): void {
  requireDate(`${startLabel}_date`, startDate);
  requireDate(`${endLabel}_date`, endDate);
  requireTime(`${startLabel}_time`, startTime);
  requireTime(`${endLabel}_time`, endTime);
  // Zero-padded ISO "YYYY-MM-DDTHH:mm" sorts chronologically as a string.
  if (`${endDate}T${endTime}` < `${startDate}T${startTime}`) {
    throw new WanderlogValidationError(
      `${endLabel} (${endDate} ${endTime}) must be on or after ${startLabel} (${startDate} ${startTime}).`,
    );
  }
}

/** Resolve a place-name query to full PlaceData, biased to the trip center. */
export async function resolveEndpointPlace(
  ctx: AppContext,
  trip: TripPlan,
  geos: Geo[] | undefined,
  query: string,
): Promise<PlaceData> {
  const center = findTripCenter(trip, geos);
  if (!center) {
    throw new WanderlogValidationError(
      `Cannot resolve "${query}" in "${trip.title}" because no location anchor is available`,
      "This trip has no associated geo and no existing places.",
    );
  }
  const predictions = await ctx.rest.searchPlacesAutocomplete({
    input: query,
    sessionToken: crypto.randomUUID(),
    location: { latitude: center.lat, longitude: center.lng },
    radius: 15000,
  });
  const [prediction] = predictions;
  if (prediction === undefined) {
    throw new WanderlogError(
      `No place found matching "${query}" near ${trip.title}`,
      "place_not_found",
      "Try a more specific name or check the spelling.",
    );
  }
  return ctx.rest.getPlaceDetails(prediction.place_id);
}

/** Build a checklist block with pre-populated items. */
export function buildChecklistBlock(
  items: string[],
  title: string,
  userId: number,
): Record<string, unknown> {
  const checklistItems: ChecklistItem[] = items.map((text) => ({
    id: generateBlockId(),
    checked: false,
    text: buildNoteDelta(text),
  }));
  return {
    id: generateBlockId(),
    type: "checklist",
    items: checklistItems,
    title,
    addedBy: { type: "user", userId },
    attachments: [],
  };
}

const TIME_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function validateTimeInputs(startTime?: string, endTime?: string): void {
  // An empty string means no time, as the tools that take these read it
  requireTime("start_time", startTime === "" ? undefined : startTime);
  requireTime("end_time", endTime === "" ? undefined : endTime);
  // An end before the start runs overnight
  if (startTime && startTime === endTime) {
    throw new WanderlogValidationError(
      `start_time and end_time are both ${startTime}; they must differ.`,
    );
  }
}

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDate(dateStr: string): boolean {
  if (!DATE_REGEX.test(dateStr)) return false;

  const year = Number(dateStr.slice(0, 4));
  const month = Number(dateStr.slice(5, 7));
  const day = Number(dateStr.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Appends to a list of the itinerary. A trip that lacks it is refused: its real shape is
 * unknown, and writing a whole guessed object could wipe one made at the same moment.
 */
export function appendOp(
  itinerary: object,
  holder: "budget" | "journal",
  list: "expenses" | "stops",
  item: unknown,
): Json0Op {
  const held = (itinerary as Record<string, Record<string, unknown[] | undefined> | undefined>)[
    holder
  ];
  const items = held?.[list];
  if (!items) throw missingContainer(holder);
  return { p: ["itinerary", holder, list, items.length], li: item };
}

export function missingContainer(holder: "budget" | "journal"): WanderlogValidationError {
  return new WanderlogValidationError(
    `This trip has no ${holder} yet, and this server cannot safely create one. Nothing was changed.`,
    `Ask the user to open the ${holder} once on wanderlog.com, or to add it there, then retry.`,
  );
}

/** A place's time window, whichever ends it has, for a reply. */
export function describeTimes(start: string | undefined, end: string | undefined): string {
  if (start === undefined) return `ends ${String(end)}`;
  if (end === undefined) return start;
  const overnight =
    end < start ? ` (ends ${end} the next day; if that's not meant, change it)` : "";
  return `${start}–${end}${overnight}`;
}

/** Refuses a date that is given but is not one on the calendar. */
export function requireDate(field: string, value: string | undefined): void {
  if (value === undefined || isValidDate(value)) return;
  throw new WanderlogValidationError(
    `Invalid ${field}: "${value}" is not a date on the calendar. Use a real date as YYYY-MM-DD.`,
  );
}

/** Refuses a time that is given but is not one of the day: 24:00 is not. */
export function requireTime(field: string, value: string | undefined): void {
  if (value === undefined || TIME_REGEX.test(value)) return;
  throw new WanderlogValidationError(
    `Invalid ${field}: "${value}" is not a time of day. Use HH:mm from 00:00 to 23:59.`,
  );
}

export function validateDateRange(startDate: string, endDate: string): void {
  // Both dates are validated as YYYY-MM-DD before this runs, so a
  // lexicographic compare matches chronological order.
  if (startDate > endDate) {
    throw new WanderlogValidationError(
      `end_date (${endDate}) must be on or after start_date (${startDate}).`,
    );
  }
}

/**
 * Length in Quill units, where an embed counts as one. Sizing a delete off the
 * plain text instead leaves part of the old note behind when it holds an image.
 */
export function quillLength(delta: QuillDelta | undefined): number {
  return (delta?.ops ?? []).reduce((total, op) => {
    if (typeof op.insert === "string") return total + op.insert.length;
    return op.insert === undefined ? total : total + 1;
  }, 0);
}

export function normalizeNote(note: string): string {
  return note.replace(/\n+$/, "");
}

/**
 * A bare `insert` inserts at offset 0 rather than replacing, so the existing
 * note has to be deleted explicitly. The document's trailing newline is kept
 * and the replacement goes in ahead of it; since that newline holds the last
 * line's list format, it is retained with the new line's format.
 */
export function buildNoteReplaceDelta(existing: QuillDelta | undefined, note: string): DeltaOp[] {
  const lastOp = existing?.ops?.at(-1);
  const keepsTerminator = typeof lastOp?.insert === "string" && lastOp.insert.endsWith("\n");
  const deleteLen = quillLength(existing) - (keepsTerminator ? 1 : 0);

  const ops: DeltaOp[] = markdownToDelta(`${normalizeNote(note)}\n`);
  if (deleteLen > 0) ops.unshift({ delete: deleteLen });
  if (!keepsTerminator) return ops;

  const terminator = defined(ops.pop());
  const text = terminator.insert as string;
  if (text.length > 1) ops.push({ ...terminator, insert: text.slice(0, -1) });

  const format: Record<string, unknown> = {};
  for (const key of LINE_FORMATS) {
    const next = terminator.attributes?.[key] ?? null;
    if ((lastOp.attributes?.[key] ?? null) !== next) format[key] = next;
  }
  if (Object.keys(format).length > 0) ops.push({ retain: 1, attributes: format });
  return ops;
}

/** Note text as a fresh Quill document, with the trailing newline Quill expects. */
export function buildNoteDelta(text: string | undefined): QuillDelta {
  return { ops: text ? markdownToDelta(`${text}\n`) : [{ insert: "\n" }] };
}
