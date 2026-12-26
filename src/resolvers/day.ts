import { WanderlogValidationError } from "../errors.js";
import type { Section, TripPlan } from "../types.js";
import { defined, titleText } from "../guards.js";

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

/** Starts the message for a reference that names a day the trip doesn't have. */
export const OUT_OF_RANGE = "Day reference out of range";

/**
 * Given a trip and a natural-language day reference, returns the section
 * matching that day. Accepts "day 2", "May 4", "2026-05-04".
 * Throws WanderlogValidationError with helpful message if unresolvable, or if
 * the reference names several days.
 */
export function resolveDay(trip: TripPlan, ref: string): DaySection {
  const matches = daysNamed(trip, ref);
  const [first] = matches;
  if (matches.some((s) => s.date !== first.date)) {
    const dates = matches.map((s) => s.date).join(" or ");
    throw new WanderlogValidationError(
      `Day reference "${ref}" is ambiguous: it could be ${dates}`,
      "Give the full date (YYYY-MM-DD) or the day number.",
    );
  }
  return first;
}

/**
 * Every day a reference can mean. Only a month and day can mean more than one,
 * on a trip longer than a year.
 */
export function daysNamed(trip: TripPlan, ref: string): [DaySection, ...DaySection[]] {
  const daySections = getDaySections(trip);
  const trimmed = ref.trim().toLowerCase();

  if (daySections.length === 0) {
    throw new WanderlogValidationError(
      `Trip "${titleText(trip.title)}" has no day-by-day plan`,
      "This trip does not yet have per-day sections to target.",
    );
  }

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoMatch) {
    const iso = trimmed;
    const section = daySections.find((s) => s.date === iso);
    if (!section) {
      throw outOfRange(trip, `no day matches ${iso}`);
    }
    return [section];
  }

  const dayNumMatch = /^day\s*(\d+)$/.exec(trimmed);
  if (dayNumMatch) {
    const n = Number.parseInt(defined(dayNumMatch[1]), 10);
    if (n < 1 || n > daySections.length) {
      throw outOfRange(trip, `you asked for day ${String(n)}`);
    }
    return [defined(daySections[n - 1])];
  }

  const plainNum = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : null;
  if (plainNum !== null) {
    if (plainNum < 1 || plainNum > daySections.length) {
      throw outOfRange(trip, `you asked for day ${String(plainNum)}`);
    }
    return [defined(daySections[plainNum - 1])];
  }

  const monthDayMatch = /^([a-z]+)\s+(\d{1,2})$/.exec(trimmed);
  if (monthDayMatch) {
    const monthName = defined(monthDayMatch[1]);
    const day = Number.parseInt(defined(monthDayMatch[2]), 10);
    const month = MONTHS[monthName];
    if (!month) {
      throw new WanderlogValidationError(
        `Unknown month "${monthName}" in day reference "${ref}"`,
        'Try a format like "day 2", "May 4", or "2026-05-04".',
      );
    }
    // The year comes from the trip's days: it can differ from the start's
    const suffix = `-${pad(month)}-${pad(day)}`;
    const [first, ...others] = daySections.filter((s) => s.date.endsWith(suffix));
    if (!first) {
      throw outOfRange(trip, `${monthName} ${String(day)} is not in this trip`);
    }
    return [first, ...others];
  }

  throw new WanderlogValidationError(
    `Could not understand day reference "${ref}"`,
    'Try a format like "day 2", "May 4", or "2026-05-04".',
  );
}

/** A day-by-day section, which always carries its date. */
export type DaySection = Section & { date: string };

export function getDaySections(trip: TripPlan): DaySection[] {
  return trip.itinerary.sections.filter(
    (s): s is DaySection => s.mode === "dayPlan" && Boolean(s.date),
  );
}

function pad(n: number): string {
  return n < 10 ? `0${String(n)}` : String(n);
}

function outOfRange(trip: TripPlan, detail: string): WanderlogValidationError {
  return new WanderlogValidationError(`${OUT_OF_RANGE}: ${detail}`, {
    hint: `Trip "${titleText(trip.title)}" runs ${trip.startDate} to ${trip.endDate} (${String(trip.days)} ${trip.days === 1 ? "day" : "days"}).`,
    followUps: [
      `Call wanderlog_get_trip with trip_key "${trip.key}" (no day filter) to see the available dates, then retry with a valid day.`,
    ],
  });
}
