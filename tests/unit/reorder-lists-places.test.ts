import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { reorderPlaces } from "../../src/tools/reorder-places.ts";
import { reorderSections } from "../../src/tools/reorder-sections.ts";
import { isPlaceBlock, type TripPlan } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { must } from "../support/must.ts";
import { failure, reply, success, toolContext } from "../support/tool-context.ts";
import { lisbonTrip, S } from "../support/trips.ts";

function makeTrip(): TripPlan {
  const trip = structuredClone(checklistTrip);
  must(trip.itinerary.sections[0]).heading = "Food";
  must(trip.itinerary.sections[0]).blocks.push(
    {
      id: 50002,
      type: "place",
      place: { name: "Bakery Beta", place_id: "beta" },
      startTime: "08:00",
    },
    {
      id: 50003,
      type: "note",
      text: { ops: [{ insert: "Walk between stops\n" }] },
    },
    {
      id: 50004,
      type: "place",
      place: { name: "Cafe Gamma", place_id: "gamma" },
      text: { ops: [{ insert: "Window seat\n" }] },
    },
  );
  trip.itinerary.sections.splice(1, 0, {
    id: 150,
    type: "normal",
    mode: "placeList",
    heading: "Sights",
    date: null,
    blocks: [],
  });
  return trip;
}

function makeFakeContext(trip = makeTrip()): {
  ctx: AppContext;
  snapshot: () => TripPlan;
  submittedOps: Json0Op[][];
} {
  const submittedOps: Json0Op[][] = [];
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };
  const client = {
    isSubscribed: true,
    version: 1,
    submit(ops: Json0Op[]) {
      submittedOps.push(ops);
      this.version += 1;
      return Promise.resolve();
    },
  };
  const ctx = {
    pool: { get: () => client },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;
  return { ctx, snapshot: () => entry.snapshot, submittedOps };
}

function customHeadings(trip: TripPlan): string[] {
  return trip.itinerary.sections
    .filter((section) => section.heading === "Food" || section.heading === "Sights")
    .map((section) => section.heading);
}

