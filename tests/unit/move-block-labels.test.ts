import { describe, expect, it } from "vitest";
import type { CacheEntry } from "../../src/cache/trip-cache.js";
import type { AppContext } from "../../src/context.js";
import { applyOp, type Json0Op } from "../../src/ot/apply.js";
import { blockName, moveBlock } from "../../src/tools/move-block.js";
import type { Block, TripPlan } from "../../src/types.js";

async function moveToTop(sectionType: string, block: Block, ref: string): Promise<string> {
  const trip: TripPlan = {
    id: 1,
    key: "labels",
    title: "Labels",
    userId: 1,
    privacy: "private",
    startDate: "2026-08-01",
    endDate: "2026-08-01",
    days: 1,
    placeCount: 1,
    schemaVersion: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    itinerary: {
      sections: [
        {
          id: 10,
          type: sectionType,
          mode: "placeList",
          heading: "",
          date: null,
          // Role references take the section's first block
          blocks: [block, { id: 1, type: "place", place: { name: "Alpha", place_id: "a" } }],
        },
      ],
    },
  };
  const entry = { snapshot: trip, version: 1, geos: [] };
  const ctx = {
    pool: {
      get: () => ({ isSubscribed: true, version: 2, submit: () => Promise.resolve() }),
    },
    tripCache: {
      getEntry: () => Promise.resolve(entry as unknown as CacheEntry),
      applyLocalOp: (_key: string, ops: Json0Op[]) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;

  const result = await moveBlock(ctx, { trip_key: "labels", block: ref, position: 2 });
  return result.content.map((part) => part.text).join("");
}

describe("move_block names what it moved", () => {
  it.each([
    [
      "flights",
      { id: 2, type: "flight", flightInfo: { airline: { iata: "UA" }, number: 12 } },
      "the flight",
      "flight UA 12 ? → ?",
    ],
    ["flights", { id: 2, type: "flight" }, "the flight", "flight ? → ?"],
    ["transit", { id: 2, type: "train", carrier: "Eurostar" }, "the train", "Eurostar train ? → ?"],
    ["transit", { id: 2, type: "ferry" }, "the ferry", "ferry ? → ?"],
    ["rentalCars", { id: 2, type: "rentalCar" }, "the rental car", "rental car ? → ?"],
  ])("in the %s section, %o", async (sectionType, block, ref, name) => {
    const text = await moveToTop(sectionType, block, ref);

    expect(text).toContain(`Moved ${name} from position 1 to position 2 in "${sectionType}"`);
  });
});

// The shorter name, which annotate_place replies and move refusals use
describe("blockName", () => {
  it.each<[object, string]>([
    [{ type: "flight", flightInfo: { airline: { iata: "UA" }, number: 12 } }, "UA12 flight"],
    [{ type: "flight", flightInfo: { number: 12 } }, "12 flight"],
    [{ type: "flight", flightInfo: { airline: { iata: "UA" } } }, "UA flight"],
    [{ type: "flight" }, "flight"],
    [{ type: "train", carrier: "Eurostar" }, "Eurostar train"],
    [{ type: "ferry" }, "ferry"],
    [{ type: "rentalCar" }, "rental car"],
  ])("calls %o %s", (block, name) => {
    expect(blockName(block as Block)).toBe(name);
  });
});
