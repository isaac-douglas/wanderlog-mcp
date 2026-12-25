/**
 * Naming the things in a day or list: places and bookings as the other tools do,
 * notes and checklists by a piece of their text or title.
 */
import { WanderlogValidationError } from "../errors.js";
import {
  datesMeant,
  describeBlock,
  holdsWords,
  inBookingOrder,
  normalize,
  nthOf,
  withoutArticle,
} from "../resolvers/booking.js";
import {
  parseOrdinal,
  type PlaceRefMatch,
  type PlaceRefResult,
  findPlaceRefs,
  findUncounted,
} from "../resolvers/place-ref.js";
import { ordinalLabel, retryAdvice } from "../resolvers/retry.js";
import { deltaPlainText } from "../rich-text.js";
import type { Block, TripPlan } from "../types.js";
import { defined, nonEmpty } from "../guards.js";
import { isChecklistBlock, isPlaceBlock, isTransitBlock } from "../types.js";
import { headingLabel } from "./shared.js";
import { quoted } from "./tool-result.js";

/** "note: …" and "checklist: …" name one by its words, whatever places are called. */
const KIND_PREFIX = /^(note|checklist):\s*/i;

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

/** A reference taken apart: "note:", an ordinal on either side of it, and the rest. */
function readRef(ref: string) {
  let rest = ref.trim();
  let position: number | "last" | undefined;
  const takeOrdinal = () => {
    const found = parseOrdinal(withoutArticle(rest.toLowerCase()));
    if (position !== undefined || !found) return;
    position = found.position;
    rest = rest.slice(rest.length - found.rest.length);
  };
  takeOrdinal();
  const [marked = "", kind] = KIND_PREFIX.exec(rest) ?? [];
  rest = rest.slice(marked.length);
  takeOrdinal();
  return { kind: kind?.toLowerCase(), position, name: rest };
}

/** `name` without " on <day>", and the dates that names. */
function splitDay(trip: TripPlan, name: string) {
  const at = name.toLowerCase().lastIndexOf(" on ");
  const dates = at > 0 ? datesMeant(trip, name.slice(at + 4)) : null;
  return dates ? { bare: name.slice(0, at), dates } : { bare: name, dates };
}

/**
 * What `ref` can mean, anywhere in the trip, before any ordinal counts. Notes and
 * checklists are matched by their words only when the reference starts with "note:" or
 * "checklist:", or no place or booking matches its name, not even partly.
 */
function candidatesFor(trip: TripPlan, ref: string) {
  const { kind, position, name } = readRef(ref);
  const { bare, dates } = splitDay(trip, name);
  const onDay = (m: PlaceRefMatch) => !dates || dates.includes(String(m.section.date));
  // The words as written, ordinal and all, without day and article
  const whole = splitDay(trip, ref.trim().replace(KIND_PREFIX, "")).bare;
  const phrase = withoutArticle(whole.toLowerCase());
  const none: PlaceRefMatch[] = [];
  const read = { kind, position, name, bare, booked: true, anywhere: none, written: none };
  if (!kind) {
    // "Second Cup" may be a name, which the resolver weighs against the second cup
    const isName = trip.itinerary.sections.some((s) =>
      s.blocks.some(
        (b) => isPlaceBlock(b) && holdsWords(normalize(b.place.name), normalize(phrase)),
      ),
    );
    if (position !== undefined && isName) {
      const anywhere = findPlaceRefs(trip, whole);
      const pool = findPlaceRefs(trip, ref);
      return { ...read, pool, anywhere, position: undefined, bare: whole };
    }
    // After one ordinal the rest is a name: "1st first aid" counts what is called "first aid"
    const doubled = parseOrdinal(withoutArticle(name.toLowerCase())) !== null;
    const search = doubled ? findUncounted : findPlaceRefs;
    const eitherWay = (words: string) => {
      const typed = search(trip, words);
      return typed.length > 0 ? typed : search(trip, withoutArticle(words.toLowerCase()));
    };
    const anywhere = eitherWay(bare);
    // None on the day asked for still means places are meant, not notes
    if (anywhere.length > 0) {
      const pool = doubled ? anywhere.filter(onDay) : eitherWay(name);
      // "first aid" in a note says more than the "aid" in "Adelaide Zoo"
      const partly = pool.every(
        (m) => isPlaceBlock(m.block) && normalize(m.block.place.name) !== normalize(bare),
      );
      const said =
        position !== undefined && pool.length > 0 && partly
          ? byText(trip, phrase, undefined).filter(onDay)
          : [];
      return { ...read, pool, anywhere, written: said };
    }
  }
  const spelt = byText(trip, phrase, kind);
  const words = withoutArticle(bare.toLowerCase());
  return {
    ...read,
    pool: (spelt.length > 0 ? spelt : byText(trip, words, kind)).filter(onDay),
    position: spelt.length > 0 ? undefined : position,
    name: kind ? `${kind}: ${name}` : name,
    booked: false,
  };
}

