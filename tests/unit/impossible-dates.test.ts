// Through the server, so that a fix in either the input schema or the tool satisfies these
import { describe, expect, it } from "vitest";
import { startWorld } from "../support/harness.ts";
import { KEY, LISBON, lisbonTrip } from "../support/trips.ts";

describe("dates and times that do not exist", () => {
  // BUG: only the shape of these is checked, so they are stored and reported as a success
  it.fails.each<[string, object]>([
    ["add_journal", { place: "Belem", date: "2026-02-30" }],
    ["add_journal", { place: "Belem", time: "99:99" }],
    ["edit_journal", { title: "Castle", new_date: "2026-02-30" }],
    ["edit_journal", { title: "Castle", new_time: "25:61" }],
    ["add_expense", { amount: 1, description: "x", date: "2026-02-30" }],
    ["edit_expense", { description: "Seafood", new_date: "2026-02-30" }],
  ])("%s refuses %j", async (tool, args) => {
    const w = await startWorld({ trip: lisbonTrip(), geos: [LISBON] });

    const result = await w.call(`wanderlog_${tool}`, { trip_key: KEY, ...args });

    expect(result.isError).toBe(true);
    expect(w.fake.ops).toEqual([]);
  });
});
