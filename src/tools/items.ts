/**
 * Naming the things in a day or list: places and bookings as the other tools do,
 * notes and checklists by a piece of their text or title.
 */
import { WanderlogValidationError } from "../errors.js";
import { describeBlock } from "../resolvers/booking.js";
import { resolveDay } from "../resolvers/day.js";
import { normalize, withoutArticle } from "../resolvers/booking.js";
import {
  parseOrdinal,
  type PlaceRefMatch,
  type PlaceRefResult,
  resolvePlaceRef,
} from "../resolvers/place-ref.js";
import { countMatches, ordinalLabel, retryAdvice } from "../resolvers/retry.js";
import { deltaPlainText } from "../rich-text.js";
import type { Block, TripPlan } from "../types.js";
import { defined, nonEmpty } from "../guards.js";
import { isChecklistBlock, isPlaceBlock, isTransitBlock } from "../types.js";
import { headingLabel } from "./shared.js";
import { quoted } from "./tool-result.js";

/** "note: …" and "checklist: …" skip the places, which a note often mentions by name. */
const KIND_PREFIX = /^((?:\d+(?:st|nd|rd|th)|first|second|third|last)\s+)?(note|checklist):\s*/i;

/** The ordinal of a reference, ahead of or behind its kind. */
const ORDINAL =
  /^((?:note|checklist):\s*)?(?:(?:the|my)\s+)?(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last)\s+/i;

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

function short(text: string): string {
  const line = flat(text);
  return line.length > 40 ? `${line.slice(0, 37)}…` : line;
}

/** A note or checklist by its words, when it has any. */
function wordName(block: Block): string | undefined {
  const [title, firstItem = ""] = words(block);
  const known = short(nonEmpty(title) ?? firstItem);
  return known ? `${block.type} "${known}"` : undefined;
}

/** As replies and lists name an item: a place or booking with what tells it from its like. */
export function blockName(block: Block): string {
  return wordName(block) ?? describeBlock(block);
}

/** The shorter name, which refusals and annotate_place replies use. */
export function shortName(block: Block): string {
  if (isPlaceBlock(block)) return block.place.name;
  const worded = wordName(block);
  if (worded) return worded;
  if (block.type === "flight") {
    const flightInfo = "flightInfo" in block ? block.flightInfo : undefined;
    const airline = flightInfo?.airline?.iata;
    const number = flightInfo?.number;
    return airline || number ? `${airline ?? ""}${String(number ?? "")} flight` : "flight";
  }
  if (isTransitBlock(block)) {
    return block.carrier ? `${block.carrier} ${block.type}` : block.type;
  }
  return block.type === "rentalCar" ? "rental car" : `${block.type} block`;
}

const textOf = (block: Block) => ("text" in block ? block.text : undefined);

export function placeLabel(section: { mode?: string; date?: string | null; heading?: string }) {
  if (section.mode === "dayPlan" && section.date) return `day ${section.date}`;
  return `"${headingLabel(section)}"`;
}

/** The words a note or checklist can be found by; its own name for it first. */
function words(block: Block): string[] {
  if (block.type === "note") return [deltaPlainText(textOf(block))];
  if (!isChecklistBlock(block)) return [];
  return [block.title ?? "", ...block.items.map((item) => deltaPlainText(item.text))];
}

function byText(trip: TripPlan, ref: string, kind: string | undefined): PlaceRefMatch[] {
  const wanted = flat(ref).toLowerCase();
  if (!wanted) return [];
  return trip.itinerary.sections.flatMap((section, sectionIndex) =>
    section.blocks.flatMap((block, blockIndex) =>
      (kind === undefined || block.type === kind) &&
      words(block).some((each) => flat(each).toLowerCase().includes(wanted))
        ? [{ section, sectionIndex, block, blockIndex }]
        : [],
    ),
  );
}

function tryDay(trip: TripPlan, ref: string) {
  try {
    return resolveDay(trip, ref);
  } catch {
    return undefined;
  }
}

