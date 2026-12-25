import { describe, expect, it } from "vitest";
import type { TripPlan } from "../../../src/types.ts";
import { startWorld } from "../../support/harness.ts";
import { blocksOf, KEY, lisbonTrip, noteBlock, placeBlock, S } from "../../support/trips.ts";

/** Day 1 has two notes holding ordinal words; day 2 has a place and a note that hold none. */
const trip = (extra: string[] = []): TripPlan => {
  const made = lisbonTrip();
  blocksOf(made, S.day1).push(
    noteBlock(901, "first aid kit in the car\n"),
    noteBlock(902, "last train 23:10\n"),
  );
  blocksOf(made, S.day2).splice(
    0,
    Infinity,
    placeBlock(903, "Cafe Second"),
    noteBlock(904, "Lunch\n"),
    ...extra.map((name, i) => placeBlock(910 + i, name)),
  );
  return made;
};

const REFS = [
  "first on day 2",
  "1st on day 2",
  "the last on day 2",
  "last on May 4",
  "second on 2026-05-04",
  "on day 2",
  "second",
];

/** Every tool that takes a reference to something already in the trip. */
const TOOLS: [string, (ref: string) => Record<string, unknown>][] = [
  ["wanderlog_move_block", (ref) => ({ block: ref, target_day: "day 3" })],
  ["wanderlog_move_block", (ref) => ({ block: "Castle", before: ref })],
  ["wanderlog_add_note", (ref) => ({ text: "New", day: "day 2", position: `before ${ref}` })],
  ["wanderlog_move_place", (ref) => ({ place_ref: ref, target_day: "day 3" })],
  ["wanderlog_remove_place", (ref) => ({ place_ref: ref })],
  ["wanderlog_annotate_place", (ref) => ({ place: ref, note: "New" })],
  [
    "wanderlog_add_expense",
    (ref) => ({ place: ref, amount: 5, category: "food", description: "Tea" }),
  ],
  ["wanderlog_edit_flight", (ref) => ({ flight: ref, notes: "New" })],
  ["wanderlog_reorder_places", (ref) => ({ place_ref: ref, day: "day 2", position: 1 })],
];

describe("a reference that names a day or an order and nothing on it", () => {
  it.each(TOOLS.flatMap(([tool, args]) => REFS.map((ref) => [tool, ref, args(ref)] as const)))(
    "%s changes nothing for %j",
    async (tool, _ref, args) => {
      const w = await startWorld(trip());

      const result = await w.call(tool, { trip_key: KEY, ...args });

      expect(result.isError, result.text).toBe(true);
      expect(result.text).toContain("nothing was changed");
      expect(w.fake.ops).toEqual([]);
    },
  );

  it.each(REFS.slice(0, -1))("lists what is on the day for %j", async (ref) => {
    const w = await startWorld(trip());

    const result = await w.call("wanderlog_move_block", {
      trip_key: KEY,
      block: ref,
      target_day: "day 3",
    });

    expect(result.text).toContain("Cafe Second");
    expect(result.text).toContain('note "Lunch"');
    expect(result.text).not.toContain("first aid");
  });

  it("lists the day in full, numbered", async () => {
    const w = await startWorld(trip());

    const result = await w.call("wanderlog_remove_place", { trip_key: KEY, place_ref: "on day 2" });

    expect(result.text).toContain(
      'On 2026-05-04:\n  1. Bairro Hotel (check-in 2026-05-03, check-out 2026-05-05)\n  2. Cafe Second\n  3. note "Lunch"\n',
    );
    expect(result.text).toContain("Call again");
  });

  it("lists nothing for a day the trip does not have", async () => {
    const w = await startWorld(trip());

    const result = await w.call("wanderlog_remove_place", { trip_key: KEY, place_ref: "on day 9" });

    expect(result.text).toContain('"on day 9" names nothing to act on, so nothing was changed.\n');
  });

  it.each(["  first   on  day 2 ", "The Last On May 4", "note: second", "  note: second "])(
    "reads %j the same",
    async (ref) => {
      const w = await startWorld(trip());

      const result = await w.call("wanderlog_move_block", {
        trip_key: KEY,
        block: ref,
        target_day: "day 3",
      });

      expect(result.text).toContain("names nothing");
    },
  );

  it.each(["Salon day 2", "first aid on day 1", "kit on day 1"])(
    "leaves words that name something in %j",
    async (ref) => {
      const w = await startWorld(trip());

      const result = await w.call("wanderlog_remove_place", { trip_key: KEY, place_ref: ref });

      expect(result.text).not.toContain("names nothing");
    },
  );

  it.each(["note: last on May 4", "the first on day 9"])("refuses %j", async (ref) => {
    const w = await startWorld(trip());

    const result = await w.call("wanderlog_move_block", {
      trip_key: KEY,
      block: ref,
      target_day: "day 3",
    });

    expect(result.text).toContain("nothing was changed");
    expect(w.fake.ops).toEqual([]);
  });

  it.each<[string, string]>([
    ["The Last", "the last on day 2"],
    ["First", "first"],
    ["On Day 2", "on day 2"],
  ])("takes a place called %j", async (name, ref) => {
    const w = await startWorld(trip([name]));

    const result = await w.call("wanderlog_remove_place", { trip_key: KEY, place_ref: ref });

    expect(result.isError, result.text).toBe(false);
    expect(blocksOf(w.fake.trip(KEY), S.day2).map((b) => b.id)).toEqual([903, 904]);
  });
});

describe("a name that starts with an ordinal, on a day that has no such place", () => {
  /** Two Cup Bars on day 2; the Second Cup is among the food. */
  const cups = (): TripPlan => {
    const made = trip(["Cup Bar", "Cup Bar"]);
    blocksOf(made, S.food).push(placeBlock(930, "Second Cup"));
    return made;
  };

  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_move_block", { block: "Second Cup on day 2", target_day: "day 3" }],
    ["wanderlog_remove_place", { place_ref: "Second Cup on day 2" }],
    ["wanderlog_annotate_place", { place: "the Second Cup on day 2", note: "New" }],
  ])("%s does not count the cups instead", async (tool, args) => {
    const w = await startWorld(cups());

    const result = await w.call(tool, { trip_key: KEY, ...args });

    expect(result.isError, result.text).toBe(true);
    expect(w.fake.ops).toEqual([]);
  });
});