describe("reorderPlaces", () => {
  it("supports first and last boundary positions while preserving the complete block", async () => {
    const first = makeFakeContext();
    const gamma = structuredClone(must(must(first.snapshot().itinerary.sections[0]).blocks[2]));
    const firstResult = await reorderPlaces(first.ctx, {
      trip_key: "T",
      section: "Food",
      place_ref: "Cafe Gamma",
      position: 1,
    });
    expect(firstResult.isError).toBeUndefined();
    const firstPlaces = must(first.snapshot().itinerary.sections[0]).blocks.filter(isPlaceBlock);
    expect(firstPlaces.map((block) => block.place.name)).toEqual(["Cafe Gamma", "Bakery Beta"]);
    expect(firstPlaces[0]).toEqual(gamma);

    const last = makeFakeContext();
    const beta = structuredClone(must(must(last.snapshot().itinerary.sections[0]).blocks[0]));
    const lastResult = await reorderPlaces(last.ctx, {
      trip_key: "T",
      section: "Food",
      place_ref: "Bakery Beta",
      position: 2,
    });
    expect(lastResult.isError).toBeUndefined();
    const lastPlaces = must(last.snapshot().itinerary.sections[0]).blocks.filter(isPlaceBlock);
    expect(lastPlaces.map((block) => block.place.name)).toEqual(["Cafe Gamma", "Bakery Beta"]);
    expect(lastPlaces[1]).toEqual(beta);
  });

  it("rejects invalid positions, sections, days, and ambiguous names", async () => {
    const cases = [
      { section: "Food", place_ref: "Bakery Beta", position: 3 },
      { section: "Does not exist", place_ref: "Bakery Beta", position: 1 },
      { day: "day 9", place_ref: "Park Güell", position: 1 },
    ];
    for (const args of cases) {
      const fake = makeFakeContext();
      const result = await reorderPlaces(fake.ctx, { trip_key: "T", ...args });
      expect(result.isError).toBe(true);
      expect(fake.submittedOps).toHaveLength(0);
    }

    const duplicateTrip = makeTrip();
    must(duplicateTrip.itinerary.sections[0]).blocks.push({
      id: 50005,
      type: "place",
      place: { name: "Bakery Beta", place_id: "beta-2" },
    });
    const duplicate = makeFakeContext(duplicateTrip);
    const result = await reorderPlaces(duplicate.ctx, {
      trip_key: "T",
      section: "Food",
      place_ref: "Bakery Beta",
      position: 1,
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("ambiguous");
    expect(duplicate.submittedOps).toHaveLength(0);
  });
});

describe("reorderSections", () => {
  it("moves custom lists to first and last positions without rewriting content", async () => {
    const first = makeFakeContext();
    const sights = structuredClone(
      must(first.snapshot().itinerary.sections.find((section) => section.heading === "Sights")),
    );
    const firstResult = await reorderSections(first.ctx, {
      trip_key: "T",
      section: "Sights",
      position: 1,
    });
    expect(firstResult.isError).toBeUndefined();
    expect(customHeadings(first.snapshot())).toEqual(["Sights", "Food"]);
    expect(first.snapshot().itinerary.sections.find((section) => section.id === 150)).toEqual(
      sights,
    );

    const last = makeFakeContext();
    const lastResult = await reorderSections(last.ctx, {
      trip_key: "T",
      section: "Food",
      position: 2,
    });
    expect(lastResult.isError).toBeUndefined();
    expect(customHeadings(last.snapshot())).toEqual(["Sights", "Food"]);
  });

  it("rejects non-custom, duplicate, and out-of-range targets", async () => {
    const base = makeFakeContext();
    for (const args of [
      { section: "Arrival day", position: 1 },
      { section: "Food", position: 3 },
    ]) {
      const result = await reorderSections(base.ctx, { trip_key: "T", ...args });
      expect(result.isError).toBe(true);
    }
    expect(base.submittedOps).toHaveLength(0);

    const duplicateTrip = makeTrip();
    duplicateTrip.itinerary.sections.unshift({
      id: 151,
      type: "normal",
      mode: "placeList",
      heading: "Sights",
      date: null,
      blocks: [],
    });
    const duplicate = makeFakeContext(duplicateTrip);
    const result = await reorderSections(duplicate.ctx, {
      trip_key: "T",
      section: "Sights",
      position: 1,
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("ambiguous");
    expect(duplicate.submittedOps).toHaveLength(0);
  });
});

const SECTIONS = ["itinerary", "sections"];

describe("reorder_places replies", () => {
  const reorder = async (args: {
    place_ref: string;
    position: number;
    section?: string;
    day?: string;
  }) => {
    const world = toolContext(lisbonTrip());
    const result = await reorderPlaces(world.ctx, { trip_key: "T", ...args });
    return { ...world, result: reply(result) };
  };

  it.each([
    [{ section: "places", place_ref: "Castle", position: 2 }, "Castle", S.places, 0, 1],
    [{ day: "day 1", place_ref: "Jeronimos", position: 1 }, "Jeronimos Monastery", S.day1, 2, 0],
    [{ day: "day 1", place_ref: "Belem", position: 2 }, "Belem Tower", S.day1, 0, 3],
  ])("moves %o with one list move", async (args, name, sectionIndex, from, to) => {
    const { result, submitted } = await reorder(args);
    const label = sectionIndex === S.places ? 'section "Places to visit"' : "day 2026-05-03";

    expect(result).toEqual(
      success(
        `Placed ${name} at position ${String(args.position)} in ${label} of "Lisbon Getaway".`,
      ),
    );
    expect(submitted).toEqual([[{ p: [...SECTIONS, sectionIndex, "blocks", from], lm: to }]]);
  });

  it("sends nothing for a place already there", async () => {
    const { result, submitted } = await reorder({
      day: "day 1",
      place_ref: "Jeronimos",
      position: 2,
    });

    expect(result).toEqual(
      success('Placed Jeronimos Monastery at position 2 in day 2026-05-03 of "Lisbon Getaway".'),
    );
    expect(submitted).toEqual([]);
  });

  it("counts only places when checking the position", async () => {
    const { result } = await reorder({ day: "day 1", place_ref: "Belem", position: 3 });

    expect(result).toEqual(failure("Place position must be an integer from 1 to 2; received 3."));
  });

  it("reports a place that did not end up there", async () => {
    const world = toolContext(lisbonTrip(), { apply: (snapshot) => snapshot });

    const result = await reorderPlaces(world.ctx, {
      trip_key: "T",
      section: "places",
      place_ref: "Castle",
      position: 2,
    });

    expect(reply(result)).toEqual(failure("Reordered place is not at the requested position"));
  });

  it("reports a section that vanished while reordering", async () => {
    const world = toolContext(lisbonTrip(), {
      apply: (snapshot) => ({ ...snapshot, itinerary: { sections: [] } }),
    });

    const result = await reorderPlaces(world.ctx, {
      trip_key: "T",
      section: "places",
      place_ref: "Castle",
      position: 2,
    });

    expect(reply(result)).toEqual(failure("Reordered place is not at the requested position"));
  });
});

describe("reorder_sections replies", () => {
  // Lisbon's custom lists are Notes (section 0), Food (4) and Sights (5)
  const move = async (section: string, position: number, trip = lisbonTrip()) => {
    const world = toolContext(trip);
    const result = await reorderSections(world.ctx, { trip_key: "T", section, position });
    return { ...world, result: reply(result) };
  };
  const placed = (heading: string, position: number) =>
    success(
      `Placed custom section "${heading}" at position ${String(position)} in "Lisbon Getaway".`,
    );

  it.each([
    ["Notes", 2, 0, 4],
    ["Notes", 3, 0, 5],
    ["Food", 1, 4, 0],
    ["Food", 3, 4, 5],
    ["Sights", 1, 5, 0],
    ["Sights", 2, 5, 4],
  ])("moves %s to %i", async (heading, position, from, to) => {
    const { result, submitted, snapshot } = await move(heading, position);

    expect(result).toEqual(placed(heading, position));
    expect(submitted).toEqual([[{ p: [...SECTIONS, from], lm: to }]]);
    const lists = snapshot()
      .itinerary.sections.map((s) => s.heading)
      .filter((h) => ["Notes", "Food", "Sights"].includes(h));
    expect(lists[position - 1]).toBe(heading);
  });

  it.each([
    ["Notes", 1],
    ["Food", 2],
    ["Sights", 3],
  ])("sends nothing when %s is already at %i", async (heading, position) => {
    const { result, submitted } = await move(heading, position);

    expect(result).toEqual(placed(heading, position));
    expect(submitted).toEqual([]);
  });

  it("puts the list right before the one that now follows it, past sections in between", async () => {
    const trip = lisbonTrip();
    const [notes, flights, hotels, places, food, sights, ...days] = trip.itinerary.sections;
    trip.itinerary.sections = [notes, flights, food, hotels, sights, places, ...days].map((s) =>
      must(s),
    );

    const { result, submitted } = await move("Notes", 2, trip);

    expect(result).toEqual(placed("Notes", 2));
    expect(submitted).toEqual([[{ p: [...SECTIONS, 0], lm: 3 }]]);
  });

  it("accepts position 1 for the only custom list", async () => {
    const trip = lisbonTrip();
    trip.itinerary.sections = trip.itinerary.sections.filter(
      (_section, index) => index !== S.notes && index !== S.sights,
    );

    const { result, submitted } = await move("Food", 1, trip);

    expect(result).toEqual(placed("Food", 1));
    expect(submitted).toEqual([]);
  });

  it("can place an untitled list", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.sights]).heading = "";
    for (const day of [S.day1, S.day2, S.day3]) {
      must(trip.itinerary.sections[day]).heading = `Day ${String(day)}`;
    }

    expect((await move(" ", 3, trip)).result).toEqual(placed("(untitled)", 3));
  });

  const twoFoods = () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.sights]).heading = "Food";
    return trip;
  };

  it.each([
    [
      "an unknown section",
      "Bars",
      1,
      lisbonTrip(),
      'Section "Bars" not found in trip "Lisbon Getaway".',
    ],
    [
      "an ambiguous section",
      "Food",
      1,
      twoFoods(),
      'Section reference "Food" is ambiguous: 2 sections have that heading. Rename the duplicates before reordering.',
    ],
    [
      "a system section",
      "Flights",
      1,
      lisbonTrip(),
      'Section "Flights" is not a custom list and cannot be reordered with this tool.',
    ],
    [
      "a position past the custom lists",
      "Food",
      4,
      lisbonTrip(),
      "Custom-list position must be an integer from 1 to 3; received 4.",
    ],
  ])("refuses %s", async (_case, heading, position, trip, message) => {
    const { result, submitted } = await move(heading, position, trip);

    expect(result).toEqual(failure(message));
    expect(submitted).toEqual([]);
  });

  it.each<[string, (trip: TripPlan) => TripPlan]>([
    ["the order did not change", (trip) => trip],
    ["the lists are gone", (trip) => ({ ...trip, itinerary: { sections: [] } })],
  ])("reports a list that is not where asked when %s", async (_case, apply) => {
    const world = toolContext(lisbonTrip(), { apply });

    const result = await reorderSections(world.ctx, {
      trip_key: "T",
      section: "Food",
      position: 1,
    });

    expect(reply(result)).toEqual(
      failure("Reordered custom list is not at the requested position"),
    );
  });
});
