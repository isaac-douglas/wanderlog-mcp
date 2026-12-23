import type { FlightBlock, Section, TripPlan } from "../types.js";
import { isFlightBlock } from "../types.js";
import { daysNamed } from "./day.js";
import { parseOrdinal } from "./place-ref.js";
import { defined } from "../guards.js";

export interface FlightRefMatch {
  sectionIndex: number;
  blockIndex: number;
  section: Section;
  block: FlightBlock;
}

export type FlightRefResult =
  | { kind: "unique"; match: FlightRefMatch }
  | { kind: "ambiguous"; candidates: FlightRefMatch[] }
  | { kind: "none" };

const MAX_AMBIGUOUS_CANDIDATES = 10;

const FLIGHT_KEYWORDS = new Set(["the flight", "flight", "my flight", "flights"]);

/**
 * Resolves a natural-language reference to a flight block.
 *
 * Accepted forms (case-insensitive, whitespace-tolerant):
 *   - Flight code: "UA3553", "UA 3553", "ua-3553", or a bare number "3553"
 *   - Route: "EWR-YYZ", "EWR → YYZ", "EWR to YYZ"
 *   - Role keyword: "the flight" — unique only when the trip has one flight
 *   - Ordinals over any of the above, counted in departure order:
 *     "1st flight", "second flight", "last flight", "2nd UA3553"
 *   - A departure-date filter: "UA3553 on 2027-01-28" or "the flight on day 2"
 *
 * Unlike resolvePlaceRef, "the flight" never silently picks the first of
 * several flights: edits to the wrong booking are hard to notice.
 */
export function resolveFlightRef(trip: TripPlan, ref: string): FlightRefResult {
  const normalized = ref.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return { kind: "none" };

  const ordinal = parseOrdinal(normalized);
  const body = ordinal ? ordinal.rest : normalized;

  const onIndex = body.indexOf(" on ");
  const left = onIndex >= 0 ? body.slice(0, onIndex).trim() : body;
  const context = onIndex >= 0 ? body.slice(onIndex + 4).trim() : undefined;

  let candidates = matchLeft(allFlights(trip), left);
  if (context !== undefined) {
    const dates = contextDates(trip, context);
    candidates = candidates.filter((c) => {
      const date = c.block.depart?.date;
      return date !== undefined && dates.includes(date);
    });
  }

  if (ordinal) {
    const index = ordinal.position === "last" ? candidates.length - 1 : ordinal.position - 1;
    const match = candidates[index];
    return match ? { kind: "unique", match } : { kind: "none" };
  }

  const [first, ...others] = candidates;
  if (!first) return { kind: "none" };
  if (others.length === 0) return { kind: "unique", match: first };
  return { kind: "ambiguous", candidates: candidates.slice(0, MAX_AMBIGUOUS_CANDIDATES) };
}

/** Human-readable flight label, e.g. "UA 3553 EWR → YYZ 2027-01-28 07:45". */
export function describeFlight(block: FlightBlock): string {
  const airline = block.flightInfo?.airline?.iata ?? block.flightInfo?.airline?.name ?? "";
  const number = block.flightInfo?.number != null ? String(block.flightInfo.number) : "";
  const code = [airline, number].filter(Boolean).join(" ") || "flight";
  const from = block.depart?.airport?.iata ?? "?";
  const to = block.arrive?.airport?.iata ?? "?";
  const when = [block.depart?.date, block.depart?.time].filter(Boolean).join(" ");
  return `${code} ${from} → ${to}${when ? ` ${when}` : ""}`;
}

function allFlights(trip: TripPlan): FlightRefMatch[] {
  const flights: FlightRefMatch[] = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block, blockIndex) => {
      if (isFlightBlock(block)) flights.push({ sectionIndex, blockIndex, section, block });
    });
  });
  // Stable sort: flights without a departure sort after dated ones, in document order.
  return flights.sort((a, b) => {
    const [x, y] = [departKey(a.block), departKey(b.block)];
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

function departKey(block: FlightBlock): string {
  const date = block.depart?.date;
  return date ? `${date}T${block.depart?.time ?? "00:00"}` : "~";
}

function matchLeft(flights: FlightRefMatch[], left: string): FlightRefMatch[] {
  if (FLIGHT_KEYWORDS.has(left)) return flights;

  const route = /^([a-z]{3})\s*(?:-|–|—|→|->|>|to)\s*([a-z]{3})$/.exec(left);
  if (route) {
    const [, from, to] = route;
    return flights.filter(
      (f) =>
        f.block.depart?.airport?.iata?.toLowerCase() === from &&
        f.block.arrive?.airport?.iata?.toLowerCase() === to,
    );
  }

  const compact = left.replace(/^flight\s+/, "").replace(/[\s-]/g, "");
  const code = parseFlightCode(compact);
  if (!code) return [];
  return flights.filter((f) => {
    const number = f.block.flightInfo?.number;
    if (number == null || withoutLeadingZeros(String(number).toLowerCase()) !== code.number) {
      return false;
    }
    if (!code.airline) return true;
    return f.block.flightInfo?.airline?.iata?.toLowerCase() === code.airline;
  });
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

// A day that can mean two dates matches either, leaving the flights ambiguous
function contextDates(trip: TripPlan, context: string): string[] {
  if (/^\d{4}-\d{2}-\d{2}$/.test(context)) return [context];
  try {
    return daysNamed(trip, context).map((s) => s.date);
  } catch {
    return [];
  }
}
