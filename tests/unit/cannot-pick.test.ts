/**
 * A list of matches says when one of them cannot be picked by any further call, and only then:
 * said wrongly, it would send the user to wanderlog.com for nothing.
 */
import { describe, expect, it } from "vitest";
import type { TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { toolWorld } from "../support/tool-world.ts";
import { KEY, lisbonTrip, S } from "../support/trips.ts";

const STUCK = "read too much alike to be picked here";
type Blocks = TripPlan["itinerary"]["sections"][number]["blocks"];
const text = (value: string) => ({ ops: [{ insert: `${value}\n` }] });

/** The fixture without its own notes and checklists. */
function bare(): TripPlan {
  const trip = lisbonTrip();
  for (const section of trip.itinerary.sections) {
    section.blocks = section.blocks.filter((b) => b.type !== "note" && b.type !== "checklist");
  }
  return trip;
}

async function listing(trip: TripPlan, tool: string, args: Record<string, unknown>) {
  const w = await toolWorld(trip);
  const result = await w.call(tool, { trip_key: KEY, ...args });
  expect(result.text).toMatch(/matches \d+ /);
  expect(w.fake.ops).toEqual([]);
  return result.text;
}

interface Expense {
  description: string;
  date?: string;
  amount?: number;
  currency?: string;
}
const lunch = { description: "Lunch", date: "2026-05-03", amount: 10, currency: "EUR" };

it.each<[string, Expense[], boolean]>([
  ["on different dates", [lunch, { ...lunch, date: "2026-05-04" }], false],
  ["of different amounts", [lunch, { ...lunch, amount: 11 }], false],
  ["in different currencies", [lunch, { ...lunch, currency: "USD" }], false],
  ["alike in everything", [lunch, lunch], true],
  ["of which one has no date to give", [lunch, { ...lunch, date: "" }], true],
  // Lower case, as the match is made: in capitals these two would read the same
  [
    "spelled apart",
    [lunch, lunch].map((e, i) => ({ ...e, description: ["Maß", "Mass"][i] ?? "" })),
    false,
  ],
])("expenses %s", async (_case, expenses, stuck) => {
  const trip = bare();
  const budget = must(trip.itinerary.budget);
  const [first] = must(budget.expenses);
  budget.expenses = expenses.map(({ description, date, amount, currency }, i) => ({
    ...must(first),
    id: 900 + i,
    description,
    date: date ?? "",
    amount: { amount: amount ?? 0, currencyCode: currency ?? "" },
  }));

  const said = await listing(trip, "wanderlog_remove_expense", {
    description: expenses[0]?.description === "Lunch" ? "Lunch" : "Ma",
  });

  expect(said.includes(STUCK), said).toBe(stuck);
});

describe("journal stops of one name", () => {
  it.each<[string, (string | undefined)[], boolean]>([
    ["on different days", ["2026-05-03T10:00", "2026-05-04T10:00"], false],
    ["on one day", ["2026-05-03T10:00", "2026-05-03T12:00"], true],
    ["of which one has no date", ["2026-05-03T10:00", undefined], true],
  ])("%s", async (_case, dates, stuck) => {
    const trip = bare();
    const journal = must(trip.itinerary.journal);
    const [first] = must(journal.stops);
    journal.stops = dates.map((dateTime, i) => {
      const stop = { ...must(first), id: 900 + i, title: "Quay" } as Record<string, unknown>;
      if (dateTime) stop["dateTime"] = dateTime;
      else delete stop["dateTime"];
      return stop as unknown as NonNullable<typeof first>;
    });

    const said = await listing(trip, "wanderlog_remove_journal", { title: "Quay" });

    expect(said.includes(STUCK), said).toBe(stuck);
  });
});

describe("notes of one text", () => {
  /** Puts a note in each of these sections. */
  const noted = (sections: number[], values = sections.map(() => "Call ahead")) => {
    const trip = bare();
    sections.forEach((section, i) => {
      must(trip.itinerary.sections[section]).blocks.push({
        id: 900 + i,
        type: "note",
        text: text(values[i] ?? ""),
      } as unknown as Blocks[number]);
    });
    return trip;
  };

  it.each<[string, number[], Record<string, unknown>, boolean]>([
    ["on two days", [S.day2, S.day3], {}, false],
    ["on one day", [S.day2, S.day2], {}, true],
    ["two on one day and one on another", [S.day2, S.day2, S.day3], {}, true],
    ["on one day, asked for", [S.day2, S.day2], { day: "2026-05-04" }, true],
    ["of which one is in no day", [S.food, S.day2], {}, true],
  ])("%s", async (_case, sections, args, stuck) => {
    const said = await listing(noted(sections), "wanderlog_remove_note", {
      text: "Call ahead",
      ...args,
    });

    expect(said.includes(STUCK), said).toBe(stuck);
    expect(said.includes("or add 'day'"), said).toBe(new Set(sections).size > 1);
  });

  it("are told apart by spelling in lower case, as they are matched", async () => {
    const trip = noted([S.day2, S.day2], ["Maß", "Mass"]);

    expect(await listing(trip, "wanderlog_remove_note", { text: "Ma" })).not.toContain(STUCK);
  });
});

describe("checklist items of one text", () => {
  /** Puts a checklist with one item in each of these places. */
  const listed = (lists: [section: number, title: string, item?: string][]) => {
    const trip = bare();
    must(trip.itinerary.sections[S.food]).heading = "";
    lists.forEach(([section, title, item = "Tickets"], i) => {
      must(trip.itinerary.sections[section]).blocks.push({
        id: 900 + i,
        type: "checklist",
        title,
        items: [{ id: 950 + i, checked: false, text: text(item) }],
      } as unknown as Blocks[number]);
    });
    return trip;
  };

  it.each<[string, [number, string, string?][], boolean]>([
    [
      "in lists of one section with their own titles",
      [
        [S.sights, "Cellar"],
        [S.sights, "Table"],
      ],
      false,
    ],
    [
      "in lists of which one's title holds the other's",
      [
        [S.sights, "Trip"],
        [S.sights, "Trip two"],
      ],
      true,
    ],
    [
      "in untitled lists of two places",
      [
        [S.sights, ""],
        [S.day2, ""],
      ],
      false,
    ],
    [
      "in untitled lists of one place",
      [
        [S.sights, ""],
        [S.sights, ""],
      ],
      true,
    ],
    [
      "of which one is in a section with no heading",
      [
        [S.food, ""],
        [S.sights, ""],
      ],
      true,
    ],
    [
      "spelled apart",
      [
        [S.sights, "", "Maß"],
        [S.sights, "", "Mass"],
      ],
      false,
    ],
  ])("%s", async (_case, lists, stuck) => {
    const item = lists[0]?.[2] ? "Ma" : "Tickets";

    const said = await listing(listed(lists), "wanderlog_set_checklist_item", { item });

    expect(said.includes(STUCK), said).toBe(stuck);
  });
});
