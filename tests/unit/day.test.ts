import { describe, expect, it } from "vitest";
import { WanderlogValidationError } from "../../src/errors.ts";
import { daysNamed, getDaySections, resolveDay } from "../../src/resolvers/day.ts";
import type { TripPlan } from "../../src/types.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { must } from "../support/must.ts";

const days = (...dates: string[]): TripPlan => ({
  ...queenstownTrip,
  startDate: must(dates[0]),
  itinerary: {
    sections: dates.map((date, id) => ({
      id,
      type: "normal",
      mode: "dayPlan",
      heading: "",
      date,
      blocks: [],
    })),
  },
});

const FORMATS = 'Try a format like "day 2", "May 4", or "2026-05-04".';

describe("resolveDay", () => {
  it.each([
    ["day 1", "2026-05-03"],
    ["day2", "2026-05-04"],
    ["  DAY   6 ", "2026-05-08"],
    ["1", "2026-05-03"],
    ["6", "2026-05-08"],
    ["May 4", "2026-05-04"],
    ["may  04", "2026-05-04"],
    ["2026-05-04", "2026-05-04"],
  ])("resolves %j to %s", (ref, date) => {
    expect(resolveDay(queenstownTrip, ref).date).toBe(date);
  });

  it("reads a bare two-digit day number", () => {
    const trip = days(...Array.from({ length: 10 }, (_, i) => `2027-01-${String(10 + i)}`));
    expect(resolveDay(trip, "10").date).toBe("2027-01-19");
  });

  it.each([
    ["jan", "01"],
    ["january", "01"],
    ["feb", "02"],
    ["february", "02"],
    ["mar", "03"],
    ["march", "03"],
    ["apr", "04"],
    ["april", "04"],
    ["may", "05"],
    ["jun", "06"],
    ["june", "06"],
    ["jul", "07"],
    ["july", "07"],
    ["aug", "08"],
    ["august", "08"],
    ["sep", "09"],
    ["sept", "09"],
    ["september", "09"],
    ["oct", "10"],
    ["october", "10"],
    ["nov", "11"],
    ["november", "11"],
    ["dec", "12"],
    ["december", "12"],
  ])("reads the month %s", (name, month) => {
    const trip = days("2027-01-10", `2027-${month}-09`, `2027-${month}-10`);
    expect(resolveDay(trip, `${name} 9`).date).toBe(`2027-${month}-09`);
    expect(resolveDay(trip, `${name} 10`).date).toBe(`2027-${month}-10`);
  });

  it.each([
    ["day 0", "you asked for day 0"],
    ["day 7", "you asked for day 7"],
    ["0", "you asked for day 0"],
    ["7", "you asked for day 7"],
    ["2026-05-15", "no day matches 2026-05-15"],
    ["June 1", "june 1 is not in this trip"],
  ])("rejects %j as out of range", (ref, detail) => {
    expect(() => resolveDay(queenstownTrip, ref)).toThrow(
      expect.objectContaining({
        constructor: WanderlogValidationError,
        message: `Day reference out of range: ${detail}`,
        hint: `Trip "${queenstownTrip.title}" runs 2026-05-03 to 2026-05-08 (6 days).`,
        followUps: [
          `Call wanderlog_get_trip with trip_key "${queenstownTrip.key}" (no day filter) to see the available dates, then retry with a valid day.`,
        ],
      }),
    );
  });

  it.each([
    "sometime next week",
    "x2026-05-04",
    "2026-05-04x",
    "the day 2",
    "day 2 please",
    "x3",
    "3x",
    "on may 4",
    "may 4th",
    "may 100",
    "may4",
  ])("does not understand %j", (ref) => {
    expect(() => resolveDay(queenstownTrip, ref)).toThrow(
      expect.objectContaining({
        message: `Could not understand day reference "${ref}"`,
        hint: FORMATS,
      }),
    );
  });

  it("names an unknown month", () => {
    expect(() => resolveDay(queenstownTrip, "Smarch 4")).toThrow(
      expect.objectContaining({
        message: 'Unknown month "smarch" in day reference "Smarch 4"',
        hint: FORMATS,
      }),
    );
  });

  it("says when a trip has no days", () => {
    const trip = { ...queenstownTrip, itinerary: { sections: [] } };
    expect(() => resolveDay(trip, "day 1")).toThrow(
      expect.objectContaining({
        message: `Trip "${trip.title}" has no day-by-day plan`,
        hint: "This trip does not yet have per-day sections to target.",
      }),
    );
  });

  const newYear = days("2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02");

  it.each([
    ["Dec 31", "2026-12-31"],
    ["december 30", "2026-12-30"],
    ["Jan 1", "2027-01-01"],
    ["January 02", "2027-01-02"],
    ["2026-12-31", "2026-12-31"],
    ["2027-01-01", "2027-01-01"],
    ["day 3", "2027-01-01"],
    ["4", "2027-01-02"],
  ])("resolves %j across the new year", (ref, date) => {
    expect(resolveDay(newYear, ref).date).toBe(date);
  });

  it.each(["Jan 3", "Dec 29", "2026-01-01", "2027-12-31"])(
    "does not move %j into another month or year",
    (ref) => {
      expect(() => resolveDay(newYear, ref)).toThrow("Day reference out of range");
    },
  );

  // No tool offers weekday names, so none is guessed at
  it.each(["Friday", "fri", "Fri Jan 1"])("refuses the weekday name %j", (ref) => {
    expect(() => resolveDay(newYear, ref)).toThrow("Could not understand day reference");
  });

  it("says a month and day is ambiguous when the trip has it twice", () => {
    const long = days("2026-05-04", "2026-12-31", "2027-05-04");
    expect(() => resolveDay(long, "May 4")).toThrow(
      expect.objectContaining({
        constructor: WanderlogValidationError,
        message: 'Day reference "May 4" is ambiguous: it could be 2026-05-04 or 2027-05-04',
        hint: "Give the full date (YYYY-MM-DD) or the day number.",
      }),
    );
    expect(resolveDay(long, "2027-05-04").date).toBe("2027-05-04");
    expect(resolveDay(long, "day 1").date).toBe("2026-05-04");
    expect(daysNamed(long, "may 4").map((s) => s.date)).toEqual(["2026-05-04", "2027-05-04"]);
  });

  it("takes the first of two sections with the same date", () => {
    expect(resolveDay(days("2026-05-04", "2026-05-04"), "May 4").id).toBe(0);
  });

  it("counts a one-day trip in the singular", () => {
    const trip = { ...days("2026-05-04"), days: 1 };
    expect(() => resolveDay(trip, "day 2")).toThrow(
      expect.objectContaining({ hint: expect.stringContaining("(1 day).") as string }),
    );
  });

  // Seeded, so that a failure repeats
  it("finds the calendar day for every month-and-day name, over trips that cross months and years", () => {
    let seed = 20261223;
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % below;
    };
    const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
    for (let run = 0; run < 200; run++) {
      const start = Date.UTC(2023 + random(8), random(12), 20 + random(20));
      const length = run % 20 === 0 ? 360 + random(20) : 1 + random(45);
      const dates = Array.from({ length }, (_, i) =>
        new Date(start + i * 86_400_000).toISOString().slice(0, 10),
      );
      const trip = days(...dates);
      // Inside the trip and up to ten days either side of it
      for (let probe = 0; probe < 10; probe++) {
        const at = new Date(start + (random(length + 20) - 10) * 86_400_000);
        const ref = `${must(months[at.getUTCMonth()])} ${String(at.getUTCDate())}`;
        const calendar = dates.filter((d) => d.slice(5) === at.toISOString().slice(5, 10));
        let found: string[];
        try {
          found = daysNamed(trip, ref).map((s) => s.date);
        } catch {
          found = [];
        }
        expect(found, `${ref} on ${must(dates[0])} + ${String(length)}`).toEqual(calendar);
      }
    }
  });
});

describe("getDaySections", () => {
  it("returns only the dated dayPlan sections, in order", () => {
    const trip = days("2026-05-03", "", "2026-05-04");
    trip.itinerary.sections.push({ ...must(trip.itinerary.sections[0]), id: 9, mode: "placeList" });
    expect(getDaySections(trip).map((s) => s.id)).toEqual([0, 2]);
  });
});
