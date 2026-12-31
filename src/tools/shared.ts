import { quoted } from "./tool-result.js";
import type { AppContext } from "../context.js";
import type { CacheEntry } from "../cache/trip-cache.js";
import { requestSignal } from "../cancellation.js";
import { WanderlogError, WanderlogSlowError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { type DaySection, resolveDay } from "../resolvers/day.js";
import { defined, titleText, oneLine } from "../guards.js";
import {
  type DeltaOp,
  LINE_FORMATS,
  markdownToDelta,
  deltaOps,
  deltaPlainText,
  toDelta,
} from "../rich-text.js";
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
import { checkedSubmit } from "./write-check.js";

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

/** Failures to connect that took a long wait, which the next one in line would only repeat. */
const slowToFail = (error: WanderlogError) =>
  error instanceof WanderlogSlowError ||
  error.code === "ws_timeout" ||
  error.code === "subscribe_timeout";

/** How many writes have been asked for, and per trip the last slow failure to connect. */
let asked = 0;
const unreached = new Map<string, { asked: number; error: WanderlogError }>();

/**
 * The entry for the write that was `turn`th to be asked for. One already waiting when the
 * connection timed out gets that failure too: MCP clients give up after 60 s, which a few full
 * waits in a row pass.
 */
async function entryFor(ctx: AppContext, tripKey: string, turn: number): Promise<CacheEntry> {
  const failed = unreached.get(tripKey);
  if (failed && turn <= failed.asked) throw failed.error;
  try {
    return await ctx.tripCache.getEntry(tripKey);
  } catch (error) {
    if (error instanceof WanderlogError && slowToFail(error)) {
      unreached.set(tripKey, { asked, error });
    }
    throw error;
  }
}

/** Stops a write whose request was given up, while nothing of it has gone out. */
function stillWanted(): void {
  if (!requestSignal.getStore()?.aborted) return;
  throw new WanderlogError(
    "The request was cancelled before anything was sent, so nothing was changed.",
    "cancelled",
  );
}

/**
 * Run a mutation transaction against a fresh cache entry while holding the
 * per-trip lock. The callback resolves targets and constructs paths from the
 * locked snapshot, then uses `submit` for one or more batches.
 *
 * Rules:
 * - Per-trip mutex: concurrent calls on the same trip serialize automatically.
 * - When `submit` returns, the change is in the trip and the stable entry holds the server's
 *   document. `entry.othersChanged` says that is a new snapshot with others' changes in it,
 *   already checked against what the batch meant to do: a tool's own check must stand aside.
 * - `submit` retries a write only once it is found to be missing (see write-check.ts), and
 *   throws, saying what is known, when the change cannot be confirmed.
 * - Server rejections, ambiguous submit failures and local apply failures invalidate the cache:
 *   Wanderlog can report an op as rejected and have applied it.
 * - A callback that throws after a submit succeeded invalidates it too: whatever it noticed, the
 *   cached copy is not to be trusted.
 * - Failures before the op was processed, and callback errors before any write, leave it intact.
 * - Nothing is sent for a request given up before the first send, as its caller may try again.
 */
export async function submitOp<T>(
  ctx: AppContext,
  tripKey: string,
  mutate: (entry: CacheEntry, submit: (ops: Json0Op[]) => Promise<void>) => Promise<T> | T,
): Promise<T> {
  const turn = ++asked;
  return withSubmitLock(tripKey, async () => {
    const entry = await entryFor(ctx, tripKey, turn);
    // Once for the call: a tool checks its result after all its steps
    entry.othersChanged = false;
    const link = { client: ctx.pool.get(tripKey) };
    const sent: { landed?: boolean } = {};
    const submit = async (ops: Json0Op[]): Promise<void> => {
      try {
        await checkedSubmit(ctx, tripKey, entry, link, ops, sent.landed ? undefined : stillWanted);
        sent.landed = true;
      } catch (err) {
        throw sent.landed ? partlySaved(err) : err;
      }
    };

    // Held for the whole call, rate-limit waits included, when no op is pending
    entry.writing = true;
    try {
      return await mutate(entry, submit);
    } catch (err) {
      if (sent.landed) ctx.tripCache.invalidate(tripKey);
      throw err;
    } finally {
      entry.writing = false;
    }
  });
}

/** An earlier batch of the same call is in the trip, so the call as a whole must not be redone. */
function partlySaved(err: unknown): unknown {
  if (!(err instanceof WanderlogError)) return err;
  return new WanderlogError(
    `Only part of the change was saved: ${err.message}`,
    err.code,
    "Check the trip with wanderlog_get_trip before trying again, so the saved part is not made twice.",
  );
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
  const resolved = resolveSectionRef(trip, ref, true);
  if (resolved.kind === "unique") return resolved.match;
  if (resolved.kind === "none") {
    throw new WanderlogValidationError(
      `Section "${ref}" not found in trip "${titleText(trip.title)}". Use wanderlog_get_trip to see available sections.`,
    );
  }
  const [list, ...others] = resolved.candidates.filter((each) => each.section.mode !== "dayPlan");
  if (list && others.length === 0) return list;
  throw new WanderlogValidationError(
    `Section "${ref}" is ambiguous: ${String(resolved.candidates.length)} sections have that heading. Nothing was added.`,
    'No tool can tell them apart. Ask the user to rename one in Wanderlog and retry, or add to another list, or to a day with "day".',
  );
}

/** Refuses the name replies give an unnamed list, which would then name two. */
export function assertNotUntitled(heading: string): void {
  if (oneLine(heading).toLowerCase() !== UNTITLED) return;
  throw new WanderlogValidationError(
    `"${UNTITLED}" is how a list without a name is shown, so it cannot be a heading. Nothing was changed.`,
    "Choose another heading.",
  );
}

/** How a reply names the list it added to: an untitled one is never passed off as another. */
export function listLabel(section: Section, heading: string): string {
  return section.heading ? oneLine(heading) : "the (untitled) list";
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

export const BLANK_SECTION =
  'A blank section name names no list. Write "(untitled)" for a list without a title.';
export const BLANK_OPTIONAL_SECTION = `Leave it out if you don't mean a list. ${BLANK_SECTION}`;

/** What replies call a list without a heading, and so what a user writes for one. */
const UNTITLED = "(untitled)";

const isPlacesAlias = (ref: string) =>
  ["places to visit", "places"].includes(oneLine(ref).toLowerCase());

/**
 * Every section that `ref` names. The default list aliases name one by identity instead of
 * heading. "(untitled)" names the undated lists without a heading that hold something, as well
 * as any section really headed so, and an empty unnamed list only where there is neither: a new
 * trip has one that wanderlog_get_trip does not show.
 */
export function sectionsNamed(trip: TripPlan, ref: string): SectionMatch[] {
  const normalized = oneLine(ref).toLowerCase();
  // Once it is renamed on wanderlog.com, a list really headed so comes before an unnamed one
  const alias = isPlacesAlias(ref);
  const byName = headedPlaces(defaultKind(trip));
  if (alias && byName) return [byName];

  if (normalized === UNTITLED) return shownAsUntitled(trip);

  const headed = (fold: (heading: string) => string): SectionMatch[] =>
    trip.itinerary.sections.flatMap((section, index) =>
      fold(oneLine(section.heading).toLowerCase()) === fold(normalized) ? [{ index, section }] : [],
    );
  // Spacing is compared as replies show it, so two that read the same are both found. A
  // hyphen typed for an en or em dash finds the heading, after one with the same dashes
  const shown = headed((heading) => heading);
  const matches = shown.length > 0 ? shown : headed((heading) => heading.replace(DASHES, "-"));
  if (!alias) return matches;
  const lists = matches.filter(({ section }) => isList(section));
  if (lists.length > 0) return lists;
  const unnamed = findPlacesToVisitSection(trip);
  return unnamed ? [unnamed] : [];
}

function shownAsUntitled(trip: TripPlan): SectionMatch[] {
  const all = trip.itinerary.sections.map((section, index) => ({ index, section }));
  const unnamed = all.filter(({ section }) => oneLine(section.heading) === "" && isList(section));
  const meant = all.filter(
    (each) =>
      oneLine(each.section.heading).toLowerCase() === UNTITLED ||
      (unnamed.some(({ index }) => index === each.index) && contents(each.section).length > 0),
  );
  return meant.length > 0 ? meant : unnamed;
}

/** Undated, and neither a booking section nor the Notes block at the top of a trip. */
function isList(section: Section): boolean {
  return section.mode !== "dayPlan" && section.type !== "textOnly" && !isSystemSection(section);
}

/**
 * Resolve a section heading without silently picking the first duplicate, so that mutation
 * tools can fail safely when a trip contains duplicate list names. A blank name is refused
 * outright, as are several lists that "(untitled)" fits. `optional` says that the argument
 * could have been left out.
 */
export function resolveSectionRef(trip: TripPlan, ref: string, optional = false): SectionRefResult {
  if (oneLine(ref) === "") {
    throw new WanderlogValidationError(optional ? BLANK_OPTIONAL_SECTION : BLANK_SECTION);
  }
  const candidates = sectionsNamed(trip, ref);
  const [first, ...others] = candidates;
  if (!first) {
    const refusal = isPlacesAlias(ref) ? cannotTellPlaces(trip) : undefined;
    if (refusal) throw refusal;
    return { kind: "none" };
  }
  if (others.length === 0) return { kind: "unique", match: first };
  if (oneLine(ref).toLowerCase() === UNTITLED) {
    const count = String(candidates.length);
    const what = candidates.every(({ section }) => oneLine(section.heading) === "")
      ? `${count} lists have no name.`
      : `${count} lists are shown as "${UNTITLED}".`;
    throw new WanderlogValidationError(
      `${what} Ask the user to name the one they mean on wanderlog.com, then use that name.`,
      "Nothing was changed.",
    );
  }
  return { kind: "ambiguous", candidates };
}

/**
 * What deleting a day or a list would lose, its own note included. Takes less than a full
 * Section: real day sections may arrive without blocks.
 */
export function contents(section: { blocks?: unknown[]; text?: unknown }): string[] {
  const held: string[] = [];
  const blocks = section.blocks?.length ?? 0;
  if (blocks > 0) held.push(`${String(blocks)} block(s)`);
  // A note can also be stored as plain text
  const stored =
    typeof section.text === "string" ? section.text : deltaPlainText(toDelta(section.text));
  const words = stored.trim();
  // An image or other embed has no words but is still there
  const embedded = deltaOps(toDelta(section.text)).some((op) => typeof op.insert === "object");
  if (words || embedded) held.push(`its own note "${quoted(words)}"`);
  return held;
}

const SYSTEM_SECTION_TYPES = new Set(["hotels", "flights", "transit", "rentalCars"]);

export function isSystemSection(section: Section): boolean {
  return SYSTEM_SECTION_TYPES.has(section.type);
}

/** Custom undated lists that users may rename, delete, or reorder. */
export function isCustomSection(trip: TripPlan, index: number): boolean {
  const section = trip.itinerary.sections[index];
  if (!section || section.mode === "dayPlan" || isSystemSection(section)) return false;
  // The list adds went to before it was renamed stays protected, whether or not adds still do
  const lists = defaultKind(trip);
  const byHeading = headedPlaces(lists) ?? lists.find((list) => list.section.heading === "");
  return byHeading?.index !== index;
}

/**
 * A section's heading for a reply. A booking section without one is named by its
 * kind; a list never is, as no tool accepts "normal" for one.
 */
export function headingLabel(section: { heading?: string; type?: string }): string {
  const { heading, type = "" } = section;
  if (heading) return oneLine(heading);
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

const defaultKind = (trip: TripPlan): SectionMatch[] =>
  trip.itinerary.sections.flatMap((section, index) =>
    section.type === "normal" && section.mode === "placeList" ? [{ index, section }] : [],
  );

const headedPlaces = (lists: SectionMatch[]) =>
  lists.find(({ section }) => oneLine(section.heading).toLowerCase() === "places to visit");

/**
 * Finds the "Places to visit" section (the default normal+placeList section at the top of
 * every trip). Returns its index in trip.itinerary.sections.
 *
 * Once it is renamed on wanderlog.com nothing known marks which list it was. Then only the
 * trip's one list is taken, if it has no heading: among several, an unnamed one may be a list
 * of the user's own, or the empty second default of a new trip, which get_trip hides.
 */
export function findPlacesToVisitSection(trip: TripPlan): SectionMatch | null {
  const lists = defaultKind(trip);
  const headed = headedPlaces(lists);
  if (headed) return headed;
  const [only, ...others] = lists;
  return only && others.length === 0 && oneLine(only.section.heading) === "" ? only : null;
}

/** Why nothing stands for "Places to visit", where the trip has lists it could be. */
function cannotTellPlaces(trip: TripPlan): WanderlogError | undefined {
  const lists = defaultKind(trip);
  if (lists.length === 0) return undefined;
  // Those a user can see or has named: an empty unnamed one is neither
  const names = new Set(
    lists.flatMap(({ section }) => {
      const heading = oneLine(section.heading);
      if (heading) return [`"${heading}"`];
      return contents(section).length > 0 ? [`"${UNTITLED}"`] : [];
    }),
  );
  return new WanderlogError(
    `Trip has no list called "Places to visit", and which list stands for it can't be told. Nothing was changed.`,
    "no_places_section",
    names.size > 0
      ? `Its lists: ${[...names].join(", ")}. Ask the user which one they mean, then name it, or a day where the tool takes one.`
      : "None of its lists has a name. Add to a day, or ask the user to name a list on wanderlog.com.",
  );
}

/** The refusal for a trip that cannot say where its places go. */
export function noPlacesList(trip: TripPlan): WanderlogError {
  return (
    cannotTellPlaces(trip) ??
    new WanderlogError(
      "Trip has no 'Places to visit' list",
      "no_places_section",
      "This is unexpected — Wanderlog usually creates one automatically. Try adding to a specific day instead.",
    )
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
  if (!places) throw noPlacesList(trip);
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
        `Section "${oneLine(found.section.heading)}" is a dated section. Use the "day" parameter to add a ${blockLabel} to an itinerary day.`,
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
      `Cannot resolve "${query}" in "${titleText(trip.title)}" because no location anchor is available`,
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
      `No place found matching "${query}" near ${titleText(trip.title)}`,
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

/**
 * WANDERLOG_DEFAULT_CURRENCY, or USD. Only an argument goes through a schema.
 * `remedy` is what to do about a setting that is no currency code.
 */
export function configuredCurrency(
  ctx: AppContext,
  remedy = "Pass currency, or correct that setting.",
): string {
  const set = ctx.config.defaultCurrency?.trim();
  if (!set) return "USD";
  if (!/^[a-z]{3}$/i.test(set)) {
    throw new WanderlogValidationError(
      `WANDERLOG_DEFAULT_CURRENCY is "${set}", which is not a three-letter currency code`,
      remedy,
    );
  }
  return set.toUpperCase();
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
