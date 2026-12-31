import type { FlightBlock, Section, TripPlan } from "../types.js";
import { isFlightBlock } from "../types.js";
import { datesMeant, inBookingOrder, isBookedAs, isOn, nthOf, withoutArticle } from "./booking.js";
import { parseOrdinal } from "./place-ref.js";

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
 *   - Route: "EWR-YYZ", "EWR → YYZ", "EWR to YYZ", or by city "Newark to Toronto"
 *   - Role keyword: "the flight" — unique only when the trip has one flight
 *   - Ordinals over any of the above, counted in departure order:
 *     "1st flight", "the second flight", "last flight", "2nd UA3553". Ambiguous
 *     when an undated flight, or two that leave together, leave the order open
 *   - A departure-date filter: "UA3553 on 2027-01-28" or "the flight on day 2"
 *
 * Unlike resolvePlaceRef, "the flight" never silently picks the first of
 * several flights: edits to the wrong booking are hard to notice.
 */
export function resolveFlightRef(trip: TripPlan, ref: string): FlightRefResult {
  const normalized = ref.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return { kind: "none" };

  const phrase = withoutArticle(normalized);
  const ordinal = parseOrdinal(phrase);
  const body = ordinal ? ordinal.rest : normalized;

  const onIndex = body.indexOf(" on ");
  const left = onIndex >= 0 ? body.slice(0, onIndex).trim() : body;
  const context = onIndex >= 0 ? body.slice(onIndex + 4).trim() : undefined;

  let candidates = matchLeft(allFlights(trip), left);
  if (context !== undefined) {
    const dates = datesMeant(trip, context) ?? [];
    candidates = candidates.filter((c) => isOn(c, dates));
  }

  if (ordinal) return capped(nthOf(candidates, ordinal.position));

  const [first, ...others] = candidates;
  if (!first) return { kind: "none" };
  if (others.length === 0) return { kind: "unique", match: first };
  return capped({ kind: "ambiguous", candidates });
}

function capped(result: FlightRefResult): FlightRefResult {
  if (result.kind !== "ambiguous") return result;
  return { kind: "ambiguous", candidates: result.candidates.slice(0, MAX_AMBIGUOUS_CANDIDATES) };
}

function allFlights(trip: TripPlan): FlightRefMatch[] {
  const flights: FlightRefMatch[] = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block, blockIndex) => {
      if (isFlightBlock(block)) flights.push({ sectionIndex, blockIndex, section, block });
    });
  });
  return inBookingOrder(flights);
}

function matchLeft(flights: FlightRefMatch[], left: string): FlightRefMatch[] {
  if (FLIGHT_KEYWORDS.has(left)) return flights;
  return flights.filter((f) => isBookedAs(f.block, left));
}