function pickOf(matches: PlaceRefMatch[]): PlaceRefResult {
  const [match, ...others] = matches;
  if (!match) return { kind: "none" };
  return others.length > 0 ? { kind: "ambiguous", candidates: matches } : { kind: "unique", match };
}

/** The one of `matches` that `position` counts to. Bookings count in date order. */
function count(
  matches: PlaceRefMatch[],
  position: number | "last" | undefined,
  booked: boolean,
): PlaceRefResult {
  if (position === undefined) return pickOf(matches);
  if (booked) return nthOf(inBookingOrder(matches), position);
  return pickOf(matches.slice(position === "last" ? -1 : position - 1).slice(0, 1));
}

type Found =
  | PlaceRefResult
  | { kind: "elsewhere"; match: PlaceRefMatch }
  | { kind: "counts"; inside: PlaceRefMatch[] }
  | { kind: "both"; matches: PlaceRefMatch[] };

/**
 * What `ref` names in the section with `sectionId`, or the whole trip without one. A
 * section only narrows what the trip's matches are. "1st" or "2nd" must also count the
 * same there as over the trip, which is how the lists show it; "last" is the last there.
 */
function lookUp(trip: TripPlan, ref: string, sectionId: number | undefined) {
  const read = candidatesFor(trip, ref);
  const { pool, position, booked, written } = read;
  const result = (found: Found) => ({ ...read, found });
  if (written.length > 0) return result({ kind: "both", matches: [...written, ...pool] });
  const whole = count(pool, position, booked);
  if (sectionId === undefined) return result(whole);
  const inside = pool.filter((m) => m.section.id === sectionId);
  const here = count(inside, position, booked);
  if (typeof position === "number") {
    if (whole.kind !== "unique") return result({ kind: "none" });
    const { match } = whole;
    if (here.kind === "none" && match.section.id !== sectionId) {
      return result({ kind: "elsewhere", match });
    }
    if (here.kind !== "unique" || here.match.block !== match.block) {
      return result({ kind: "counts", inside });
    }
  }
  if (here.kind !== "none") return result(here);
  // Nothing here, so any match is elsewhere
  const [match] = pool;
  return result(match ? { kind: "elsewhere", match } : { kind: "none" });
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
    // Callers only ask whether it is unique, and what it then matched
    return lookUp(trip, tried, sectionId).found as PlaceRefResult;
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
        const reached = resolve(tried);
        const own = reached.kind === "unique" && reached.match.block === defined(listed[i]).block;
        return own ? ` [use "${tried}"]` : note;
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
  const total = candidates.length;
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
  const { found, booked, kind, name, bare, anywhere } = lookUp(trip, ref, sectionId);
  if (found.kind === "unique") return found.match;
  const given = ref.trim();
  const byWords = `write "note: ${given}" or "checklist: ${given}"`;
  const otherwise = ` To mean a note or checklist that says so, ${byWords}.`;
  if (found.kind === "both") {
    const { matches } = found;
    const listed = matches
      .slice(0, 10)
      .map((m, i) => `  ${String(i + 1)}. ${blockName(m.block)} — ${placeLabel(m.section)}`);
    const cut = matches.length > 10 ? ` (10 of ${String(matches.length)} shown)` : "";
    throw new WanderlogValidationError(
      `"${ref}" may be the words of a note or checklist, or a place, so nothing was changed${cut}:\n${listed.join("\n")}`,
      `For the words, ${byWords}; for a place, give its full name.`,
    );
  }
  if (found.kind === "elsewhere") {
    throw new WanderlogValidationError(
      `"${ref}" is not in the destination; it is in ${placeLabel(found.match.section)}. Nothing was changed.${booked ? otherwise : ""}`,
    );
  }
  if (found.kind === "none") {
    if (anywhere.length > 0) {
      const where = [...new Set(anywhere.map((m) => placeLabel(m.section)))].join(", ");
      throw new WanderlogValidationError(
        `No place or booking matches "${ref}"; "${bare}" is in ${where}. Nothing was changed.${otherwise}`,
      );
    }
    const byItsWords =
      ' To mean a note or checklist, write "note: " or "checklist: " and a few words from it.';
    throw new WanderlogValidationError(
      `No itinerary block matching "${ref}" was found in "${trip.title}".`,
      `Use wanderlog_get_trip to inspect the current itinerary, then retry with a more specific name or role.${kind ? "" : byItsWords}`,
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
  const { lines, advice, cut } = listing(trip, name, found.inside, options);
  const where = placeLabel(section);
  // No plain ordinal reaches such a list as it stands, so there is always advice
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
  // `position` has passed insertionIndex, so the first "before" or "after" is its side
  const side = /before|after/i.exec(String(position))?.[0].toLowerCase();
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
