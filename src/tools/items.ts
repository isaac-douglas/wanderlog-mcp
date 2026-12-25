/**
 * Naming the things in a day or list: places and bookings as the other tools do,
 * notes and checklists by a piece of their text or title.
 */
import { WanderlogValidationError } from "../errors.js";
import { describeBlock } from "../resolvers/booking.js";
import { resolveDay } from "../resolvers/day.js";
import {
  parseOrdinal,
  type PlaceRefMatch,
  type PlaceRefResult,
  resolvePlaceRef,
} from "../resolvers/place-ref.js";
import { retryAdvice } from "../resolvers/retry.js";
import { deltaPlainText } from "../rich-text.js";
import type { Block, TripPlan } from "../types.js";
import { defined, nonEmpty } from "../guards.js";
import { isChecklistBlock, isPlaceBlock, isTransitBlock } from "../types.js";
import { headingLabel } from "./shared.js";
import { quoted } from "./tool-result.js";

/** "note: …" and "checklist: …" skip the places, which a note often mentions by name. */
const KIND_PREFIX = /^((?:\d+(?:st|nd|rd|th)|first|second|third|last)\s+)?(note|checklist):\s*/i;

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
export function matchesFor(trip: TripPlan, ref: string, sectionId?: number): PlaceRefMatch[] {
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
  const here = matchesFor(trip, ref, sectionId);
  const [first, ...others] = here;
  if (!first) {
    const elsewhere =
      sectionId === undefined
        ? undefined
        : matchesFor(trip, ref).find((m) => m.section.id !== sectionId);
    if (elsewhere) {
      throw new WanderlogValidationError(
        `"${ref}" is not in the destination; it is in ${placeLabel(elsewhere.section)}. Nothing was changed.`,
      );
    }
    throw new WanderlogValidationError(
      `No itinerary block matching "${ref}" was found in "${trip.title}".`,
      "Use wanderlog_get_trip to inspect the current itinerary, then retry with a more specific name or role.",
    );
  }
  if (others.length > 0) {
    // Only references that are checked to reach their entry are offered
    const listed = here.slice(0, 10);
    const { notes, advice } = retryAdvice(trip, listed, ref, (tried) =>
      pickOf(matchesFor(trip, tried, sectionId)),
    );
    const lines = listed.map(
      (m, i) =>
        `  ${String(i + 1)}. ${blockName(m.block)} — ${placeLabel(m.section)}${String(notes[i])}`,
    );
    throw new WanderlogValidationError(
      `The ${label} reference "${ref}" is ambiguous:\n${lines.join("\n")}`,
      advice ?? `Retry with an ordinal prefix such as "1st ${ref}" or add a day filter.`,
    );
  }
  return first;
}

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

/** Where `position` puts a new block in the section with `sectionId`. */
export function blockInsertionIndex(
  trip: TripPlan,
  sectionId: number,
  position: string | undefined,
): number {
  const { blocks } = defined(trip.itinerary.sections.find((s) => s.id === sectionId));
  return insertionIndex(
    position,
    blocks.length,
    (ref) => findItem(trip, ref, "position", sectionId).blockIndex,
  );
}

/** A checklist's items as quoted back. */
export function checklistText(block: Block): string {
  if (!isChecklistBlock(block) || block.items.length === 0) return "(no items)";
  const lines = block.items.map(
    (item) => `${item.checked === true ? "[x]" : "[ ]"} ${flat(deltaPlainText(item.text))}`,
  );
  return quoted(lines.join("; "));
}
