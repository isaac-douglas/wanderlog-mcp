import { isDeepStrictEqual } from "node:util";
/**
 * What the resolvers and the tools need to know about a block as a booking:
 * when it is, how bookings are counted, and how to tell two apart.
 */
import type {
  Block,
  FlightBlock,
  RentalCarBlock,
  Section,
  TransitBlock,
  TripPlan,
} from "../types.js";
import { isFlightBlock, isPlaceBlock, isTransitBlock } from "../types.js";
import { defined, oneLine } from "../guards.js";
import { daysNamed, OUT_OF_RANGE } from "./day.js";

export interface Filed {
  section: Section;
  block: Block;
}

interface Span {
  start?: string | undefined;
  time?: string | undefined;
  end?: string | undefined;
}

export type Pick<T> =
  { kind: "unique"; match: T } | { kind: "ambiguous"; candidates: T[] } | { kind: "none" };

/** The lower-case form in which names and references are compared. */
export function normalize(s: string): string {
  // Collapse runs of whitespace and punctuation dashes (hyphens, en/em-dashes)
  // so "Roppongi Hills - Tokyo City View" matches "Roppongi Hills Tokyo City View".
  return s
    .replace(/[\s\-–—]+/g, " ")
    .trim()
    .toLowerCase();
}

/** Letters that carry their mark in one piece, so taking marks off leaves them. */
const PLAIN: Record<string, string> = {
  đ: "d",
  Đ: "D",
  ð: "d",
  ø: "o",
  Ø: "O",
  ł: "l",
  Ł: "L",
  æ: "ae",
  Æ: "Ae",
  œ: "oe",
  Œ: "Oe",
  ß: "ss",
  ı: "i",
};

/**
 * `s` as it may be typed: without the accents of Latin and Greek letters and without
 * apostrophes, dashes and periods becoming `joiner`. Marks of other scripts make other
 * letters or words and stay, as does a dash between digits, for dates. Case is kept.
 */
