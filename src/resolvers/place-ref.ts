import type { Block, PlaceData, Section, TripPlan } from "../types.js";
import { isPlaceBlock } from "../types.js";
import {
  datesMeant,
  fold,
  holdsWords,
  inBookingOrder,
  isBookedAs,
  isOn,
  normalize,
  nthOf,
  startingAWord,
  type Pick,
  withoutArticle,
} from "./booking.js";
import { defined, oneLine } from "../guards.js";
import { WanderlogValidationError } from "../errors.js";
import { blockName, flat, words } from "./block-name.js";

export interface PlaceRefMatch {
  sectionIndex: number;
  blockIndex: number;
  section: Section;
  block: Block;
}

export type PlaceRefResult = Pick<PlaceRefMatch>;

const MAX_AMBIGUOUS_CANDIDATES = 10;

/** The words for each kind of booking, and where such bookings are filed. */
const KINDS: [words: string[], sectionType: string, isKind: (block: Block) => boolean][] = [
  [["the hotel", "hotel", "my hotel"], "hotels", isPlaceBlock],
  [["the flight", "flight", "my flight", "flights"], "flights", isType("flight")],
  [["the train", "train", "my train"], "transit", isType("train")],
  [["the ferry", "ferry", "my ferry"], "transit", isType("ferry")],
  [["the bus", "bus", "my bus"], "transit", isType("bus")],
  [
    ["the rental car", "rental car", "my rental car", "the car", "car", "my car"],
    "rentalCars",
    isType("rentalCar"),
  ],
];

function isType(type: string) {
  return (block: Block) => block.type === type;
}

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
 *   - Kind words ("the hotel", "flight", "my train", "ferry", "bus", "car")
 *     name every such booking. With none, they match names only as whole words.
 *   - Otherwise the exact name, then the names holding the text, with bookings
 *     named by carrier, route or flight code.
 *   - An ordinal prefix ("1st X", "the second X", "last X") picks the N-th or
 *     last of those, bookings in date order. A name holding the whole phrase as
 *     words is another reading, so both are returned.
 *
 * Whatever more than one block can be meant by is ambiguous.
 *
 * Only when nothing matches as written are accents, apostrophes, dashes and periods
 * passed over, so "Sensoji" finds "Sensō-ji".
 * Whitespace is collapsed and trimmed before matching.
 */
export function resolvePlaceRef(trip: TripPlan, ref: string, whole = trip): PlaceRefResult {
  return finalize(findPlaceRefs(trip, ref, whole));
}

/** Words that stand for an item without naming one. */
const FILLER = /^(?:one|item|place|thing|stop|entry)$/;

/**
 * Refuses a reference that names nothing, only a day, an order, a word such as "one"
 * or several of these: "first on day 2", "on May 4", "the last one". Read as words, it
 * would take whatever holds them. A place called just that is meant. `among` limits
 * what is listed.
 */
export function refuseNoName(
  trip: TripPlan,
  ref: string,
  among: (block: Block) => boolean = () => true,
): void {
  const text = flat(ref);
  const on = /^(?:(.*) )?on (.+)/i.exec(text);
  const dates = datesMeant(trip, String(on?.[2]));
  const before = dates ? (defined(on)[1] ?? "") : text;
  const rest = withoutArticle(before.toLowerCase());
  const counted = parseOrdinal(rest)?.rest ?? rest;
  // An ordinal is all of it when it counts whatever is put after it
  const nothing =
    rest === "" ? dates !== null : FILLER.test(counted) || parseOrdinal(`${rest} x`)?.rest === "x";
  if (!nothing) return;
  const onThose = (block: Block, section: Section) =>
    // A note or checklist is on its section's day; a booking can last several
    Boolean(dates?.some((day) => section.date === day || isOn({ block, section }, [day])));
  if (matchWholeName(trip, normalize(text)).length > 0) return;
  // "the last one on day 2" counts the places called "One", but only those on that day
  const named = [before, rest, counted].map(normalize);
  const called = matchNames(trip, (name) => named.includes(name));
  if (called.some((m) => !dates || onThose(m.block, m.section))) return;

  const there = matchBlocks(trip, (block, section) => among(block) && onThose(block, section));
  const lines = there.map((m, i) => `\n  ${String(i + 1)}. ${blockName(m.block)}`);
  const listed = lines.length > 0 ? ` On ${String(dates)}:${lines.join("")}` : "";
  throw new WanderlogValidationError(
    `"${text}" names nothing to act on, so nothing was changed.${listed}`,
    "Call again with the name of the one you mean, or a few words from it.",
  );
}

/**
 * Every place and booking `ref` can mean: resolvePlaceRef without its limit on candidates.
 * A `trip` cut down to one section still reads days and known names from the `whole` one.
 */
