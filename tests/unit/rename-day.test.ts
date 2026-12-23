import { describe, expect, it } from "vitest";
import { renameDay } from "../../src/tools/rename-day.ts";
import { must } from "../support/must.ts";
import { failure, reply, success, toolContext } from "../support/tool-context.ts";
import { lisbonTrip, S } from "../support/trips.ts";

async function rename(heading: string, day = "day 2", old = "") {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.day2]).heading = old;
  const world = toolContext(trip);
  const result = await renameDay(world.ctx, { trip_key: "T", day, heading });
  return { ...world, result: reply(result) };
}

describe("rename_day", () => {
  it.each([
    ["", "Sintra", '"(auto-generated)" → "Sintra"'],
    ["Sintra", "", '"Sintra" → "(auto-generated)"'],
  ])("renames %j to %j", async (old, heading, phrase) => {
    const { result, submitted } = await rename(heading, "May 4", old);

    expect(result).toEqual(success(`Renamed day 2026-05-04 in "Lisbon Getaway": ${phrase}`));
    expect(submitted).toEqual([
      [{ p: ["itinerary", "sections", S.day2, "heading"], od: old, oi: heading }],
    ]);
  });

  it("changes nothing when the heading is already that", async () => {
    const { result, submitted } = await rename("Sintra", "day 2", "Sintra");

    expect(result).toEqual(
      success('Day 2026-05-04 heading is already "Sintra" — no change made.'),
    );
    expect(submitted).toEqual([]);
  });

  it("refuses a day outside the trip", async () => {
    const { result, submitted } = await rename("x", "day 9");

    expect(result).toEqual(
      failure(
        'Day reference out of range: you asked for day 9\n\nTrip "Lisbon Getaway" runs 2026-05-03 to 2026-05-05 (3 days).\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "lisbontripkey" (no day filter) to see the available dates, then retry with a valid day.',
      ),
    );
    expect(submitted).toEqual([]);
  });
});
