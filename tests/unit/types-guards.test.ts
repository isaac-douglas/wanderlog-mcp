import { describe, expect, it } from "vitest";
import {
  isChecklistBlock,
  isFlightBlock,
  isPlaceBlock,
  isRentalCarBlock,
  isTransitBlock,
  type Block,
} from "../../src/types.ts";

const guards = { isPlaceBlock, isChecklistBlock, isFlightBlock, isTransitBlock, isRentalCarBlock };

describe("block type guards", () => {
  it.each<[object, string[]]>([
    [{ type: "place", place: { name: "X", place_id: "p" } }, ["isPlaceBlock"]],
    [{ type: "place" }, []],
    [{ type: "place", place: null }, []],
    [{ type: "note", place: { name: "X" }, items: [] }, []],
    [{ type: "checklist", items: [] }, ["isChecklistBlock"]],
    [{ type: "checklist" }, []],
    [{ type: "flight" }, ["isFlightBlock"]],
    [{ type: "ferry" }, ["isTransitBlock"]],
    [{ type: "bus" }, ["isTransitBlock"]],
    [{ type: "train" }, ["isTransitBlock"]],
    [{ type: "rentalCar" }, ["isRentalCarBlock"]],
    [{ type: "somethingNew" }, []],
  ])("%j satisfies %j", (block, expected) => {
    const matched = Object.entries(guards)
      .filter(([, guard]) => guard({ id: 1, ...block } as Block))
      .map(([name]) => name);
    expect(matched).toEqual(expected);
  });
});
