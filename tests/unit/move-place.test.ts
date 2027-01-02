import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { movePlace } from "../../src/tools/move-place.ts";
import { isPlaceBlock, type TripPlan } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { must } from "../support/must.ts";
import { failure, reply, success, toolContext } from "../support/tool-context.ts";
import { blocksOf, lisbonTrip, S } from "../support/trips.ts";

function makeTrip(): TripPlan {
  const trip = structuredClone(checklistTrip);
  Object.assign(must(trip.itinerary.sections[0]), { heading: "Food", type: "normal" });
  const source = must(trip.itinerary.sections[1]?.blocks[0]);
  if (isPlaceBlock(source)) {
    source.text = { ops: [{ insert: "Keep this note\n" }] };
    source.startTime = "09:00";
    source.endTime = "10:30";
    source.imageKeys = ["photo-key"];
    source.hotel = {
      checkIn: "2026-06-01",
      checkOut: "2026-06-02",
      travelerNames: ["Ada"],
      confirmationNumber: "ABC123",
    };
  }
  must(trip.itinerary.sections[0]).blocks.push({
    id: 50002,
    type: "place",
    place: { name: "Bakery Beta", place_id: "beta" },
  });
  return trip;
}

function makeFakeContext(
  trip = makeTrip(),
  submitError?: Error,
  afterApply?: (snapshot: TripPlan) => void,
): {
  ctx: AppContext;
  snapshot: () => TripPlan;
  submittedOps: Json0Op[][];
  invalidations: () => number;
} {
  const submittedOps: Json0Op[][] = [];
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };
  let invalidations = 0;
  const client = {
    isSubscribed: true,
    version: 1,
    submit(ops: Json0Op[]) {
      submittedOps.push(ops);
      if (submitError) return Promise.reject(submitError);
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
        afterApply?.(entry.snapshot);
        entry.version = version;
      },
      invalidate: () => {
        invalidations += 1;
      },
    },
  } as unknown as AppContext;
  return {
    ctx,
    snapshot: () => entry.snapshot,
    submittedOps,
    invalidations: () => invalidations,
  };
}

