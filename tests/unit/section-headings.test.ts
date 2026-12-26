import { describe, expect, it } from "vitest";
import {
  findPlacesToVisitSection,
  requireSectionByRef,
  resolveSectionRef,
} from "../../src/tools/shared.ts";
import type { Section, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { CATALOG, KEY, LISBON, lisbonTrip, S } from "../support/trips.ts";
import { startWorld } from "../support/harness.ts";

const headings = (...changes: [number, string][]): TripPlan => {
  const trip = lisbonTrip();
  for (const [index, heading] of changes) must(trip.itinerary.sections[index]).heading = heading;
  return trip;
};
const found = (trip: TripPlan, ref: string) => {
  const result = resolveSectionRef(trip, ref);
  return result.kind === "unique" ? result.match.index : result.kind;
};

describe("dashes in a section heading", () => {
  it.each(["\u2010", "\u2013", "\u2014", "\u2015", "\u2212"])("a hyphen finds %j", (dash) => {
    const trip = headings([S.food, `Day trips ${dash} north`]);
    expect(found(trip, "day trips - North")).toBe(S.food);
    expect(found(trip, `Day trips ${dash} north`)).toBe(S.food);
  });

  it("finds a hyphen from a dash too", () => {
    expect(found(headings([S.food, "A-B"]), "A\u2013B")).toBe(S.food);
  });

  it("prefers the heading spelled as given", () => {
    const trip = headings([S.food, "A\u2013B"], [S.sights, "A-B"]);
    expect(found(trip, "a-b")).toBe(S.sights);
    expect(found(trip, "a\u2013b")).toBe(S.food);
    expect(found(trip, "a\u2014b")).toBe("ambiguous");
  });
});

describe("requireSectionByRef", () => {
  it("takes the list over a day that shares its heading", () => {
    const trip = headings([S.day1, "Food"]);
    expect(requireSectionByRef(trip, "food").index).toBe(S.food);
  });

  it("does not choose between two days", () => {
    const trip = headings([S.day1, "Rest"], [S.day2, "Rest"]);
    expect(() => requireSectionByRef(trip, "rest")).toThrow("is ambiguous: 2 sections");
  });
});

describe("the default list", () => {
  const untitled = (): Section => ({
    ...must(lisbonTrip().itinerary.sections[S.places]),
    id: 999,
    heading: "",
    blocks: [],
  });

  it("is the one headed Places to visit, though an untitled list comes first", () => {
    const trip = lisbonTrip();
    trip.itinerary.sections.splice(S.places, 0, untitled());
    expect(must(findPlacesToVisitSection(trip)).section.heading).toBe("Places to visit");
  });

  it.each<[string, Record<string, unknown>]>([
    ["add_note", { text: "Hi" }],
    ["add_checklist", { items: ["Hi"] }],
    ["add_note", { text: "Hi", section: "Places to visit" }],
    ["add_place", { place: "Time Out Market" }],
    ["add_place", { place: "Time Out Market", section: "places" }],
  ])("%s says when what it added to is untitled: %j", async (tool, args) => {
    // Without a heading it is the default only as the trip's one list
    const trip = headings([S.places, ""]);
    trip.itinerary.sections.splice(S.food, 2);
    const w = await startWorld({ trip, geos: [LISBON] });
    w.fake.places = CATALOG;

    const result = await w.call(`wanderlog_${tool}`, { trip_key: KEY, ...args });

    expect(result).toMatchObject({ isError: false });
    expect(result.text).toContain(" to the (untitled) list in ");
  });
});

describe("reorder_sections and the Notes block", () => {
  it("counts only lists, so position 2 of two lists is the last", async () => {
    const w = await startWorld(lisbonTrip());

    const result = await w.call("wanderlog_reorder_sections", {
      trip_key: KEY,
      section: "Sights",
      position: 3,
    });

    expect(result).toEqual({
      isError: true,
      text: "Custom-list position must be an integer from 1 to 2; received 3.",
    });
  });
});
