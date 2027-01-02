import { describe, expect, it } from "vitest";
import type { CacheEntry } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { moveBlock, moveBlockInputSchema } from "../../src/tools/move-block.ts";
import type { Block, PlaceBlock, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { failure, reply, success, toolContext } from "../support/tool-context.ts";
import { blocksOf, lisbonTrip, noteBlock, placeBlock, S } from "../support/trips.ts";

function place(id: number, name: string): PlaceBlock {
  return {
    id,
    type: "place",
    place: {
      name,
      place_id: `ChIJ_${String(id)}`,
      photo_urls: [`https://example.com/${String(id)}.jpg`],
    },
    text: { ops: [{ insert: `Notes for ${name}\n` }] },
    startTime: "09:00",
    endTime: "10:00",
    imageKeys: [`image-${String(id)}`],
  };
}

function fixture(): TripPlan {
  return {
    id: 1,
    key: "trip",
    title: "Move test",
    userId: 1,
    privacy: "private",
    startDate: "2026-08-01",
    endDate: "2026-08-01",
    days: 1,
    placeCount: 4,
    schemaVersion: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    contributors: [],
    itinerary: {
      sections: [
        {
          id: 10,
          type: "hotels",
          mode: "placeList",
          heading: "Hotels and lodging",
          date: null,
          blocks: [
            {
              ...place(50, "Test Hotel"),
              hotel: {
                checkIn: "2026-08-01",
                checkOut: "2026-08-02",
                travelerNames: ["Traveler"],
                confirmationNumber: "HOTEL-123",
              },
            },
          ],
        },
        {
          id: 20,
          type: "normal",
          mode: "dayPlan",
          heading: "Day in town",
          date: "2026-08-01",
          blocks: [
            place(101, "Alpha Museum"),
            {
              id: 102,
              type: "note",
              text: { ops: [{ insert: "Walk five minutes.\n" }] },
            },
            place(103, "Bravo Cafe"),
            place(104, "Charlie Park"),
          ],
        },
      ],
    },
  };
}

function makeFakeContext(
  trip: TripPlan,
  options: { applyLocally?: boolean } = {},
): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
  currentTrip: () => TripPlan;
  invalidations: () => number;
} {
  const entry: Pick<CacheEntry, "snapshot" | "version" | "geos"> = {
    snapshot: structuredClone(trip),
    version: 1,
    geos: [],
  };
  let invalidationCount = 0;
  const submittedOps: Json0Op[][] = [];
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
      applyLocalOp: (_tripKey: string, ops: Json0Op[]) => {
        if (options.applyLocally !== false) {
          entry.snapshot = applyOp(entry.snapshot, ops);
        }
      },
      invalidate: () => {
        invalidationCount += 1;
      },
    },
  } as unknown as AppContext;
  return {
    ctx,
    submittedOps,
    currentTrip: () => entry.snapshot,
    invalidations: () => invalidationCount,
  };
}

function dayIds(trip: TripPlan): number[] {
  return must(trip.itinerary.sections[1]).blocks.map((block) => block.id);
}

describe("moveBlockInputSchema", () => {
  const base = { trip_key: "trip", block: "Alpha Museum" };

  it("accepts each destination form", () => {
    expect(moveBlockInputSchema.safeParse({ ...base, position: 2 }).success).toBe(true);
    expect(moveBlockInputSchema.safeParse({ ...base, before: "Bravo Cafe" }).success).toBe(true);
    expect(moveBlockInputSchema.safeParse({ ...base, after: "Bravo Cafe" }).success).toBe(true);
  });

  it("requires exactly one valid destination", () => {
    expect(moveBlockInputSchema.safeParse(base).success).toBe(false);
    expect(
      moveBlockInputSchema.safeParse({
        ...base,
        position: 2,
        before: "Bravo Cafe",
      }).success,
    ).toBe(false);
    expect(moveBlockInputSchema.safeParse({ ...base, position: 0 }).success).toBe(false);
    expect(moveBlockInputSchema.safeParse({ ...base, position: 1.5 }).success).toBe(false);
  });
});