/** Matches by text, reading an ordinal or "on <day>" only if the words are not there as typed. */
function textMatches(trip: TripPlan, ref: string, kind: string | undefined): PlaceRefMatch[] {
  const typed = byText(trip, ref, kind);
  if (typed.length > 0) return typed;
  const ordinal = parseOrdinal(ref.toLowerCase());
  // "3rd Starbucks" with two of them means no note about Starbucks
  if (ordinal && !kind && resolvePlaceRef(trip, ordinal.rest).kind !== "none") return [];
  const body = ordinal ? ordinal.rest : ref;
  let found = byText(trip, body, kind);
  const at = body.toLowerCase().lastIndexOf(" on ");
  const day = found.length === 0 && at > 0 ? tryDay(trip, body.slice(at + 4)) : undefined;
  if (day) found = byText(trip, body.slice(0, at), kind).filter((m) => m.section.id === day.id);
  if (!ordinal) return found;
  const one = ordinal.position === "last" ? found.at(-1) : found[ordinal.position - 1];
  return one ? [one] : [];
}

function candidatesFor(trip: TripPlan, ref: string): PlaceRefMatch[] {
  const prefix = KIND_PREFIX.exec(ref.trim());
  if (prefix) {
    const rest = `${prefix[1] ?? ""}${ref.trim().slice(prefix[0].length)}`;
    return textMatches(trip, rest, defined(prefix[2]).toLowerCase());
  }
  const named = resolvePlaceRef(trip, ref);
  if (named.kind === "unique") return [named.match];
  if (named.kind === "ambiguous") return named.candidates;
  return textMatches(trip, ref, undefined);
}

/**
 * Everything `ref` names, in the whole trip or in one section of it. The others are
 * emptied rather than dropped, so that ordinals count only there and days resolve.
 */
function matchesFor(trip: TripPlan, ref: string, sectionId?: number): PlaceRefMatch[] {
  if (sectionId === undefined) return candidatesFor(trip, ref);
  const sections = trip.itinerary.sections.map((s) =>
    s.id === sectionId ? s : { ...s, blocks: [] },
  );
  return candidatesFor({ ...trip, itinerary: { ...trip.itinerary, sections } }, ref);
}

function pickOf(matches: PlaceRefMatch[]): PlaceRefResult {
  const [match, ...others] = matches;
  if (!match) return { kind: "none" };
  return others.length > 0 ? { kind: "ambiguous", candidates: matches } : { kind: "unique", match };
}

/** `ref` without " on <day>", and that day. */
function splitDay(trip: TripPlan, ref: string) {
  const at = ref.toLowerCase().lastIndexOf(" on ");
  const day = at > 0 ? tryDay(trip, ref.slice(at + 4)) : undefined;
  return day ? { name: ref.slice(0, at), day } : { name: ref, day: undefined };
}

/** Whether a block is a place called `ref`, with or without its ordinal and day. */
function calledExactly(trip: TripPlan, ref: string) {
  const { name, day } = splitDay(trip, ref);
  const bare = name.trim().replace(ORDINAL, "$1");
  const names = [ref, name, bare, withoutArticle(bare.toLowerCase())].map(normalize);
  return {
    day,
    is: (block: Block) => isPlaceBlock(block) && names.includes(normalize(block.place.name)),
  };
}

type Found =
  | PlaceRefResult
  | { kind: "elsewhere"; match: PlaceRefMatch; instead?: PlaceRefMatch | undefined }
  | { kind: "counts" };

