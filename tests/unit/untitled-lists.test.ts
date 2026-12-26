/**
 * A list without a heading is shown as "(untitled)" and asked for by that name. A blank name
 * asks for nothing, so that it can never delete or fill a list the user did not name.
 */
import { describe, expect, it } from "vitest";
import { resolveSectionRef } from "../../src/tools/shared.js";
import type { Section, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { toolWorld } from "../support/tool-world.ts";
import { KEY, lisbonTrip, S } from "../support/trips.ts";

const WRITE = 'Write "(untitled)" for a list without a title.';

/** Every tool that takes a list's name, with the argument that takes it. */
const TAKERS: [tool: string, argument: string, more: Record<string, unknown>][] = [
  ["delete_section", "section", { force: true }],
  ["update_section", "section", { heading: "Meals" }],
  ["reorder_sections", "section", { position: 2 }],
  ["reorder_places", "section", { place_ref: "Kiosk", position: 2 }],
  ["move_place", "target_section", { place_ref: "Castle" }],
  ["move_block", "target_section", { block: "Castle", position: 1 }],
  ["add_note", "section", { text: "x" }],
  ["add_checklist", "section", { items: ["x"] }],
  ["add_place", "section", { place: "Time Out Market" }],
  ["add_section", "after_section", { heading: "Later" }],
  ["set_checklist_item", "section", { item: "Tickets" }],
];

/** The Food list has no heading, and holds what the tools need to find there. */
function untitledFood(): TripPlan {
  const trip = lisbonTrip();
  const food = must(trip.itinerary.sections[S.food]);
  food.heading = "";
  const [castle] = must(trip.itinerary.sections[S.places]).blocks;
  food.blocks = ["Kiosk", "Bakery"].map((name, i) => ({
    ...castle,
    id: 900 + i,
    place: { name, place_id: name },
  })) as unknown as Section["blocks"];
  food.blocks.push({
    id: 950,
    type: "checklist",
    title: "",
    items: [{ id: 951, checked: false, text: { ops: [{ insert: "Tickets\n" }] } }],
  } as unknown as Section["blocks"][number]);
  return trip;
}

async function call(trip: TripPlan, tool: string, args: Record<string, unknown>) {
  const w = await toolWorld(trip);
  const result = await w.call(`wanderlog_${tool}`, { trip_key: KEY, ...args });
  return { ...result, ops: w.fake.ops };
}

describe.each(TAKERS)("%s", (tool, argument, more) => {
  it.each(["", " ", " \n "])("refuses a list named %j, saying what to write", async (name) => {
    const result = await call(untitledFood(), tool, { ...more, [argument]: name });

    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain(WRITE);
    expect(result.ops).toEqual([]);
  });

  it('finds the list without a heading by "(untitled)"', async () => {
    const result = await call(untitledFood(), tool, { ...more, [argument]: "(Untitled)" });

    expect(result.isError, result.text).toBe(false);
    expect(result.ops).not.toEqual([]);
  });

  it.each<[string, (trip: TripPlan) => void, string]>([
    [
      "two lists without a heading",
      (t) => {
        const sights = must(t.itinerary.sections[S.sights]);
        sights.heading = " ";
        sights.blocks = [{ id: 955, type: "note", text: { ops: [{ insert: "x\n" }] } }] as never;
      },
      "2 lists have no name.",
    ],
    [
      'a list headed "(untitled)" beside one without',
      (t) => (must(t.itinerary.sections[S.sights]).heading = "(Untitled)"),
      '2 lists are shown as "(untitled)".',
    ],
  ])("changes nothing with %s", async (_what, change, what) => {
    const trip = untitledFood();
    change(trip);

    const result = await call(trip, tool, { ...more, [argument]: "(untitled)" });

    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain(
      `${what} Ask the user to name the one they mean on wanderlog.com, then use that name.\n\nNothing was changed.`,
    );
    expect(result.ops).toEqual([]);
  });
});

it('"(untitled)" is never a day, a booking section or the Notes block', () => {
  const trip = lisbonTrip();
  for (const section of trip.itinerary.sections) section.heading = "";
  must(trip.itinerary.sections[S.places]).heading = "Places to visit";
  must(trip.itinerary.sections[S.sights]).heading = "Sights";

  expect(resolveSectionRef(trip, "(untitled)")).toMatchObject({
    kind: "unique",
    match: { index: S.food },
  });
  must(trip.itinerary.sections[S.food]).heading = "Food";
  expect(resolveSectionRef(trip, "(untitled)")).toEqual({ kind: "none" });
});

it('a list really headed "(untitled)" is found by it where no list is unnamed', () => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.food]).heading = "(untitled)";

  expect(resolveSectionRef(trip, "(untitled)")).toMatchObject({
    kind: "unique",
    match: { index: S.food },
  });
});

it('update_section still clears a title with heading ""', async () => {
  const result = await call(lisbonTrip(), "update_section", { section: "Food", heading: "" });

  expect(result.isError, result.text).toBe(false);
  expect(result.ops).toHaveLength(1);
});

