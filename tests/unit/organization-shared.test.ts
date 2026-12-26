import { describe, expect, it } from "vitest";
import {
  placeInsertionIndex,
  resolveOrganizationTarget,
  resolvePlaceWithinSection,
  validatePosition,
} from "../../src/tools/organization-shared.ts";
import type { Block, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { blocksOf, lisbonTrip, noteBlock, placeBlock, S } from "../support/trips.ts";

const userMessage = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    return (err as { toUserMessage(): string }).toUserMessage();
  }
  throw new Error("nothing was thrown");
};

const section = (trip: TripPlan, index: number) => ({
  index,
  section: must(trip.itinerary.sections[index]),
});

describe("resolveOrganizationTarget", () => {
  it.each([
    [{ day: "day 2" }, S.day2, "day 2026-05-04"],
    [{ section: "food" }, S.food, 'section "Food"'],
  ])("finds %o", (args, index, label) => {
    const trip = lisbonTrip();

    expect(resolveOrganizationTarget(trip, args)).toEqual({ ...section(trip, index), label });
  });

  it("labels a list with no heading", () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.places]).heading = "";
    // Without a heading it is the default only as the trip's one list
    trip.itinerary.sections.splice(S.food, 2);

    expect(resolveOrganizationTarget(trip, { section: "places" }).label).toBe(
      'section "(untitled)"',
    );
  });

  const twoFoods = () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.sights]).heading = "Food";
    return trip;
  };
  const datedHeading = () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day1]).heading = "Belem";
    return trip;
  };

  it.each<[string, { section?: string; day?: string }, TripPlan, string]>([
    ["neither", {}, lisbonTrip(), "Provide exactly one section/day target."],
    [
      "both",
      { section: "Food", day: "day 1" },
      lisbonTrip(),
      "Provide exactly one section/day target.",
    ],
    [
      "an unknown section",
      { section: "Bars" },
      lisbonTrip(),
      'Section "Bars" not found in trip "Lisbon Getaway". Use wanderlog_get_trip to see available sections.',
    ],
    [
      "an ambiguous section",
      { section: "Food" },
      twoFoods(),
      'Section reference "Food" is ambiguous: 2 sections have that heading. Rename the duplicate lists before retrying.',
    ],
    [
      "a day named as a section",
      { section: "Belem" },
      datedHeading(),
      'Section "Belem" is a dated section. Use the day parameter instead.',
    ],
    [
      "a system section",
      { section: "Flights" },
      lisbonTrip(),
      'Section "Flights" is a system section and cannot be used as a custom place-list target.',
    ],
  ])("refuses %s", (_case, args, trip, message) => {
    expect(userMessage(() => resolveOrganizationTarget(trip, args))).toBe(message);
  });
});

describe("resolvePlaceWithinSection", () => {
  it("looks only in that section and reports its place in the whole trip", () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.food).push(noteBlock(900, "n\n"), placeBlock(901, "Castle"));

    expect(resolvePlaceWithinSection(trip, section(trip, S.food), "Castle")).toEqual({
      section: trip.itinerary.sections[S.food],
      sectionIndex: S.food,
      blockIndex: 1,
      block: blocksOf(trip, S.food)[1],
    });
  });

  const hotels = (blocks: Block[]) => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.hotels]).blocks = blocks;
    return trip;
  };

  it("refuses a name not in the section", () => {
    const trip = lisbonTrip();

    expect(
      userMessage(() => resolvePlaceWithinSection(trip, section(trip, S.places), "Belem")),
    ).toBe(
      "Place 'Belem' not found\n\nTry a more specific name or use wanderlog_search_places to find the exact place.\n\nNext steps:\n• Call wanderlog_search_places with a broader query to see candidates.\n• Retry this tool with a more specific place name (include the city or neighborhood).",
    );
  });

  it("lists the candidates for a repeated name", () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.places).push(placeBlock(901, "Castle"));

    expect(
      userMessage(() => resolvePlaceWithinSection(trip, section(trip, S.places), "Castle")),
    ).toBe(
      'Place reference "Castle" is ambiguous within section "Places to visit": 1. Castle; 2. Castle. Retry with an ordinal such as "1st Castle".',
    );
  });

  it("refuses a block that is not a place", () => {
    const trip = hotels([noteBlock(900, "n\n")]);
    section(trip, S.flights).section.blocks = [{ id: 901, type: "flight" }];

    expect(
      userMessage(() => resolvePlaceWithinSection(trip, section(trip, S.flights), "the flight")),
    ).toBe('"the flight" identifies a flight block, not a place.');
  });
});

describe("placeInsertionIndex", () => {
  const blocks = [noteBlock(1, "a"), placeBlock(2, "A"), noteBlock(3, "b"), placeBlock(4, "B")];

  it.each([
    [1, 1],
    [2, 3],
    [3, 4],
  ])("puts place position %i at block %i", (position, index) => {
    expect(placeInsertionIndex(blocks, position)).toBe(index);
  });
});

describe("validatePosition", () => {
  it.each([1, 3])("accepts %i of 3", (position) => {
    expect(() => {
      validatePosition(position, 3, "Spot");
    }).not.toThrow();
  });

  it.each([0, 4, 1.5])("refuses %d of 3", (position) => {
    expect(
      userMessage(() => {
        validatePosition(position, 3, "Spot");
      }),
    ).toBe(`Spot must be an integer from 1 to 3; received ${String(position)}.`);
  });
});