describe("moveBlock absolute positions", () => {
  it("counts notes in the complete displayed block order", async () => {
    const fake = makeFakeContext(fixture());
    const original = structuredClone(must(fake.currentTrip().itinerary.sections[1]).blocks[2]);

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Bravo Cafe",
      position: 1,
    });

    expect(result.isError).toBeUndefined();
    expect(fake.submittedOps).toEqual([
      [
        {
          p: ["itinerary", "sections", 1, "blocks", 2],
          lm: 0,
        },
      ],
    ]);
    expect(dayIds(fake.currentTrip())).toEqual([103, 101, 102, 104]);
    expect(must(fake.currentTrip().itinerary.sections[1]).blocks[0]).toEqual(original);
  });

  it("moves a block forward to the final position", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      position: 4,
    });

    expect(result.isError).toBeUndefined();
    expect(must(fake.submittedOps[0])[0]).toMatchObject({
      p: ["itinerary", "sections", 1, "blocks", 0],
      lm: 3,
    });
    expect(dayIds(fake.currentTrip())).toEqual([102, 103, 104, 101]);
  });

  it("returns a non-mutating success when already at the requested position", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Bravo Cafe",
      position: 3,
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("No changes made");
    expect(fake.submittedOps).toHaveLength(0);
    expect(dayIds(fake.currentTrip())).toEqual([101, 102, 103, 104]);
  });

  it("rejects a position beyond the section length", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      position: 5,
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("has 4 blocks");
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("moveBlock relative index calculations", () => {
  const cases = [
    {
      name: "moves before a target after the source",
      block: "Alpha Museum",
      destination: { before: "Charlie Park" },
      op: { source: 0, destination: 2 },
      ids: [102, 103, 101, 104],
    },
    {
      name: "moves after a target after the source",
      block: "Alpha Museum",
      destination: { after: "Charlie Park" },
      op: { source: 0, destination: 3 },
      ids: [102, 103, 104, 101],
    },
    {
      name: "moves before a target before the source",
      block: "Charlie Park",
      destination: { before: "Alpha Museum" },
      op: { source: 3, destination: 0 },
      ids: [104, 101, 102, 103],
    },
    {
      name: "moves after a target before the source",
      block: "Charlie Park",
      destination: { after: "Alpha Museum" },
      op: { source: 3, destination: 1 },
      ids: [101, 104, 102, 103],
    },
  ] as const;

  for (const testCase of cases) {
    it(testCase.name, async () => {
      const fake = makeFakeContext(fixture());

      const result = await moveBlock(fake.ctx, {
        trip_key: "trip",
        block: testCase.block,
        ...testCase.destination,
      });

      expect(result.isError).toBeUndefined();
      expect(must(fake.submittedOps[0])[0]).toMatchObject({
        p: ["itinerary", "sections", 1, "blocks", testCase.op.source],
        lm: testCase.op.destination,
      });
      expect(dayIds(fake.currentTrip())).toEqual(testCase.ids);
    });
  }

  it("skips an already-satisfied before move", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Bravo Cafe",
      before: "Charlie Park",
    });

    expect(result.isError).toBeUndefined();
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("skips an already-satisfied after move", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Charlie Park",
      after: "Bravo Cafe",
    });

    expect(result.isError).toBeUndefined();
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("moveBlock reference and safety errors", () => {
  it("rejects missing source references without submitting", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Missing Museum",
      position: 1,
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("No itinerary block matching");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("does not drop what follows a line break in a reference with an order", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "1st Alpha walk\nBravo Cafe",
      position: 1,
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("No itinerary block matching");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("returns candidates for an ambiguous source", async () => {
    const trip = fixture();
    must(trip.itinerary.sections[1]).blocks.push(place(105, "Alpha Museum"));
    const fake = makeFakeContext(trip);

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      position: 1,
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("is ambiguous");
    expect(must(result.content[0]).text).toContain("1st Alpha Museum");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("returns candidates for an ambiguous relative target", async () => {
    const trip = fixture();
    must(trip.itinerary.sections[1]).blocks.push(place(105, "Bravo Cafe"));
    const fake = makeFakeContext(trip);

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      before: "Bravo Cafe",
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("before target");
    expect(must(result.content[0]).text).toContain("is ambiguous");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("rejects a role-keyword target in another section", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      before: "the hotel",
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("different sections");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("rejects moving a block relative to itself", async () => {
    const fake = makeFakeContext(fixture());

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      before: "Alpha Museum",
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("before itself");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("invalidates the cache when post-apply verification fails", async () => {
    const fake = makeFakeContext(fixture(), { applyLocally: false });

    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      position: 4,
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("may have been applied");
    expect(fake.submittedOps).toHaveLength(1);
    expect(fake.invalidations()).toBe(1);
  });
});

const DAY1 = ["itinerary", "sections", S.day1, "blocks"];
const NOT_VERIFIED =
  'The move was accepted but could not be verified. It may have been applied; refresh "Lisbon Getaway" before retrying.\n\nUse wanderlog_get_trip to inspect the current itinerary order before making another move.';

describe("moveBlock replies", () => {
  const move = async (
    args: {
      block: string;
      position?: number;
      before?: string;
      after?: string;
      target_day?: string;
      target_section?: string;
    },
    trip = lisbonTrip(),
  ) => {
    const world = toolContext(trip);
    const result = await moveBlock(world.ctx, { trip_key: "trip", ...args });
    return { ...world, result: reply(result) };
  };

  it("says where the block went and sends one list move", async () => {
    const { result, submitted } = await move({ block: "Belem Tower", position: 3 });

    expect(result).toEqual(
      success(
        'Moved Belem Tower from position 1 to position 3 in day 2026-05-03 of "Lisbon Getaway".',
      ),
    );
    expect(submitted).toEqual([[{ p: [...DAY1, 0], lm: 2 }]]);
  });

  it("says nothing changed and sends nothing when already in place", async () => {
    const { result, submitted } = await move({ block: "Castle", position: 1 });

    expect(result).toEqual(
      success(
        'Castle is already at position 1 in "Places to visit" of "Lisbon Getaway". No changes made.',
      ),
    );
    expect(submitted).toEqual([]);
  });

  it.each([
    [
      "a missing block",
      { block: "Nowhere", position: 1 },
      'No itinerary block matching "Nowhere" was found in "Lisbon Getaway".\n\nUse wanderlog_get_trip to inspect the current itinerary, then retry with a more specific name or role. To mean a note or checklist, write "note: " or "checklist: " and a few words from it.',
    ],
    [
      "a missing target",
      { block: "Castle", after: "Nowhere" },
      'No itinerary block matching "Nowhere" was found in "Lisbon Getaway".\n\nUse wanderlog_get_trip to inspect the current itinerary, then retry with a more specific name or role. To mean a note or checklist, write "note: " or "checklist: " and a few words from it.',
    ],
    [
      "an ambiguous source",
      { block: "b", position: 1 },
      'The block reference "b" is ambiguous:\n  1. Bairro Hotel (check-in 2026-05-03, check-out 2026-05-05) — "Hotels and lodging"\n  2. Belem Tower — day 2026-05-03\n\nRetry with an ordinal prefix such as "1st b" or add a day filter.',
    ],
    [
      "an ambiguous after target",
      { block: "Castle", after: "b" },
      'The after target reference "b" is ambiguous:\n  1. Bairro Hotel (check-in 2026-05-03, check-out 2026-05-05) — "Hotels and lodging"\n  2. Belem Tower — day 2026-05-03\n\nRetry with an ordinal prefix such as "1st b" or add a day filter.',
    ],
    [
      "a target in another section",
      { block: "Castle", after: "Belem Tower" },
      "Cannot move Castle after Belem Tower because they are in different sections.\n\nTo move it there, also give target_day or target_section.",
    ],
    ["itself as target", { block: "Castle", after: "Castle" }, "Cannot move Castle after itself."],
    [
      "a position past the end",
      { block: "Castle", position: 3 },
      'Position 3 is outside "Places to visit", which has 2 blocks.\n\nUse a position from 1 to 2, or use before/after with another block in the section.',
    ],
    [
      "two destinations",
      { block: "Castle", position: 1, before: "Aquarium" },
      "Provide exactly one of position, before, or after.",
    ],
    [
      "two places on another day",
      { block: "Castle", position: 1, before: "Belem Tower", target_day: "day 1" },
      "Provide exactly one of position, before, or after.",
    ],
    [
      "two places and two destinations",
      { block: "Castle", position: 1, after: "Aquarium", target_day: "day 1", target_section: "x" },
      "Provide exactly one of position, before, or after. Provide at most one of target_day and target_section.",
    ],
  ])("refuses %s", async (_case, args, message) => {
    const { result, submitted } = await move(args);

    expect(result).toEqual(failure(message));
    expect(submitted).toEqual([]);
  });

  it("does not take a note filed among the hotels for the hotel", async () => {
    const trip = lisbonTrip();
    const hotels = must(trip.itinerary.sections.find((s) => s.type === "hotels"));
    hotels.blocks = [noteBlock(900, "n\n"), noteBlock(901, "x\n")];

    const { result, submitted } = await move({ block: "the hotel", position: 2 }, trip);

    expect(result).toMatchObject({ isError: true });
    expect(submitted).toEqual([]);
  });

  // The section a role reference picks, the block it finds there, and what the reply calls it
  it.each<[string, string, Partial<Block> & Record<string, unknown>, string]>([
    ["hotels", "the hotel", { type: "place", place: { name: "Inn", place_id: "p" } }, "Inn"],
    ["flights", "the flight", { type: "flight", flightInfo: { number: 12 } }, "flight 12 ? → ?"],
    [
      "flights",
      "the flight",
      { type: "flight", flightInfo: { airline: { iata: "UA" } } },
      "flight UA ? → ?",
    ],
    ["flights", "the flight", { type: "flight", flightInfo: {} }, "flight ? → ?"],
  ])("names a block in the %s section: %s %o", async (type, ref, block, name) => {
    const trip = lisbonTrip();
    const section = must(trip.itinerary.sections.find((candidate) => candidate.type === type));
    section.blocks = [{ id: 900, ...block } as Block, noteBlock(901, "x\n")];

    const { result } = await move({ block: ref, position: 2 }, trip);

    expect(result).toEqual(
      success(
        `Moved ${name} from position 1 to position 2 in "${section.heading}" of "Lisbon Getaway".`,
      ),
    );
  });

  it.each([
    [
      "a day section with no date",
      { mode: "dayPlan", date: null, heading: "Someday" },
      '"Someday"',
    ],
    ["a list that carries a date", { mode: "placeList", date: "2026-05-03" }, '"Places to visit"'],
  ])("names %s", async (_case, change, label) => {
    const trip = lisbonTrip();
    Object.assign(must(trip.itinerary.sections[S.places]), change);

    const { result } = await move({ block: "Castle", position: 2 }, trip);

    expect(result).toEqual(
      success(`Moved Castle from position 1 to position 2 in ${label} of "Lisbon Getaway".`),
    );
  });
});

describe("moveBlock in a list with no heading", () => {
  it("calls it untitled", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.places]).heading = "";
    const world = toolContext(trip);

    const result = await moveBlock(world.ctx, { trip_key: "T", block: "Castle", position: 2 });

    expect(reply(result)).toEqual(
      success('Moved Castle from position 1 to position 2 in "(untitled)" of "Lisbon Getaway".'),
    );
  });
});

describe("moveBlock verification", () => {
  it.each<[string, (trip: TripPlan) => void]>([
    ["the section is gone", (trip) => trip.itinerary.sections.splice(S.places, 1)],
    ["the section got shorter", (trip) => blocksOf(trip, S.places).pop()],
    [
      "it stands in a later list as well",
      (trip) => blocksOf(trip, S.sights).push(structuredClone(placeBlock(131, "Castle"))),
    ],
    [
      "the block at the destination lost content",
      (trip) => {
        blocksOf(trip, S.places)[1] = { ...placeBlock(131, "Castle"), text: { ops: [] } } as Block;
      },
    ],
  ])("reports an unverified move and drops the cache when %s", async (_case, damage) => {
    const world = toolContext(lisbonTrip(), {
      apply: (snapshot, ops) => {
        const after = applyOp(snapshot, ops);
        damage(after);
        return after;
      },
    });

    const result = await moveBlock(world.ctx, { trip_key: "trip", block: "Castle", position: 2 });

    expect(reply(result)).toEqual(failure(NOT_VERIFIED));
    expect(world.invalidated).toEqual(["trip"]);
  });
});