describe("movePlace", () => {
  it("moves the complete original block to a custom list at a requested position", async () => {
    const fake = makeFakeContext();
    const original = structuredClone(must(fake.snapshot().itinerary.sections[1]?.blocks[0]));
    const result = await movePlace(fake.ctx, {
      trip_key: "T",
      place_ref: "La Sagrada Familia",
      target_section: "Food",
      position: 1,
    });
    expect(result.isError).toBeUndefined();
    expect(must(fake.snapshot().itinerary.sections[1]).blocks).toHaveLength(0);
    const foodPlaces = must(fake.snapshot().itinerary.sections[0]).blocks.filter(isPlaceBlock);
    expect(foodPlaces.map((block) => block.place.name)).toEqual([
      "La Sagrada Familia",
      "Bakery Beta",
    ]);
    expect(foodPlaces[0]).toEqual(original);
  });

  it("moves a place to a valid day and rejects unknown destinations", async () => {
    const valid = makeFakeContext();
    const moved = await movePlace(valid.ctx, {
      trip_key: "T",
      place_ref: "La Sagrada Familia",
      target_day: "day 2",
    });
    expect(moved.isError).toBeUndefined();
    expect(must(valid.snapshot().itinerary.sections[3]?.blocks[0]).id).toBe(50001);

    for (const target of [{ target_day: "day 9" }, { target_section: "Does not exist" }]) {
      const invalid = makeFakeContext();
      const result = await movePlace(invalid.ctx, {
        trip_key: "T",
        place_ref: "La Sagrada Familia",
        ...target,
      });
      expect(result.isError).toBe(true);
      expect(invalid.submittedOps).toHaveLength(0);
    }
  });

  it("fails safely for ambiguous places and duplicate destination headings", async () => {
    const duplicatePlaceTrip = makeTrip();
    const duplicatePlace = structuredClone(
      must(duplicatePlaceTrip.itinerary.sections[1]?.blocks[0]),
    );
    duplicatePlace.id = 50003;
    must(duplicatePlaceTrip.itinerary.sections[2]).blocks.push(duplicatePlace);
    const ambiguousPlace = makeFakeContext(duplicatePlaceTrip);
    const placeResult = await movePlace(ambiguousPlace.ctx, {
      trip_key: "T",
      place_ref: "La Sagrada Familia",
      target_section: "Food",
    });
    expect(placeResult.isError).toBe(true);
    expect(must(placeResult.content[0]).text).toContain("ambiguous");
    expect(ambiguousPlace.submittedOps).toHaveLength(0);

    const duplicateSectionTrip = makeTrip();
    duplicateSectionTrip.itinerary.sections.unshift({
      id: 99,
      type: "normal",
      mode: "placeList",
      heading: "Food",
      date: null,
      blocks: [],
    });
    const ambiguousSection = makeFakeContext(duplicateSectionTrip);
    const sectionResult = await movePlace(ambiguousSection.ctx, {
      trip_key: "T",
      place_ref: "La Sagrada Familia",
      target_section: "Food",
    });
    expect(sectionResult.isError).toBe(true);
    expect(must(sectionResult.content[0]).text).toContain("ambiguous");
    expect(ambiguousSection.submittedOps).toHaveLength(0);
  });

  it("invalidates the cache and leaves the local snapshot unchanged on API failure", async () => {
    const fake = makeFakeContext(makeTrip(), new Error("API unavailable"));
    const before = structuredClone(fake.snapshot());
    const result = await movePlace(fake.ctx, {
      trip_key: "T",
      place_ref: "La Sagrada Familia",
      target_section: "Food",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("API unavailable");
    expect(fake.snapshot()).toEqual(before);
    expect(fake.invalidations()).toBe(1);
  });

  // The destination is section 0, where the moved block lands after "Bakery Beta".
  it.each<[string, (snapshot: TripPlan) => void]>([
    [
      "is gone",
      (snapshot) => {
        must(snapshot.itinerary.sections[0]).blocks.pop();
      },
    ],
    [
      "is in the wrong section",
      (snapshot) => {
        const moved = must(must(snapshot.itinerary.sections[0]).blocks.pop());
        must(snapshot.itinerary.sections[2]).blocks.push(moved);
      },
    ],
    [
      "is stored twice",
      (snapshot) => {
        const { blocks } = must(snapshot.itinerary.sections[0]);
        blocks.push(structuredClone(must(blocks.at(-1))));
      },
    ],
    [
      "has changed metadata",
      (snapshot) => {
        const { blocks } = must(snapshot.itinerary.sections[0]);
        const moved = must(blocks.pop());
        // A copy: the applied op inserted the very object the tool compares against
        blocks.push({ ...moved, startTime: "11:00" } as typeof moved);
      },
    ],
  ])("reports a failed move when the moved block %s after submit", async (_name, tamper) => {
    const fake = makeFakeContext(makeTrip(), undefined, tamper);
    const result = await movePlace(fake.ctx, {
      trip_key: "T",
      place_ref: "La Sagrada Familia",
      target_section: "Food",
    });
    expect(result).toEqual({
      content: [
        { type: "text", text: "Moved place could not be verified with all metadata intact" },
      ],
      isError: true,
    });
    expect(fake.submittedOps).toHaveLength(1);
  });
});

describe("move_place replies and ops", () => {
  const move = async (
    args: { place_ref: string; target_section?: string; target_day?: string; position?: number },
    trip = lisbonTrip(),
  ) => {
    const world = toolContext(trip);
    const result = await movePlace(world.ctx, { trip_key: "T", ...args });
    return { ...world, result: reply(result) };
  };
  const at = (section: number, block: number) => [
    "itinerary",
    "sections",
    section,
    "blocks",
    block,
  ];
  const PLACES = 'section "Places to visit"';

  it("takes the block out of one list and puts the same block into a day", async () => {
    const castle = must(blocksOf(lisbonTrip(), S.places)[0]);

    const { result, submitted } = await move({ place_ref: "Castle", target_day: "day 1" });

    expect(result).toEqual(
      success(
        `Moved Castle from ${PLACES} to day 2026-05-03 at place position 3 in "Lisbon Getaway".`,
      ),
    );
    expect(submitted).toEqual([
      [
        { p: at(S.places, 0), ld: castle },
        { p: at(S.day1, 4), li: castle },
      ],
    ]);
  });

  it.each([
    ["Castle", undefined, 2, 0, 1],
    ["Aquarium", 1, 1, 1, 0],
  ])(
    "reorders %s within its own list with one list move",
    async (place_ref, position, placed, from, to) => {
      const { result, submitted } = await move({
        place_ref,
        target_section: "places",
        ...(position === undefined ? {} : { position }),
      });

      expect(result).toEqual(
        success(
          `Moved ${place_ref} from ${PLACES} to ${PLACES} at place position ${String(placed)} in "Lisbon Getaway".`,
        ),
      );
      expect(submitted).toEqual([[{ p: at(S.places, from), lm: to }]]);
    },
  );

  it("counts only places when a day holds other blocks too", async () => {
    const forward = await move({ place_ref: "Belem", target_day: "day 1", position: 2 });

    expect(forward.submitted).toEqual([[{ p: at(S.day1, 0), lm: 3 }]]);

    const staying = await move({ place_ref: "Jeronimos", target_day: "day 1", position: 2 });

    expect(staying.result.text).toContain("Already positioned Jeronimos Monastery");
    expect(staying.submitted).toEqual([]);
  });

  it("sends nothing for a place already there", async () => {
    const { result, submitted } = await move({
      place_ref: "Aquarium",
      target_section: "places",
    });

    expect(result).toEqual(
      success(
        `Already positioned Aquarium from ${PLACES} to ${PLACES} at place position 2 in "Lisbon Getaway".`,
      ),
    );
    expect(submitted).toEqual([]);
  });

  it.each<[string, Parameters<typeof move>[0], TripPlan, string]>([
    [
      "an unknown place",
      { place_ref: "Nowhere", target_day: "day 1" },
      lisbonTrip(),
      "Place 'Nowhere' not found\n\nIt may be in the trip under another spelling: read the names with wanderlog_get_trip and call again with one of them.\n\nNext steps:\n• Call wanderlog_get_trip to see the trip's places.",
    ],
    [
      "an ambiguous place",
      { place_ref: "b", target_day: "day 1" },
      lisbonTrip(),
      `Place reference "b" is ambiguous: 1. Bairro Hotel (check-in 2026-05-03, check-out 2026-05-05) in section "Hotels and lodging"; 2. Belem Tower in day 2026-05-03. Retry with an ordinal and/or day filter.`,
    ],
    [
      "a block that is not a place",
      { place_ref: "the flight", target_day: "day 1" },
      lisbonTrip(),
      '"the flight" identifies a flight block, not a place.',
    ],
    [
      "a position past a full list",
      { place_ref: "Castle", target_section: "places", position: 3 },
      lisbonTrip(),
      "Destination position must be an integer from 1 to 2; received 3.",
    ],
    [
      "a position past the end of another list",
      { place_ref: "Castle", target_section: "Food", position: 2 },
      lisbonTrip(),
      "Destination position must be an integer from 1 to 1; received 2.",
    ],
    [
      "a position that only notes and checklists would make room for",
      { place_ref: "Castle", target_day: "day 1", position: 4 },
      lisbonTrip(),
      "Destination position must be an integer from 1 to 3; received 4.",
    ],
  ])("refuses %s", async (_case, args, trip, message) => {
    const { result, submitted } = await move(args, trip);

    expect(result).toEqual(failure(message));
    expect(submitted).toEqual([]);
  });
});
