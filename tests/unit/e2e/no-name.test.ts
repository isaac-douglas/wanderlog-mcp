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
    placeBlock(903, "Milestone Cafe Second"),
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
  "the last one on day 2",
  "the 1st one on day 2",
  "item on day 2",
  "thing on May 4",
  "the stop on day 2",
  "second place on day 2",
  "entry on day 2",
  "second",
  "the last one",
  "the first one",
];

/** Every tool that takes a reference to something already in the trip. */
const TOOLS: [string, (ref: string) => Record<string, unknown>][] = [
  ["wanderlog_move_block", (ref) => ({ block: ref, target_day: "day 3" })],
  ["wanderlog_move_block", (ref) => ({ block: "Castle", before: ref })],
  ["wanderlog_add_note", (ref) => ({ text: "New", day: "day 2", position: `before ${ref}` })],
  ["wanderlog_add_note", (ref) => ({ text: "New", day: "day 2", position: `after ${ref}` })],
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

  it.each(REFS.filter((ref) => ref.includes(" on ") || ref.startsWith("on ")))(
    "lists what is on the day for %j",
    async (ref) => {
      const w = await startWorld(trip());

      const result = await w.call("wanderlog_move_block", {
        trip_key: KEY,
        block: ref,
        target_day: "day 3",
      });

      expect(result.text).toContain("Milestone Cafe Second");
      expect(result.text).toContain('note "Lunch"');
      expect(result.text).not.toContain("first aid");
    },
  );

  it("lists the day in full, numbered", async () => {
    const w = await startWorld(trip());

    const result = await w.call("wanderlog_remove_place", { trip_key: KEY, place_ref: "on day 2" });

    expect(result.text).toContain(
      'On 2026-05-04:\n  1. Bairro Hotel (check-in 2026-05-03, check-out 2026-05-05)\n  2. Milestone Cafe Second\n  3. note "Lunch"\n',
    );
    expect(result.text).toContain("Call again");
  });

  it("does not take a place called that from another day", async () => {
    const made = trip();
    blocksOf(made, S.day1).push(placeBlock(950, "One"));
    const w = await startWorld(made);

    const result = await w.call("wanderlog_remove_place", {
      trip_key: KEY,
      place_ref: "one on day 2",
    });

    expect(result.text).toContain("names nothing");
    expect(w.fake.ops).toEqual([]);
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

  it.each(["Salon day 2", "first aid on day 1", "kit on day 1", "stopover", "one more on day 1"])(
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
    ["One", "the last one on day 2"],
    ["Stop", "stop"],
    ["One", "the last one"],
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

describe("a day in a reference within one day", () => {
  /** A Cup Bar on each day, after another place. */
  const bars = (): TripPlan => {
    const made = trip(["Cup Bar"]);
    blocksOf(made, S.day1).push(placeBlock(940, "Cup Bar"));
    blocksOf(made, S.food).push(placeBlock(941, "Second Cup"));
    return made;
  };
  const reorder = async (ref: string, day: string) => {
    const w = await startWorld(bars());
    const result = await w.call("wanderlog_reorder_places", {
      trip_key: KEY,
      place_ref: ref,
      day,
      position: 1,
    });
    return { w, result };
  };

  it.each([
    ["Cup Bar on day 2", "day 2", S.day2, 910],
    ["Cup Bar on day 1", "day 1", S.day1, 940],
    ["1st Cup on May 4", "day 2", S.day2, 910],
  ])("reads %j against the whole trip", async (ref, day, section, id) => {
    const { w, result } = await reorder(ref, day);

    expect(result.isError, result.text).toBe(false);
    const places = blocksOf(w.fake.trip(KEY), section).filter((b) => b.type === "place");
    expect(places[0]?.id).toBe(id);
  });

  it.each([
    ["Cup Bar on day 1", "day 2"],
    ["Cup Bar on day 2", "day 1"],
    ["Second Cup on day 2", "day 2"],
  ])("does not take %j for one in %s", async (ref, day) => {
    const { w, result } = await reorder(ref, day);

    expect(result.isError, result.text).toBe(true);
    expect(w.fake.ops).toEqual([]);
  });
});

describe("what else the reply says", () => {
  it("lists only flights for a flight reference", async () => {
    const w = await startWorld(trip());

    const result = await w.call("wanderlog_edit_flight", {
      trip_key: KEY,
      flight: "first on 2026-05-03",
      notes: "New",
    });

    expect(result.text).toContain("TP 202");
    expect(result.text).not.toContain("Hotel");
    expect(result.text).not.toContain("note ");
  });

  it("names the place an expense is linked to", async () => {
    const w = await startWorld(trip());

    const result = await w.call("wanderlog_add_expense", {
      trip_key: KEY,
      place: "milestone",
      amount: 5,
      category: "food",
      description: "Tea",
    });

    expect(result.text).toContain("(linked to Milestone Cafe Second)");
  });
});
