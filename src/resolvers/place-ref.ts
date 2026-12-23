import type { Block, PlaceData, Section, TripPlan } from "../types.js";
import { isPlaceBlock } from "../types.js";
import { type DaySection, daysNamed, OUT_OF_RANGE } from "./day.js";
import { defined } from "../guards.js";

export interface PlaceRefMatch {
  sectionIndex: number;
  blockIndex: number;
  section: Section;
  block: Block;
}

export type PlaceRefResult =
  | { kind: "unique"; match: PlaceRefMatch }
  | { kind: "ambiguous"; candidates: PlaceRefMatch[] }
  | { kind: "none" };

const MAX_AMBIGUOUS_CANDIDATES = 10;

const HOTEL_KEYWORDS = new Set(["the hotel", "hotel", "my hotel"]);
const FLIGHT_KEYWORDS = new Set(["the flight", "flight", "my flight"]);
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
 *   - "<thing> on <day>" keeps the candidates for <thing> in that day's section.
 *   - An ordinal prefix ("1st X", "second X", "last X") picks the N-th or last
 *     candidate, unless the whole phrase is part of a place's name.
 *   - Role keywords ("the hotel", "the flight", "the train", "the ferry",
 *     "the bus", "the rental car") name the first such booking; with an ordinal,
 *     they count them all.
 *   - Otherwise the exact, then substring, case-insensitive match on the name.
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
    return pick(trip, compound.left, (candidates) =>
      candidates.filter((c) => compound.days.includes(c.section)),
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
  const exact = narrow(matchPlaceName(trip, ref, true));
  if (exact.length > 0) return finalize(exact);

  const ordinal = parseOrdinal(ref);
  if (ordinal) {
    const counted = narrow(findByRoleOrName(trip, ordinal.rest, true));
    const index = ordinal.position === "last" ? counted.length - 1 : ordinal.position - 1;
    // "Second Cup Coffee" asked for as "Second Cup" is that place, not a second cup
    const literal = narrow(matchPlaceName(trip, ref, false));
    if (literal.length > 0) return finalize(literal);
    const match = counted[index];
    return match ? { kind: "unique", match } : { kind: "none" };
  }

  return finalize(narrow(findByRoleOrName(trip, ref, false)));
}

/** A role word names the first such booking, or all of them for an ordinal to count. */
function findByRoleOrName(trip: TripPlan, ref: string, every: boolean): PlaceRefMatch[] {
  const role = matchRoleKeyword(trip, ref, every);
  if (role.length > 0) return role;

  const exact = matchPlaceName(trip, ref, true);
  return exact.length > 0 ? exact : matchPlaceName(trip, ref, false);
}

function matchRoleKeyword(trip: TripPlan, ref: string, every: boolean): PlaceRefMatch[] {
  if (HOTEL_KEYWORDS.has(ref)) return blocksOfRole(trip, "hotels", isPlaceBlock, every);
  if (FLIGHT_KEYWORDS.has(ref)) return blocksOfRole(trip, "flights", isType("flight"), every);
  if (TRAIN_KEYWORDS.has(ref)) return blocksOfRole(trip, "transit", isType("train"), every);
  if (FERRY_KEYWORDS.has(ref)) return blocksOfRole(trip, "transit", isType("ferry"), every);
  if (BUS_KEYWORDS.has(ref)) return blocksOfRole(trip, "transit", isType("bus"), every);
  if (RENTAL_CAR_KEYWORDS.has(ref)) {
    return blocksOfRole(trip, "rentalCars", isType("rentalCar"), every);
  }
  return [];
}

const isType = (type: string) => (block: Block) => block.type === type;

/** The bookings of one kind, in document order. A note filed among them is not one. */
function blocksOfRole(
  trip: TripPlan,
  sectionType: string,
  isRole: (b: Block) => boolean,
  every: boolean,
): PlaceRefMatch[] {
  const filed = trip.itinerary.sections.flatMap((section, sectionIndex) =>
    section.type === sectionType
      ? section.blocks.map((block, blockIndex) => ({ sectionIndex, blockIndex, section, block }))
      : [],
  );
  const bookings = filed.filter((match) => isRole(match.block));
  if (every) return bookings;
  // With no booking, "the hotel" still names what is there, so that a tool can say what it is.
  // Transit holds several kinds, so there it names nothing
  const first = bookings[0] ?? (sectionType === "transit" ? undefined : filed[0]);
  return first ? [first] : [];
}

function matchPlaceName(trip: TripPlan, ref: string, whole: boolean): PlaceRefMatch[] {
  const matches: PlaceRefMatch[] = [];
  const sections = trip.itinerary.sections;
  for (const [sectionIndex, section] of sections.entries()) {
    for (const [blockIndex, block] of section.blocks.entries()) {
      if (!isPlaceBlock(block)) continue;
      // Real trips are not guaranteed to name every place
      const place: Partial<PlaceData> = block.place;
      const name = normalize(place.name ?? "");
      if (!name) continue;
      const hit = whole ? name === ref : name.includes(ref);
      if (hit) {
        matches.push({ sectionIndex, blockIndex, section, block });
      }
    }
  }
  return matches;
}

/**
 * Splits "<thing> on <day>" at the last " on ". Unless what follows reads as a
 * day, the words are part of a name. Dashes are left alone there, for ISO dates.
 */
function splitCompound(trip: TripPlan, ref: string): { left: string; days: Section[] } | null {
  const text = ref.replace(/\s+/g, " ");
  const at = text.toLowerCase().lastIndexOf(" on ");
  if (at < 0) return null;
  const days = daysMeant(trip, text.slice(at + 4));
  return days && { left: normalize(text.slice(0, at)), days };
}

/**
 * The days `ref` names: several when it is ambiguous, none when it is a day the
 * trip doesn't have, and null when it isn't a day at all.
 */
function daysMeant(trip: TripPlan, ref: string): DaySection[] | null {
  try {
    return daysNamed(trip, ref);
  } catch (err) {
    return (err as Error).message.startsWith(OUT_OF_RANGE) ? [] : null;
  }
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