function lookUp(trip: TripPlan, ref: string, sectionId: number | undefined): Found {
  const here = matchesFor(trip, ref, sectionId);
  const [first] = here;
  const exact = calledExactly(trip, ref);
  // Without a section these change nothing: `here` then holds whatever the trip does
  if (first && !exact.is(first.block)) {
    const match = trip.itinerary.sections
      .flatMap((section, sectionIndex) =>
        section.blocks.map((block, blockIndex) => ({ section, sectionIndex, block, blockIndex })),
      )
      .find((m) => (!exact.day || m.section.id === exact.day.id) && exact.is(m.block));
    if (match) return { kind: "elsewhere", match, instead: first };
  }
  const whole = matchesFor(trip, ref);
  const [named] = whole;
  if (ORDINAL.test(ref.trim()) && whole.length === 1 && named && first?.block !== named.block) {
    if (first || named.section.id === sectionId) return { kind: "counts" };
  }
  if (first) return pickOf(here);
  return named ? { kind: "elsewhere", match: named } : { kind: "none" };
}

const LOST = " [cannot be told apart here]";

/** The candidates for `ref` in a section or the trip, with a reference for each that needs one. */
function listing(
  trip: TripPlan,
  ref: string,
  candidates: PlaceRefMatch[],
  { sectionId, undatedAdvice }: { sectionId: number | undefined; undatedAdvice: string },
) {
  // Only references that are checked to reach their entry are offered
  const resolve = (tried: string): PlaceRefResult => {
    const found = lookUp(trip, tried, sectionId);
    return found.kind === "unique" ? found : { kind: "none" };
  };
  const listed = candidates.slice(0, 10);
  let { notes, advice } = retryAdvice(trip, listed, ref, resolve);
  const section = trip.itinerary.sections.find((s) => s.id === sectionId);
  if (section && notes.some((note) => note.includes(LOST))) {
    if (section.date) {
      // Notes have no names to add a day to, but the reference can take one
      const dated = `${ref} on ${section.date}`;
      notes = notes.map((note, i) => {
        const tried = `${ordinalLabel(i + 1)} ${dated}`;
        return resolve(tried).kind === "unique" ? ` [use "${tried}"]` : note;
      });
      advice = "Call this tool again with the reference shown by the one you mean.";
    } else {
      notes = notes.map((note) => note.replace(LOST, ""));
      advice = undatedAdvice;
    }
  }
  const lines = listed.map(
    (m, i) =>
      `  ${String(i + 1)}. ${blockName(m.block)} — ${placeLabel(m.section)}${String(notes[i])}`,
  );
  // How many there are is counted as filed, whatever may be offered
  const total = countMatches(ref, candidates.length, (tried) =>
    pickOf(matchesFor(trip, tried, sectionId)),
  );
  const cut = total > listed.length ? ` (${String(listed.length)} of ${String(total)} shown)` : "";
  return { lines: lines.join("\n"), advice, cut };
}

/**
 * The one item `ref` names, among those of `sectionId` if given. Several matches
 * are listed and none chosen.
 */
export function findItem(
  trip: TripPlan,
  ref: string,
  label: string,
  sectionId?: number,
): PlaceRefMatch {
  const found = lookUp(trip, ref, sectionId);
  if (found.kind === "unique") return found.match;
  if (found.kind === "none") {
    throw new WanderlogValidationError(
      `No itinerary block matching "${ref}" was found in "${trip.title}".`,
      "Use wanderlog_get_trip to inspect the current itinerary, then retry with a more specific name or role.",
    );
  }
  if (found.kind === "elsewhere") {
    const { match, instead } = found;
    const here = instead
      ? ` There is only ${blockName(instead.block)} there: to mean that, give its full name, or start with "note:" or "checklist:".`
      : "";
    throw new WanderlogValidationError(
      `"${ref}" is not in the destination; it is in ${placeLabel(match.section)}. Nothing was changed.${here}`,
    );
  }
  const undatedAdvice = `An undated list cannot be counted apart from the trip: ${
    label === "position"
      ? "use 'first' or 'last', or name a neighbour only one item matches"
      : "give `position` (a number) instead"
  }.`;
  const options = { sectionId, undatedAdvice };
  if (found.kind === "ambiguous") {
    const { lines, advice, cut } = listing(trip, ref, found.candidates, options);
    throw new WanderlogValidationError(
      `The ${label} reference "${ref}" is ambiguous${cut}:\n${lines}`,
      advice ?? `Retry with an ordinal prefix such as "1st ${ref}" or add a day filter.`,
    );
  }
  const section = defined(trip.itinerary.sections.find((s) => s.id === sectionId));
  const bare = ref.trim().replace(ORDINAL, "$1");
  const { lines, advice, cut } = listing(trip, bare, matchesFor(trip, bare, sectionId), options);
  const where = placeLabel(section);
  // Some candidate is not reached by counting here, so there is advice
  throw new WanderlogValidationError(
    `"${ref}" counts differently in ${where} and over the whole trip, as the lists show, so nothing was changed. In ${where}${cut}:\n${lines}`,
    String(advice),
  );
}