export function findPlaceRefs(trip: TripPlan, ref: string, whole = trip): PlaceRefMatch[] {
  const either = (words: string) => {
    const written = findAsWritten(trip, words, whole);
    return written.length > 0 ? written : findFolded(trip, words, whole, findAsWritten);
  };
  const found = either(ref);
  // "the Louvre" means Louvre, where nothing is called that with its article: a name that only
  // holds the words may not be meant. A kind word keeps it: "the car" is not the Car Museum
  const loose = (text: string) => normalize(fold(text));
  const phrase = splitCompound(whole, ref)?.left ?? normalize(ref);
  if (
    KINDS.some(([words]) => words.includes(phrase)) ||
    found.some((m) => isPlaceBlock(m.block) && loose(writtenName(m.block)) === loose(phrase))
  ) {
    return found;
  }
  const bare = either(ref.trim().replace(/^the /i, ""));
  const isIn = (list: PlaceRefMatch[]) => (m: PlaceRefMatch) =>
    list.some((f) => f.sectionIndex === m.sectionIndex && f.blockIndex === m.blockIndex);
  // In the order found, which an ordinal goes by
  if (bare.every(isIn(found))) return found;
  return matchBlocks(trip, () => true).filter(isIn([...found, ...bare]));
}

function findAsWritten(trip: TripPlan, ref: string, whole: TripPlan): PlaceRefMatch[] {
  const normalized = normalize(ref);
  if (!normalized) return [];

  // A name is taken whole before any of its words are read as instructions
  const named = matchWholeName(trip, normalized);
  if (named.length > 0) return named;

  const compound = splitCompound(whole, ref);
  if (compound) {
    // Nothing before "on" names nothing, where an empty string would match all
    if (!compound.left) return [];
    return pick(trip, whole, compound.left, (candidates) =>
      candidates.filter((c) => isOn(c, compound.dates)),
    );
  }
  return pick(trip, whole, normalized, (candidates) => candidates);
}

/** What goes by `ref`, none of its words read as an ordinal or a day. */
export function findUncounted(trip: TripPlan, ref: string): PlaceRefMatch[] {
  const find = (among: TripPlan, words: string) => findByRoleOrName(among, normalize(words));
  const written = find(trip, ref);
  return written.length > 0 ? written : findFolded(trip, ref, trip, find);
}

/**
 * What `find` gets with the reference and the trip's place names folded, with dashes
 * and periods once as spaces and once left out ("senso ji", "7eleven").
 */
function findFolded(
  trip: TripPlan,
  ref: string,
  whole: TripPlan,
  find: (trip: TripPlan, ref: string, whole: TripPlan) => PlaceRefMatch[],
): PlaceRefMatch[] {
  const found = [" ", ""].flatMap((joiner) =>
    find(foldNames(trip, joiner), fold(ref, joiner), foldNames(whole, joiner)),
  );
  return matchBlocks(trip, () => true).filter((m) =>
    found.some((f) => f.sectionIndex === m.sectionIndex && f.blockIndex === m.blockIndex),
  );
}

function foldNames(trip: TripPlan, joiner: string): TripPlan {
  const sections = trip.itinerary.sections.map((section) => ({
    ...section,
    blocks: section.blocks.map((block) =>
      isPlaceBlock(block)
        ? { ...block, place: { ...block.place, name: fold(writtenName(block), joiner) } }
        : block,
    ),
  }));
  return { ...trip, itinerary: { ...trip.itinerary, sections } };
}

/** Refuses what names nothing, and what is only inside a word of a place's name. */
export function refuseUnclearPlace(trip: TripPlan, ref: string): void {
  refuseNoName(trip, ref);
  refuseInsideAWord(trip, ref);
}

const listOf = ({ date, heading }: Section) =>
  date ? `day ${date}` : `"${oneLine(heading) || "a list with no heading"}"`;

/**
 * Refuses a reference that no name holds from the start of a word, though one holds it
 * inside a word: "market" may mean "Supermarket Pingo", and may mean a note about the
 * market. A note or checklist that says an ordinal phrase whole ("first aid") is meant.
 */
export function refuseInsideAWord(trip: TripPlan, ref: string, takesNotes = false): void {
  const phrase = withoutArticle(splitCompound(trip, ref)?.left ?? normalize(ref));
  const ordinal = parseOrdinal(phrase);
  const target = ordinal?.rest ?? phrase;
  // A kind word is in names by chance, as "bus" is in Columbus
  if (KINDS.some(([words]) => words.includes(target))) return;
  // Whatever the whole phrase finds, what is left of it after an ordinal finds too
  if (findPlaceRefs(trip, target).length > 0) return;
  if (ordinal) {
    const says = startingAWord(phrase);
    const said = matchBlocks(trip, (block) => !isPlaceBlock(block) && words(block).some(says));
    if (said.length > 0) return;
  }
  const loose = (text: string) => normalize(fold(text));
  const inside = matchNames(trip, (name) => loose(name).includes(loose(target)));
  if (inside.length === 0) return;
  const held = inside.map((m) => `${blockName(m.block)} (${listOf(m.section)})`).join(", ");
  const says = startingAWord(target);
  const [worded] = takesNotes
    ? matchBlocks(trip, (block) => !isPlaceBlock(block) && words(block).some(says))
    : [];
  const orWords = worded
    ? `, or "${worded.block.type}: ${target}" for what a ${worded.block.type} says`
    : "";
  throw new WanderlogValidationError(
    `"${target}" is only inside: ${held}, so nothing was changed.`,
    `Call again with the full name of the one you mean${orWords}.`,
  );
}