describe("what set_checklist_item suggests for narrowing", () => {
  /** A checklist with an item of one text in each of these sections. */
  const listed = (sections: number[], headings: Record<number, string> = {}) => {
    const trip = untitledFood();
    must(trip.itinerary.sections[S.food]).blocks = [];
    for (const [index, heading] of Object.entries(headings)) {
      must(trip.itinerary.sections[Number(index)]).heading = heading;
    }
    sections.forEach((section, i) => {
      must(trip.itinerary.sections[section]).blocks.push({
        id: 960 + i,
        type: "checklist",
        title: `List ${String(i)}`,
        items: [{ id: 970 + i, checked: false, text: { ops: [{ insert: "Wine\n" }] } }],
      } as unknown as Section["blocks"][number]);
    });
    return trip;
  };
  const narrow = async (trip: TripPlan) =>
    (await call(trip, "set_checklist_item", { item: "Wine" })).text;

  it.each<[string, number[], Record<number, string>, boolean]>([
    ["a list found by its heading", [S.sights, S.day2], {}, true],
    ["the one list without a heading", [S.food, S.day2], {}, true],
    ["one of two lists found by name", [S.sights, S.food], { [S.food]: "Sights " }, false],
    ["two lists without a heading", [S.food, S.sights], { [S.sights]: "" }, false],
    ["lists of one heading", [S.food, S.sights], { [S.food]: "Wines", [S.sights]: "Wines" }, false],
    ["days alone", [S.day2, S.day3], {}, false],
    ["days with headings of their own", [S.day2, S.day3], { [S.day2]: "Sintra" }, false],
    [
      "the Notes block without a heading",
      [S.notes, S.day2],
      { [S.notes]: "", [S.food]: "Food" },
      false,
    ],
    ["a list whose heading names another", [S.sights, S.day2], { [S.sights]: "places" }, false],
  ])("names section only for %s", async (_what, sections, headings, suggested) => {
    const text = await narrow(listed(sections, headings));

    expect(text).toContain("matches 2 checklist items");
    expect(text).toContain(
      suggested
        ? "narrow with 'checklist', 'day' or 'section'."
        : "narrow with 'checklist' or 'day'.",
    );
  });
});

describe("an unnamed list that holds nothing", () => {
  const unnamed = (...blocks: number[]) => {
    const trip = lisbonTrip();
    const lists = [S.food, S.sights];
    blocks.forEach((count, i) => {
      const section = must(trip.itinerary.sections[must(lists[i])]);
      section.heading = "";
      section.blocks = Array.from({ length: count }, (_, n) => ({
        id: 800 + 10 * i + n,
        type: "note",
        text: { ops: [{ insert: "x\n" }] },
      }));
    });
    return trip;
  };
  const found = (trip: TripPlan) => {
    const result = resolveSectionRef(trip, "(untitled)");
    return result.kind === "unique" ? result.match.index : result.kind;
  };

  it("is passed over for one that holds something, on either side of it", () => {
    expect(found(unnamed(0, 1))).toBe(S.sights);
    expect(found(unnamed(1, 0))).toBe(S.food);
  });

  it.each<[string, unknown]>([
    ["rich text", { ops: [{ insert: "Cash\n" }] }],
    ["plain text", "Cash"],
    ["a bare array", [{ insert: "Cash\n" }]],
  ])("holds something with a note of its own as %s", (_shape, text) => {
    const trip = unnamed(0, 0);
    Object.assign(must(trip.itinerary.sections[S.sights]), { text });
    expect(found(trip)).toBe(S.sights);
  });

  it("is the one meant where there is no other, unless two are empty", () => {
    expect(found(unnamed(0))).toBe(S.food);
    expect(() => found(unnamed(0, 0))).toThrow("2 lists have no name.");
  });

  it("gives way to a list really named so", () => {
    const trip = unnamed(0);
    must(trip.itinerary.sections[S.sights]).heading = "(untitled)";
    expect(found(trip)).toBe(S.sights);
  });

  it("does not make a new trip's own list ambiguous", async () => {
    const result = await call(unnamed(0, 1), "add_note", { text: "Hi", section: "(untitled)" });
    expect(result.isError, result.text).toBe(false);
  });

  it("two that hold something are to be named on wanderlog.com", async () => {
    const result = await call(unnamed(1, 1), "delete_section", {
      section: "(untitled)",
      force: true,
    });

    expect(result.text).toContain(
      "2 lists have no name. Ask the user to name the one they mean on wanderlog.com, then use that name.",
    );
    expect(result.ops).toEqual([]);
  });
});

describe("a list without a heading, as printed", () => {
  it.each(["concise", "detailed"])("is (untitled) in a %s get_trip", async (response_format) => {
    const { text } = await call(untitledFood(), "get_trip", { response_format });

    expect(text).toContain("📌 (untitled)");
    expect(text).not.toContain("📌 Places\n");
  });
});

it.each<[string, Record<string, unknown>, string]>([
  ["add_place", { place: "Time Out Market", section: "Places" }, 'section "Places to visit"'],
  ["add_note", { text: "Hi", section: "food" }, 'section "Food"'],
  ["add_section", { heading: "Later", after_section: "places" }, 'after "Places to visit"'],
])("%s names the list it really used", async (tool, args, said) => {
  const result = await call(lisbonTrip(), tool, args);

  expect(result.isError, result.text).toBe(false);
  expect(result.text).toContain(said);
});

const LEAVE = "Leave it out if you don't mean a list. ";

describe.each(TAKERS)("a blank name for %s", (tool, argument, more) => {
  const optional = !["delete_section", "update_section", "reorder_sections"].includes(tool);

  it.each(["", "  "])("says to leave it out only if it can be: %j", async (name) => {
    const { text } = await call(untitledFood(), tool, { ...more, [argument]: name });

    expect(text.includes(LEAVE + "A blank section name"), text).toBe(optional);
    expect(text).toContain(WRITE);
  });
});

describe('"(untitled)" as a new heading', () => {
  it.each<[string, Record<string, unknown>]>([
    ["add_section", { heading: " (Untitled) " }],
    ["update_section", { section: "Food", heading: "(untitled)" }],
  ])("is refused by %s", async (tool, args) => {
    const result = await call(lisbonTrip(), tool, args);

    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain("is how a list without a name is shown");
    expect(result.text).toContain("Choose another heading.");
    expect(result.ops).toEqual([]);
  });
});