export const SINCE_REMOVED = "Someone else has removed the checklist since.";

export const POSITION_HELP =
  "'first', 'last' (default), 'before <item>' or 'after <item>', naming one already there by place name or a piece of its text";

/**
 * The index at which `position` puts something new among `length` entries;
 * `indexOf` finds the entry that "before" or "after" names.
 */
export function insertionIndex(
  position: string | undefined,
  length: number,
  indexOf: (ref: string) => number,
): number {
  const given = position?.trim() ?? "last";
  if (given.toLowerCase() === "last") return length;
  if (given.toLowerCase() === "first") return 0;
  const beside = /^(before|after)(?:\s*:\s*|\s+)(.+)$/i.exec(given);
  if (!beside) {
    throw new WanderlogValidationError(
      `Unknown position "${given}". Use 'first', 'last', 'before <item>' or 'after <item>'. Nothing was changed.`,
    );
  }
  const after = defined(beside[1]).toLowerCase() === "after";
  return indexOf(defined(beside[2])) + (after ? 1 : 0);
}

/** Which side of an item `position` asks for, if it names one. */
function sideOf(position: string | undefined): "before" | "after" | undefined {
  const side = /^(before|after)/i.exec(position?.trim() ?? "")?.[1]?.toLowerCase();
  return side as "before" | "after" | undefined;
}

/**
 * ", before <neighbour>" for a reply, so that a wrong pick shows. `at` is where
 * `position` puts the new entry among `entries` as they were.
 */
export function beside<T>(
  position: string | undefined,
  entries: T[],
  at: number,
  name: (entry: T) => string,
): string {
  const side = sideOf(position);
  if (!side) return "";
  return `, ${side} ${name(defined(entries[side === "before" ? at : at - 1]))}`;
}

/** Where `position` puts a new block in the section with `sectionId`, and beside what. */
export function blockInsertion(
  trip: TripPlan,
  sectionId: number,
  position: string | undefined,
): { at: number; beside: string; where: (blocks: Block[]) => number } {
  const { blocks } = defined(trip.itinerary.sections.find((s) => s.id === sectionId));
  const at = insertionIndex(
    position,
    blocks.length,
    (ref) => findItem(trip, ref, "position", sectionId).blockIndex,
  );
  const side = sideOf(position);
  const neighbour = side && defined(blocks[side === "before" ? at : at - 1]);
  // For a later step, when the trip may have changed: beside the same item, not a second lookup
  const where = (now: Block[]) => {
    if (!neighbour) return position?.trim().toLowerCase() === "first" ? 0 : now.length;
    const index = now.findIndex((block) => block.id === neighbour.id);
    if (index < 0) {
      throw new WanderlogValidationError(`${blockName(neighbour)} is no longer there.`);
    }
    return index + (side === "after" ? 1 : 0);
  };
  return { at, beside: beside(position, blocks, at, blockName), where };
}

/** A checklist's items as quoted back. */
export function checklistText(block: Block): string {
  if (!isChecklistBlock(block) || block.items.length === 0) return "(no items)";
  const lines = block.items.map(
    (item) => `${item.checked === true ? "[x]" : "[ ]"} ${flat(deltaPlainText(item.text))}`,
  );
  return quoted(lines.join("; "));
}