/** Resolves `ref`, which may start with an ordinal, among the candidates `narrow` keeps. */
function pick(
  trip: TripPlan,
  whole: TripPlan,
  ref: string,
  narrow: (candidates: PlaceRefMatch[]) => PlaceRefMatch[],
): PlaceRefMatch[] {
  const called = narrow(matchWholeName(trip, ref));
  if (called.length > 0) return called;

  const phrase = withoutArticle(ref);
  const ordinal = parseOrdinal(phrase);
  if (!ordinal) return narrow(findByRoleOrName(trip, ref));

  const exact = narrow(matchWholeName(trip, phrase));
  if (exact.length > 0) return exact;
  const counted = inBookingOrder(narrow(findByRoleOrName(trip, ordinal.rest)));
  const nth = nthOf(counted, ordinal.position);
  // "Second Cup Coffee" asked for as "Second Cup" may be meant, as may the second cup
  const named = narrow(matchPlaceWords(trip, phrase));
  // A day without the place so named does not turn its name into a count
  if (named.length === 0 && matchPlaceWords(whole, phrase).length > 0) return [];
  if (nth.kind === "none") return named;
  const picked = nth.kind === "unique" ? [nth.match] : nth.candidates;
  const others = named.filter((n) => picked.every((p) => p.block !== n.block));
  return [...picked, ...others];
}

/** The bookings a kind word names, else what else goes by that name. */
function findByRoleOrName(trip: TripPlan, ref: string): PlaceRefMatch[] {
  const kind = KINDS.find(([words]) => words.includes(ref));
  if (kind) {
    const booked = blocksOfKind(trip, kind[1], kind[2]);
    if (booked.length > 0) return booked;
  }

  const exact = matchWholeName(trip, ref);
  if (exact.length > 0) return exact;
  // "bus" is in Columbus, which nobody means by it
  if (kind) return matchPlaceWords(trip, ref);
  const inName = startingAWord(ref);
  return matchBlocks(trip, (block) =>
    isPlaceBlock(block) ? inName(writtenName(block)) : isBookedAs(block, ref),
  );
}

/** The bookings of one kind, in booking order. A note filed among them is not one. */
function blocksOfKind(
  trip: TripPlan,
  sectionType: string,
  isKind: (b: Block) => boolean,
): PlaceRefMatch[] {
  return inBookingOrder(
    matchBlocks(trip, (block, section) => section.type === sectionType && isKind(block)),
  );
}

function matchWholeName(trip: TripPlan, ref: string): PlaceRefMatch[] {
  return matchNames(trip, (name) => name === ref);
}

/** Places whose name holds `ref` as whole words: "Blast Tour" holds no "last tour". */
function matchPlaceWords(trip: TripPlan, ref: string): PlaceRefMatch[] {
  // Accents aside, as an ordinal's other reading is worth asking about
  return matchNames(trip, (name) => holdsWords(normalize(fold(name)), normalize(fold(ref))));
}

// A place with no name is never hit, since no reference is empty
function matchNames(trip: TripPlan, hit: (name: string) => boolean): PlaceRefMatch[] {
  return matchBlocks(trip, (block) => isPlaceBlock(block) && hit(placeName(block)));
}

// Real trips are not guaranteed to name every place
function writtenName({ place }: { place: Partial<PlaceData> }): string {
  return place.name ?? "";
}

function placeName(block: { place: Partial<PlaceData> }): string {
  return normalize(writtenName(block));
}

function matchBlocks(
  trip: TripPlan,
  hit: (block: Block, section: Section) => boolean,
): PlaceRefMatch[] {
  return trip.itinerary.sections.flatMap((section, sectionIndex) =>
    section.blocks.flatMap((block, blockIndex) =>
      hit(block, section) ? [{ sectionIndex, blockIndex, section, block }] : [],
    ),
  );
}

/**
 * Splits "<thing> on <day>" at the last " on ". Unless what follows reads as a
 * day, the words are part of a name. Dashes are left alone there, for ISO dates.
 */
function splitCompound(trip: TripPlan, ref: string): { left: string; dates: string[] } | null {
  const text = ref.replace(/\s/g, " ");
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