export function fold(s: string, joiner = " "): string {
  return s
    .normalize("NFD")
    .replace(/(?<=[\p{sc=Latin}\p{sc=Greek}]\p{M}*)\p{M}/gu, "")
    .normalize("NFC")
    .replace(/[đĐðøØłŁæÆœŒßı]/g, (letter) => String(PLAIN[letter]))
    .replace(/['’‘ʼ′`´]/g, "")
    .replace(/(?<!\d)[-–—.]|[-–—.](?!\d)/g, joiner);
}

const literally = (ref: string) => ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where a word starts: not after a letter or a digit. */
const WORD_START = "(?<![\\p{L}\\p{M}\\p{N}])";

/** Scripts where any character may start a word: written without spaces, and Hangul. */
const UNSPACED =
  "[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}\\p{scx=Hangul}]";

/** Whether normalized `text` holds `ref` as whole words: "Columbus" holds no "bus". */
export function holdsWords(text: string, ref: string): boolean {
  return new RegExp(`${WORD_START}${literally(ref)}(?![\\p{L}\\p{M}\\p{N}])`, "u").test(text);
}

/**
 * Where a word starts within letters and digits: at a capital after a small letter
 * ("CentralWorld"), between letters and digits ("Pier39"), and between Latin and
 * another script.
 */
const JOINED =
  /(?<=\p{Ll}\p{M}*)(?=\p{Lu})|(?<=\p{L}\p{M}*)(?=\p{N})|(?<=\p{N})(?=\p{L})|(?<=\p{sc=Latin}\p{M}*)(?=(?!\p{sc=Latin})\p{L})|(?<=(?!\p{sc=Latin})\p{L}\p{M}*)(?=\p{sc=Latin})/gu;

/**
 * A test for a normalized `ref` in a text, as written, from the start of a word: "mile"
 * is in "Milestone", "one" is not. Built once for a search, as compiling the scripts
 * takes a while.
 */
export function startingAWord(ref: string): (text: string) => boolean {
  const start = `(?:${WORD_START}|(?<=${UNSPACED})|(?=${UNSPACED}))`;
  // A NUL marks each joint, which the reference may run over or leave a space at
  const letters = Array.from(ref, (c) => (c === " " ? "[ \\0]" : literally(c)));
  const pattern = new RegExp(`${start}${letters.join("\\0?")}`, "u");
  return (text) =>
    pattern.test(
      text
        .replace(/[\s\-–—]+/g, " ")
        .replace(JOINED, "\0")
        .toLowerCase(),
    );
}

/**
 * Whether `ref` names a booking by what it is: a flight by code or airport
 * route, a leg by carrier or "from to to", a rental car by its route.
 */
export function isBookedAs(block: Block, ref: string): boolean {
  if (isFlightBlock(block)) {
    const { depart, arrive } = block;
    return (
      isFlownAs(block, ref) || isRoute(ref, depart?.airport?.cityName, arrive?.airport?.cityName)
    );
  }
  if (isTransitBlock(block)) {
    const { carrier, type, depart, arrive } = block;
    const named = carrier && holdsWords(normalize(`${carrier} ${type}`), ref);
    return Boolean(named) || isRoute(ref, depart?.place?.name, arrive?.place?.name);
  }
  if (block.type !== "rentalCar") return false;
  const { pickUp, dropOff } = block as RentalCarBlock;
  return isRoute(ref, pickUp?.place?.name, dropOff?.place?.name);
}

function isRoute(ref: string, from: string | undefined, to: string | undefined): boolean {
  const start = normalize(from ?? "");
  const end = normalize(to ?? "");
  // Every "to" may be the one between the two names
  return [...ref.matchAll(/→|>| to /g)].some(({ 0: mark, index }) => {
    const left = ref.slice(0, index).trim();
    const right = ref.slice(index + mark.length).trim();
    return left !== "" && right !== "" && holdsWords(start, left) && holdsWords(end, right);
  });
}

/** Whether lower-case `ref` is the flight's code, number or airport route. */
export function isFlownAs(block: FlightBlock, ref: string): boolean {
  const route = /^([a-z]{3})(?:\s*(?:-|–|—|→|->|>|to)\s*| )([a-z]{3})$/.exec(ref);
  if (route) {
    const [, from, to] = route;
    return (
      block.depart?.airport?.iata?.toLowerCase() === from &&
      block.arrive?.airport?.iata?.toLowerCase() === to
    );
  }

  const code = parseFlightCode(ref.replace(/^flight\s+/, ""));
  const number = block.flightInfo?.number;
  if (!code || number == null) return false;
  if (withoutLeadingZeros(String(number).toLowerCase()) !== code.number) return false;
  return !code.airline || block.flightInfo?.airline?.iata?.toLowerCase() === code.airline;
}

/**
 * Splits "ua3553" into airline "ua" + number "3553". The prefix must contain a
 * letter so a bare "3553" is not misread as airline "35" + number "53".
 */
export function parseFlightCode(input: string): { airline?: string; number: string } | null {
  const compact = input.replace(/[\s-]/g, "").toLowerCase();
  if (/^\d{1,4}[a-z]?$/.test(compact)) return { number: withoutLeadingZeros(compact) };
  const match = /^([a-z0-9]{2})(\d{1,4}[a-z]?)$/.exec(compact);
  if (!match) return null;
  const airline = defined(match[1]);
  if (!/[a-z]/.test(airline)) return null;
  return { airline, number: withoutLeadingZeros(defined(match[2])) };
}

function withoutLeadingZeros(number: string): string {
  return number.replace(/^0+(?=\d)/, "");
}

/** Two entries that differ in nothing but their id: acting on either does the same. */
function isTwin(a: Block, b: Block): boolean {
  return isDeepStrictEqual({ ...a, id: 0 }, { ...b, id: 0 });
}

export function hasExpense(trip: TripPlan, block: Block): boolean {
  return Boolean(trip.itinerary.budget?.expenses?.some((e) => e["blockId"] === block.id));
}

/**
 * Says so when `block` was picked from identical bookings of its section. An
 * expense linked to one of them makes the choice matter.
 */
export function twinNote(trip: TripPlan, block: Block): string {
  const section = defined(trip.itinerary.sections.find((s) => s.blocks.includes(block)));
  if (!spanOf({ section, block })) return "";
  const twins = section.blocks.filter((other) => isTwin(other, block));
  if (twins.some((twin) => hasExpense(trip, twin))) return "";
  const count = twins.length;
  return count > 1
    ? ` It was one of ${String(count)} identical entries, so which one made no difference.`
    : "";
}

/** When a booking starts and ends, or null for a place that is not one. */
export function spanOf({ section, block }: Filed): Span | null {
  if (isPlaceBlock(block)) {
    if (section.type !== "hotels") return null;
    return {
      start: block.hotel?.checkIn ?? undefined,
      end: block.hotel?.checkOut ?? undefined,
    };
  }
  if (isFlightBlock(block)) return { start: block.depart?.date, time: block.depart?.time };
  if (isTransitBlock(block)) {
    return { start: block.depart?.date, time: block.depart?.time, end: block.arrive?.date };
  }
  // Only places and bookings are ever asked about, so what is left is a rental car
  const { pickUp, dropOff } = block as RentalCarBlock;
  return { start: pickUp?.date, time: pickUp?.time, end: dropOff?.date };
}

/**
 * Whether a block is on one of `dates`. A booking is on every day it lasts,
 * flights only on the day they leave; anything else is on its section's day.
 */
export function isOn(filed: Filed, dates: string[]): boolean {
  const span = spanOf(filed);
  if (!span) return dates.includes(filed.section.date ?? "");
  const first = span.start ?? span.end;
  if (first === undefined) return false;
  const last = span.end ?? first;
  return dates.some((date) => date >= first && date <= last);
}

/**
 * The dates `ref` names: several when it is ambiguous, none when it is a day the
 * trip doesn't have, and null when it isn't a day at all.
 */
export function datesMeant(trip: TripPlan, ref: string): string[] | null {
  const trimmed = ref.trim();
  // A booking can lie outside the trip, as an overnight flight to it does
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return [trimmed];
  try {
    return daysNamed(trip, ref).map((s) => s.date);
  } catch (err) {
    return (err as Error).message.startsWith(OUT_OF_RANGE) ? [] : null;
  }
}

/** "the last hotel" asks for what "last hotel" does. */
export function withoutArticle(ref: string): string {
  return ref.replace(/^(?:the|my) /, "");
}

/**
 * Bookings in the order they happen, undated ones last. A list holding anything
 * else keeps the order it is filed in.
 */
export function inBookingOrder<T extends Filed>(candidates: T[]): T[] {
  if (candidates.some((c) => !spanOf(c))) return candidates;
  const key = (c: T) => {
    const { start, time } = defined(spanOf(c));
    return `${start ?? "9999-99-99"}T${time ?? "00:00"}`;
  };
  return [...candidates].sort((a, b) => key(a).localeCompare(key(b)));
}

/**
 * The n-th or last of `candidates`, which must be in booking order. Bookings
 * whose order is unknown make it ambiguous: an undated one could be anywhere,
 * and two on one date need times to tell which is first. Identical entries are
 * counted as filed, since either one serves.
 */
export function nthOf<T extends Filed>(candidates: T[], position: number | "last"): Pick<T> {
  const match = candidates[position === "last" ? candidates.length - 1 : position - 1];
  if (!match) return { kind: "none" };
  const span = spanOf(match);
  if (!span || candidates.some((c) => !spanOf(c))) return { kind: "unique", match };
  const unsure = candidates.some((other) => {
    if (isTwin(other.block, match.block)) return false;
    const { start, time } = defined(spanOf(other));
    if (start === undefined || span.start === undefined) return true;
    if (start !== span.start) return false;
    return time === undefined || span.time === undefined || time === span.time;
  });
  return unsure ? { kind: "ambiguous", candidates } : { kind: "unique", match };
}

/** A block as listed among candidates: its name, and what tells it from its like. */
export function describeBlock(block: Block): string {
  if (isPlaceBlock(block)) {
    const { checkIn, checkOut } = block.hotel ?? {};
    const stay = [
      checkIn ? `check-in ${checkIn}` : "",
      checkOut ? `check-out ${checkOut}` : "",
    ].filter(Boolean);
    const name = oneLine(block.place.name || "") || "(unnamed place)";
    return stay.length > 0 ? `${name} (${stay.join(", ")})` : name;
  }
  // A flight with no code is already called "flight"
  if (isFlightBlock(block)) return `flight ${describeFlight(block).replace(/^flight /, "")}`;
  if (isTransitBlock(block)) return describeLeg(block, block.carrier, block.depart, block.arrive);
  if (block.type === "rentalCar") {
    const { pickUp, dropOff } = block as RentalCarBlock;
    return describeLeg(block, undefined, pickUp, dropOff);
  }
  return `${block.type} block`;
}

function describeLeg(
  block: Block,
  carrier: string | undefined,
  from: TransitBlock["depart"],
  to: TransitBlock["arrive"],
): string {
  const kind = block.type === "rentalCar" ? "rental car" : block.type;
  const places = `${oneLine(from?.place?.name ?? "?")} → ${oneLine(to?.place?.name ?? "?")}`;
  const when = [from?.date, from?.time].filter(Boolean).join(" ");
  return `${carrier ? `${oneLine(carrier)} ` : ""}${kind} ${places}${when ? ` ${when}` : ""}`;
}

/** Human-readable flight label, e.g. "UA 3553 EWR → YYZ 2027-01-28 07:45". */
export function describeFlight(block: FlightBlock): string {
  const airline = oneLine(block.flightInfo?.airline?.iata ?? block.flightInfo?.airline?.name ?? "");
  const number = block.flightInfo?.number != null ? String(block.flightInfo.number) : "";
  const code = [airline, number].filter(Boolean).join(" ") || "flight";
  const from = block.depart?.airport?.iata ?? "?";
  const to = block.arrive?.airport?.iata ?? "?";
  const when = [block.depart?.date, block.depart?.time].filter(Boolean).join(" ");
  return `${code} ${from} → ${to}${when ? ` ${when}` : ""}`;
}
