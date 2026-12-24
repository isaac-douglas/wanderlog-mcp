import type { Block, PlaceData, Section, TripPlan } from "../types.js";
import { isPlaceBlock } from "../types.js";
import { datesMeant, inBookingOrder, isOn, nthOf, type Pick, withoutArticle } from "./booking.js";
import { defined } from "../guards.js";

export interface PlaceRefMatch {
  sectionIndex: number;
  blockIndex: number;
  section: Section;
  block: Block;
}

export type PlaceRefResult = Pick<PlaceRefMatch>;

const MAX_AMBIGUOUS_CANDIDATES = 10;

const HOTEL_KEYWORDS = new Set(["the hotel", "hotel", "my hotel"]);
const FLIGHT_KEYWORDS = new Set(["the flight", "flight", "my flight", "flights"]);
const TRAIN_KEYWORDS = new Set(["the train", "train", "my train"]);
const FERRY_KEYWORDS = new Set(["the ferry", "ferry", "my ferry"]);
const BUS_KEYWORDS = new Set(["the bus", "bus", "my bus"]);
const RENTAL_CAR_KEYWORDS = new Set([
  "the rental car",
  "rental car",
  "the car",
  "my rental car",
  "my car",
]);

const WORD_ORDINALS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

interface ParsedOrdinal {
  position: number | "last";
  rest: string;
}

/**
 * Detects an ordinal prefix on a normalized ref. Returns the 1-based position
 * (or "last") and the remaining ref with the ordinal stripped. Handles:
 *   - numeric suffixes: "1st X", "2nd X", "3rd X", "4th X", ...
 *   - word ordinals: "first X", "second X", ..., "tenth X"
 *   - "last X"
 *
 * Returns null if no ordinal prefix is present.
 */
export function parseOrdinal(ref: string): ParsedOrdinal | null {
  if (ref.startsWith("last ")) {
    const rest = ref.slice(5).trim();
    if (rest) return { position: "last", rest };
  }

  const numMatch = /^(\d+)(?:st|nd|rd|th)\s+(.+)$/.exec(ref);
  if (numMatch) {
    const n = Number.parseInt(defined(numMatch[1]), 10);
    if (n >= 1) return { position: n, rest: defined(numMatch[2]).trim() };
  }

  const wordMatch = /^([a-z]+)\s+(.+)$/.exec(ref);
  if (wordMatch) {
    const word = defined(wordMatch[1]);
    const n = WORD_ORDINALS[word];
    if (n !== undefined) return { position: n, rest: defined(wordMatch[2]).trim() };
  }

  return null;
}

/**
 * Resolves a free-form natural-language reference to a block in a trip.
 *
 * A place whose whole name is the reference wins outright. Otherwise:
 *   - "<thing> on <day>" keeps the candidates for <thing> on that day.
 *   - Role keywords ("the hotel", "the flight", "the train", "the ferry",
 *     "the bus", "the rental car") name every such booking.
 *   - Otherwise the exact, then substring, case-insensitive match on the name.
 *   - An ordinal prefix ("1st X", "the second X", "last X") picks the N-th or
 *     last of those, bookings in date order. A name holding the whole phrase as
 *     words is another reading, so both are returned.
 *
 * Whatever more than one block can be meant by is ambiguous.
 *
 * Diacritics are not normalized: "Senso-ji" will not match "Sensō-ji".
 * Whitespace is collapsed and trimmed before matching.
 */
export function resolvePlaceRef(trip: TripPlan, ref: string): PlaceRefResult {
  const normalized = normalize(ref);
  if (!normalized) {
    return { kind: "none" };
  }

  // A name is taken whole before any of its words are read as instructions
  const named = matchPlaceName(trip, normalized, true);
  if (named.length > 0) return finalize(named);

  const compound = splitCompound(trip, ref);
  if (compound) {
    // Nothing before "on" names nothing, where an empty string would match all
    if (!compound.left) return { kind: "none" };
    return pick(trip, compound.left, (candidates) =>
      candidates.filter((c) => isOn(c, compound.dates)),
    );
  }
  return pick(trip, normalized, (candidates) => candidates);
}

/** Resolves `ref`, which may start with an ordinal, among the candidates `narrow` keeps. */
function pick(
  trip: TripPlan,
  ref: string,
  narrow: (candidates: PlaceRefMatch[]) => PlaceRefMatch[],
): PlaceRefResult {
  const whole = narrow(matchPlaceName(trip, ref, true));
  if (whole.length > 0) return finalize(whole);

  const phrase = withoutArticle(ref);
  const ordinal = parseOrdinal(phrase);
  if (!ordinal) return finalize(narrow(findByRoleOrName(trip, ref)));

  const exact = narrow(matchPlaceName(trip, phrase, true));
  if (exact.length > 0) return finalize(exact);
  const counted = inBookingOrder(narrow(findByRoleOrName(trip, ordinal.rest)));
  const nth = nthOf(counted, ordinal.position);
  // "Second Cup Coffee" asked for as "Second Cup" may be meant, as may the second cup
  const named = narrow(matchPlaceWords(trip, phrase));
  if (nth.kind === "none") return finalize(named);
  const picked = nth.kind === "unique" ? [nth.match] : nth.candidates;
  const others = named.filter((n) => picked.every((p) => p.block !== n.block));
  return finalize([...picked, ...others]);
}

