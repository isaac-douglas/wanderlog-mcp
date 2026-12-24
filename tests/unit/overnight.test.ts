import { describe, expect, it } from "vitest";
import { startWorld } from "../support/harness.ts";
import { must } from "../support/must.ts";
import { CATALOG, KEY, LISBON, lisbonTrip } from "../support/trips.ts";

describe("a place that runs overnight", () => {
  const night = { trip_key: KEY, day: "day 2" };

  it("is added, set in two steps, sorted by its start and listed as given", async () => {
    const w = await startWorld({ trip: lisbonTrip(), geos: [LISBON] });
    w.fake.places = CATALOG;

    const added = await w.call("wanderlog_add_place", {
      ...night,
      place: "Time Out Market",
      start_time: "22:00",
      end_time: "01:00",
    });
    expect(added.text).toContain(
      "Scheduled: 22:00–01:00 (ends 01:00 the next day; if that's not meant, change it).",
    );
    await w.call("wanderlog_add_place", {
      ...night,
      place: "Time Out Market",
      start_time: "08:00",
    });

    const sorted = await w.call("wanderlog_sort_day", night);
    expect(sorted).toMatchObject({ isError: false });
    const read = await w.call("wanderlog_get_trip", { trip_key: KEY, day: "day 2" });
    const lines = read.text.split("\n").filter((line) => line.includes("Time Out Market"));
    expect(must(lines[0])).toContain("08:00 Time Out Market");
    expect(must(lines[1])).toContain("22:00–01:00 Time Out Market");
  });
});
