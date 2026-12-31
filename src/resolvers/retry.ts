/**
 * What to tell someone whose reference fits several blocks. A tool only offers
 * a reference it has checked: following one must reach the block it stands by.
 */
import type { Block, RentalCarBlock, TripPlan } from "../types.js";
import { isFlightBlock, isPlaceBlock, isTransitBlock } from "../types.js";
import { type Filed, hasExpense, type Pick, spanOf, withoutArticle } from "./booking.js";
import { parseOrdinal } from "./place-ref.js";
import { oneLine } from "../guards.js";

export interface Retry {
  /** To put after each candidate's line. */
  notes: string[];
  /** Replaces the tool's own advice; null when "1st <ref>" and so on work as listed. */
  advice: string | null;
}

export function ordinalLabel(n: number): string {
  const suffix: [string, string, string, string] = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${String(n)}${suffix[(v - 20) % 10] ?? suffix[v] ?? suffix[0]}`;
}

/** How many blocks `ref` matches: the resolver lists ten, and an ordinal reaches the rest. */
export function countMatches(
  ref: string,
  listed: number,
  resolve: (ref: string) => Pick<Filed>,
): number {
  let count = listed;
  while (resolve(`${String(count + 1)}th ${ref}`).kind === "unique") count++;
  return count;
}

export function retryAdvice(
  trip: TripPlan,
  candidates: Filed[],
  ref: string,
  resolve: (ref: string) => Pick<Filed>,
): Retry {
  const reaches = (tried: string, { block }: Filed) => {
    const result = resolve(tried);
    return result.kind === "unique" && result.match.block === block;
  };
  const counted = (of: string) => candidates.map((_, i) => `${ordinalLabel(i + 1)} ${of}`);

  const paid = candidates.map((c) => (hasExpense(trip, c.block) ? " [has a linked expense]" : ""));
  const inOrder = counted(ref.replace(/^(?:the|my) /i, ""));
  if (candidates.every((c, i) => reaches(String(inOrder[i]), c))) {
    return { notes: paid, advice: null };
  }

  const base = parseOrdinal(withoutArticle(ref.trim().toLowerCase()))?.rest ?? ref;
  const found = candidates.map((c) => {
    const own = ownRefs(c);
    // A name that starts with an ordinal gets no second one
    const plain = own.filter((name) => !parseOrdinal(withoutArticle(name.toLowerCase())));
    return [...counted(base), ...own, ...plain.flatMap(counted)].find((tried) => reaches(tried, c));
  });
  const notes = found.map((tried, i) => {
    const note = tried === undefined ? " [cannot be told apart here]" : ` [use "${tried}"]`;
    return `${String(paid[i])}${note}`;
  });
  const lost = found.filter((tried) => tried === undefined).length;
  const onSite = "must be changed on wanderlog.com.";
  if (lost === found.length) {
    return { notes, advice: `These cannot be told apart here: the one you mean ${onSite}` };
  }
  const retry = "Call this tool again with the reference shown by the one you mean.";
  return {
    notes,
    advice: lost > 0 ? `${retry} One that cannot be told apart here ${onSite}` : retry,
  };
}

/** The ways a block can be named by itself, alone and with its date. */
function ownRefs({ section, block }: Filed): string[] {
  const date = spanOf({ section, block })?.start ?? section.date;
  return namesOf(block)
    .map(oneLine)
    .flatMap((name) => (date ? [name, `${name} on ${date}`] : [name]));
}

function namesOf(block: Block): string[] {
  if (isPlaceBlock(block)) return [block.place.name].filter(Boolean);
  if (isFlightBlock(block)) {
    const { airline, number } = block.flightInfo ?? {};
    return [
      number == null ? "" : `${airline?.iata ?? ""}${String(number)}`,
      route(block.depart?.airport?.iata, block.arrive?.airport?.iata),
    ].filter(Boolean);
  }
  if (isTransitBlock(block)) {
    return [
      block.carrier ?? "",
      route(block.depart?.place?.name, block.arrive?.place?.name),
    ].filter(Boolean);
  }
  // Candidates are places and bookings, so what is left is a rental car
  const { pickUp, dropOff } = block as RentalCarBlock;
  return [route(pickUp?.place?.name, dropOff?.place?.name)].filter(Boolean);
}

function route(from: string | undefined, to: string | undefined): string {
  return from && to ? `${from} to ${to}` : "";
}
