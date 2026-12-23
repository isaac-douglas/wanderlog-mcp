import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { movePlace } from "../../src/tools/move-place.ts";
import { isPlaceBlock, type TripPlan } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { must } from "../support/must.ts";

function makeTrip(): TripPlan {
  const trip = structuredClone(checklistTrip);
  must(trip.itinerary.sections[0]).heading = "Food";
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