/** The bookings a role word names, else the places of that name. */
function findByRoleOrName(trip: TripPlan, ref: string): PlaceRefMatch[] {
  const role = matchRoleKeyword(trip, ref);
  if (role.length > 0) return role;

  const exact = matchPlaceName(trip, ref, true);
  return exact.length > 0 ? exact : matchPlaceName(trip, ref, false);
}

function matchRoleKeyword(trip: TripPlan, ref: string): PlaceRefMatch[] {
  if (HOTEL_KEYWORDS.has(ref)) return blocksOfRole(trip, "hotels", isPlaceBlock);
  if (FLIGHT_KEYWORDS.has(ref)) return blocksOfRole(trip, "flights", isType("flight"));
  if (TRAIN_KEYWORDS.has(ref)) return blocksOfRole(trip, "transit", isType("train"));
  if (FERRY_KEYWORDS.has(ref)) return blocksOfRole(trip, "transit", isType("ferry"));
  if (BUS_KEYWORDS.has(ref)) return blocksOfRole(trip, "transit", isType("bus"));
  if (RENTAL_CAR_KEYWORDS.has(ref)) return blocksOfRole(trip, "rentalCars", isType("rentalCar"));
  return [];
}

const isType = (type: string) => (block: Block) => block.type === type;

/** The bookings of one kind, in booking order. A note filed among them is not one. */
function blocksOfRole(
  trip: TripPlan,
  sectionType: string,
  isRole: (b: Block) => boolean,
): PlaceRefMatch[] {
  const filed = trip.itinerary.sections.flatMap((section, sectionIndex) =>
    section.type === sectionType
      ? section.blocks.map((block, blockIndex) => ({ sectionIndex, blockIndex, section, block }))
      : [],
  );
  return inBookingOrder(filed.filter((match) => isRole(match.block)));
}

function matchPlaceName(trip: TripPlan, ref: string, whole: boolean): PlaceRefMatch[] {
  return matchNames(trip, (name) => (whole ? name === ref : name.includes(ref)));
}

/** Places whose name holds `ref` as whole words: "Blast Tour" holds no "last tour". */
function matchPlaceWords(trip: TripPlan, ref: string): PlaceRefMatch[] {
  const literal = ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const words = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${literal}(?![\\p{L}\\p{M}\\p{N}])`, "u");
  return matchNames(trip, (name) => words.test(name));
}

function matchNames(trip: TripPlan, hit: (name: string) => boolean): PlaceRefMatch[] {
  const matches: PlaceRefMatch[] = [];
  const sections = trip.itinerary.sections;
  for (const [sectionIndex, section] of sections.entries()) {
    for (const [blockIndex, block] of section.blocks.entries()) {
      if (!isPlaceBlock(block)) continue;
      // Real trips are not guaranteed to name every place
      const place: Partial<PlaceData> = block.place;
      const name = normalize(place.name ?? "");
      if (name && hit(name)) matches.push({ sectionIndex, blockIndex, section, block });
    }
  }
  return matches;
}

/**
 * Splits "<thing> on <day>" at the last " on ". Unless what follows reads as a
 * day, the words are part of a name. Dashes are left alone there, for ISO dates.
 */
function splitCompound(trip: TripPlan, ref: string): { left: string; dates: string[] } | null {
  const text = ref.replace(/\s+/g, " ");
  const at = text.toLowerCase().lastIndexOf(" on ");
  if (at < 0) return null;
  const dates = datesMeant(trip, text.slice(at + 4));
  return dates && { left: normalize(text.slice(0, at)), dates };
}

function finalize(candidates: PlaceRefMatch[]): PlaceRefResult {
  const [first, ...others] = candidates;
  if (!first) return { kind: "none" };
  if (others.length === 0) return { kind: "unique", match: first };
  return {
    kind: "ambiguous",
    candidates: candidates.slice(0, MAX_AMBIGUOUS_CANDIDATES),
  };
}

function normalize(s: string): string {
  // Collapse runs of whitespace and punctuation dashes (hyphens, en/em-dashes)
  // so "Roppongi Hills - Tokyo City View" matches "Roppongi Hills Tokyo City View".
  return s
    .replace(/[\s\-–—]+/g, " ")
    .trim()
    .toLowerCase();
}
