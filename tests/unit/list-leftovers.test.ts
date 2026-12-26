/**
 * Where "Places to visit" was renamed on wanderlog.com, a new trip still has an empty unnamed
 * list that get_trip hides. Nothing is put there unasked: the user would look for it in vain.
 */
import { describe, expect, it } from "vitest";
import { findTargetSection } from "../../src/tools/shared.ts";
import type { TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { toolWorld } from "../support/tool-world.ts";
import { KEY, lisbonTrip, S } from "../support/trips.ts";

const note = (id: number) => ({
  id,
  type: "note",
  text: { ops: [{ insert: "x\n" }] },
});

/** The default list renamed, and these lists after it: a heading, and whether it holds a note. */
function renamed(...lists: [heading: string, filled?: boolean][]): TripPlan {
  const trip = lisbonTrip();
  const { sections } = trip.itinerary;
  must(sections[S.places]).heading = "Restaurants";
  const like = must(sections[S.food]);
  sections.splice(
    S.food,
    2,
    ...lists.map(([heading, filled], i) => ({
      ...structuredClone(like),
      id: 700 + i,
      heading,
      blocks: filled ? [note(750 + i)] : [],
    })),
  );
  return trip;
}

async function call(trip: TripPlan, tool: string, args: Record<string, unknown>) {
  const w = await toolWorld(trip);
  const result = await w.call(`wanderlog_${tool}`, { trip_key: KEY, ...args });
  return { ...result, ops: w.fake.ops, trip: w.fake.trip(KEY) };
}

const DEFAULTING: [tool: string, args: Record<string, unknown>][] = [
  ["add_place", { place: "Time Out Market" }],
  ["add_note", { text: "Hi" }],
  ["add_checklist", { items: ["Hi"] }],
  ["add_place", { place: "Time Out Market", section: "Places" }],
  ["add_note", { text: "Hi", section: "Places to visit" }],
  ["move_block", { block: "Belem Tower", target_section: "places" }],
  ["add_section", { heading: "Later", after_section: "Places" }],
];

describe.each(DEFAULTING)("%s with %j", (tool, args) => {
  it("refuses and lists the lists, rather than add to a hidden one", async () => {
    const result = await call(renamed([""], ["Bars"]), tool, args);

    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain(
      'Trip has no list called "Places to visit", and which list stands for it can\'t be told. Nothing was changed.\n\nIts lists: "Restaurants", "Bars". Ask the user which one they mean, then name it, or a day where the tool takes one.',
    );
    expect(result.ops).toEqual([]);
  });
});

it.each<[string, TripPlan, string]>([
  [
    "one unnamed list that holds something",
    renamed([""], ["", true]),
    '"Restaurants", "(untitled)"',
  ],
  [
    "two unnamed lists that hold something",
    renamed(["", true], ["", true]),
    '"Restaurants", "(untitled)"',
  ],
  ["a filled and an empty named list", renamed([""], ["Bars", true]), '"Restaurants", "Bars"'],
])("lists what there is with %s", async (_what, trip, lists) => {
  const result = await call(trip, "add_note", { text: "Hi" });

  expect(result.text).toContain(`Its lists: ${lists}. Ask`);
});

it("refuses with the code a missing default list has", () => {
  expect(() => findTargetSection(renamed([""], ["Bars"]))).toThrow(
    expect.objectContaining({ code: "no_places_section" }),
  );
});

it("says to name a list where none has a name to give", async () => {
  const trip = renamed([""], [""]);
  trip.itinerary.sections.splice(S.places, 1);

  const result = await call(trip, "add_note", { text: "Hi" });

  expect(result.text).toContain(
    "None of its lists has a name. Add to a day, or ask the user to name a list on wanderlog.com.",
  );
});

it("adds to a list really headed Places once the default list is renamed", async () => {
  const result = await call(renamed([""], ["Places"]), "add_note", {
    text: "Hi",
    section: "places",
  });

  expect(result.text).toBe('Added note "Hi" to section "Places" in "Lisbon Getaway".');
});

it("adds to the trip's one list where that is unnamed", async () => {
  const trip = renamed([""]);
  trip.itinerary.sections.splice(S.places, 1);

  const result = await call(trip, "add_note", { text: "Hi" });

  expect(result.isError, result.text).toBe(false);
  expect(result.trip.itinerary.sections.find((list) => list.id === 700)?.blocks).toHaveLength(1);
});

// The one unnamed list that holds something may be a list of the user's own
it.each<[tool: string, args: Record<string, unknown>]>([
  ["delete_section", { section: "Places", force: true }],
  ["update_section", { section: "Places to visit", heading: "Later" }],
  ["reorder_sections", { section: "places", position: 1 }],
])("%s does not take an unnamed list for the default", async (tool, args) => {
  const result = await call(renamed([""], ["", true]), tool, args);

  expect(result.isError, result.text).toBe(true);
  expect(result.text).toContain('Its lists: "Restaurants", "(untitled)".');
  expect(result.ops).toEqual([]);
});

it("knows the default list however its heading is cased or spaced at the ends", async () => {
  const trip = renamed([""], ["Bars"]);
  must(trip.itinerary.sections[S.places]).heading = " Places To Visit ";

  const result = await call(trip, "add_note", { text: "Hi" });

  expect(result.isError, result.text).toBe(false);
  expect(result.trip.itinerary.sections[S.places]?.blocks.at(-1)).toMatchObject({ type: "note" });
});

it("says why the hidden unnamed list cannot be renamed", async () => {
  const result = await call(renamed([""], ["Bars"]), "update_section", {
    section: "(untitled)",
    heading: "Later",
  });

  expect(result.text).toContain("it is the trip's default place list");
  expect(result.ops).toEqual([]);
});

it("does not call a move failed for having put a list before the hidden one", async () => {
  const result = await call(renamed([""], ["", true]), "reorder_sections", {
    section: "(untitled)",
    position: 1,
  });

  expect(result.isError, result.text).toBe(false);
  expect(result.ops).toHaveLength(1);
});
