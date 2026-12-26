/**
 * Someone else can put something into a list or day just as it is deleted, and it goes too.
 * The log read back after the delete says what, so the reply does.
 */
import { describe, expect, it } from "vitest";
import type { Component } from "../support/json0-document.js";
import { must } from "../support/must.ts";
import { toolWorld } from "../support/tool-world.ts";
import { KEY, lisbonTrip, S } from "../support/trips.ts";

const text = (value: string) => ({ ops: [{ insert: `${value}\n` }] });
const at = (section: number, ...rest: (string | number)[]) => [
  "itinerary",
  "sections",
  section,
  ...rest,
];
const bakery = { id: 990, type: "place", place: { name: "Manteigaria", place_id: "m" } };

/** The tool's reply when `theirs` lands just before its own op does. */
async function meanwhile(tool: string, args: Record<string, unknown>, theirs: Component[]) {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.food]).blocks = [
    {
      id: 980,
      type: "checklist",
      title: "Snacks",
      items: [{ id: 981, checked: false, text: text("Tarts") }],
    },
  ] as never;
  const w = await toolWorld(trip);
  await w.call("wanderlog_get_trip", { trip_key: KEY });
  // Once broadcast, and once only in the log: either way the log has it
  w.fake.beforeNextOp(() => {
    w.fake.editAsOtherClient(KEY, theirs, deliveries);
  });
  return w.call(`wanderlog_${tool}`, { trip_key: KEY, ...args });
}
let deliveries = 1;

const list = { section: "Food", force: true };
const day = { start_date: "2026-05-04", end_date: "2026-05-05", force: true };

describe.each([1, 0])("with %i broadcast of their edit", (sent) => {
  it.each<[string, Record<string, unknown>, Component[], string]>([
    [
      "delete_section",
      list,
      [{ p: at(S.food, "blocks", 1), li: bakery }],
      'Someone added Manteigaria to section "Food" at the same moment, so it was deleted too.',
    ],
    [
      "delete_section",
      list,
      [
        { p: at(S.food, "blocks", 0), li: { id: 991, type: "note", text: text("Go early") } },
        { p: at(S.food, "blocks", 2), li: bakery },
      ],
      'Someone added a note "Go early" and Manteigaria to section "Food" at the same moment, so they were deleted too.',
    ],
    [
      "delete_section",
      list,
      [{ p: at(S.food, "blocks", 0, "items", 1), li: { id: 982, text: text("Coffee") } }],
      'Someone changed checklist "Snacks" in section "Food" at the same moment, so the change was deleted too.',
    ],
    [
      "delete_section",
      list,
      [
        {
          p: at(S.food, "text"),
          od: lisbonTrip().itinerary.sections[S.food]?.text,
          oi: text("Cash only"),
        },
      ],
      'Someone changed the note in section "Food" at the same moment, so the change was deleted too.',
    ],
    [
      "update_trip_dates",
      day,
      [{ p: at(S.day1, "blocks", 0), li: bakery }],
      "2026-05-03\nSomeone added Manteigaria to day 2026-05-03 at the same moment, so it was deleted too.",
    ],
  ])("%s says what else it deleted: %#", async (tool, args, theirs, said) => {
    deliveries = sent;

    const result = await meanwhile(tool, args, theirs);

    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain(said);
  });

  it.each<[string, Record<string, unknown>]>([
    ["delete_section", list],
    ["update_trip_dates", day],
  ])("%s says nothing of an edit elsewhere", async (tool, args) => {
    deliveries = sent;

    const result = await meanwhile(tool, args, [{ p: at(S.sights, "blocks", 0), li: bakery }]);

    expect(result.isError, result.text).toBe(false);
    expect(result.text).not.toContain("Someone");
  });
});
