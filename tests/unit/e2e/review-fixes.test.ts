import { describe, expect, it } from "vitest";
import type { TripPlan } from "../../../src/types.ts";
import { startWorld, type World } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import {
  blocksOf,
  CATALOG,
  KEY,
  lisbonTrip,
  noteBlock,
  placeBlock,
  S,
  text,
} from "../../support/trips.ts";

const call = (w: World, tool: string, args: Record<string, unknown>) =>
  w.call(tool, { trip_key: KEY, ...args });

const doc = (w: World) => must(w.fake.trips.get(KEY)).doc;
const ids = (w: World, section: number) => blocksOf(doc(w), section).map((b) => b.id);

/** One Starbucks on day 1 (501) and two on day 2 (502, 503). */
const starbucks = (): TripPlan => {
  const trip = lisbonTrip();
  blocksOf(trip, S.day1).push(placeBlock(501, "Starbucks"));
  blocksOf(trip, S.day2).push(placeBlock(502, "Starbucks"), placeBlock(503, "Starbucks"));
  return trip;
};

const added = (w: World, section: number) => ids(w, section).find((id) => id > 1000);

describe("a name used in several days is resolved in the destination", () => {
  it.each<[string, number[]]>([
    ["before 2nd Starbucks", [502, 0, 503]],
    ["before 1st Starbucks", [0, 502, 503]],
    ["after last Starbucks", [502, 503, 0]],
    ["before 2nd Starbucks on day 2", [502, 0, 503]],
  ])("adds %s", async (position, order) => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_add_note", { text: "New", day: "day 2", position });

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, S.day2)).toEqual(order.map((id) => id || added(w, S.day2)));
  });

  it.each<[Record<string, unknown>, number, number[]]>([
    [{ block: "tram 15", target_day: "day 2", before: "2nd Starbucks" }, S.day2, [502, 212, 503]],
    [{ block: "3rd Starbucks", before: "1st Starbucks" }, S.day2, [503, 502]],
  ])("moves %j", async (args, section, order) => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_move_block", args);

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, section)).toEqual(order);
  });

  it("lists every match however many the trip has", async () => {
    const trip = starbucks();
    for (let id = 600; id < 612; id++) blocksOf(trip, S.food).push(placeBlock(id, "Starbucks"));
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_add_note", {
      text: "New",
      day: "day 2",
      position: "before Starbucks",
    });

    expect(result.text).toContain("is ambiguous");
    expect(w.fake.ops).toEqual([]);
  });

  it.each<[string, string]>([
    ["before Castle", '"Castle" is not in the destination; it is in "Places to visit".'],
    ["before 3rd Starbucks", "No itinerary block matching"],
  ])("refuses %s", async (position, message) => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_add_note", { text: "New", day: "day 2", position });

    expect(result.text).toContain(message);
    expect(w.fake.ops).toEqual([]);
  });
});

describe("a day's own note counts as content", () => {
  const shorten = (w: World, extra: Record<string, unknown> = {}) =>
    call(w, "wanderlog_update_trip_dates", {
      start_date: "2026-05-03",
      end_date: "2026-05-04",
      ...extra,
    });

  it("is not deleted without force, and is named", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day3]).text = text("Pack the night before\n");
    const w = await startWorld(trip);

    const result = await shorten(w);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('2026-05-05: its own note "Pack the night before"');
    expect(w.fake.ops).toEqual([]);
    expect((await shorten(w, { force: true })).isError).toBe(false);
  });

  it("is named beside the blocks", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day3]).text = text("Fly home\n");
    blocksOf(trip, S.day3).push(noteBlock(900, "x\n"));
    const w = await startWorld(trip);

    expect((await shorten(w)).text).toContain('2026-05-05: 1 block(s), its own note "Fly home"');
  });

  it("counts an image in it", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day3]).text = {
      ops: [{ insert: { image: "https://example.com/a.png" } }, { insert: "\n" }],
    };
    const w = await startWorld(trip);

    expect((await shorten(w)).text).toContain('2026-05-05: its own note ""');
    expect(w.fake.ops).toEqual([]);
  });

  it.each([text("\n"), { ops: [] }])("is nothing when it says nothing: %j", async (empty) => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day3]).text = empty;
    const w = await startWorld(trip);

    expect((await shorten(w)).isError).toBe(false);
  });
});

describe("small things", () => {
  it("says when a checklist is left with nothing to show", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.food).push({
      id: 800,
      type: "checklist",
      items: [{ id: 801, text: text("Only\n") }],
    });
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_set_checklist_item", { item: "Only", remove: true });

    expect(result.text).toContain("no items or title left");
  });

  it("shows what is left of an untitled checklist", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.food).push({
      id: 800,
      type: "checklist",
      items: [
        { id: 801, text: text("Gone\n") },
        { id: 802, text: text("Stays\n") },
      ],
    });
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_set_checklist_item", { item: "Gone", remove: true });

    expect(result.text).toMatch(/It now reads: \[ \] Stays$/);
  });

  it("says nothing of the sort while a title is left", async () => {
    const w = await startWorld(lisbonTrip());
    await call(w, "wanderlog_set_checklist_item", { item: "camera", remove: true });

    const result = await call(w, "wanderlog_set_checklist_item", { item: "transit", remove: true });

    expect(result.text).toMatch(/It now reads: \(no items\)$/);
  });

  it("moves a note out of a booking list", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.flights).push(noteBlock(900, "Window seat\n"));
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_move_block", {
      block: "window seat",
      target_day: "day 2",
    });

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, S.day2)).toEqual([900]);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ place_ref: "the hotel", target_day: "day 2" }, "is a booking kept in"],
    [{ place_ref: "Castle", target_section: "Notes" }, "holds only notes and checklists"],
  ])("wanderlog_move_place refuses %j like wanderlog_move_block", async (args, message) => {
    const w = await startWorld(lisbonTrip());
    w.fake.places = CATALOG;

    const result = await call(w, "wanderlog_move_place", args);

    expect(result.text).toContain(message);
    expect(w.fake.ops).toEqual([]);
  });

  it.each<[Record<string, unknown>, string]>([
    [{}, "wanderlog_update_section"],
    [{ old_text: "slow" }, "wanderlog_rename_day"],
    [{ old_text: "slow", day: "day 2" }, "wanderlog_rename_day"],
  ])(
    "wanderlog_edit_note points to the tool for a list's or day's own note %j",
    async (args, tool) => {
      const trip = lisbonTrip();
      must(trip.itinerary.sections[S.food]).text = text("Bring cash\n");
      must(trip.itinerary.sections[S.day2]).text = text("Slow day\n");
      const w = await startWorld(trip);

      const result = await call(w, "wanderlog_edit_note", {
        old_text: "bring",
        new_text: "x",
        ...args,
      });
      const found = result.text.includes("bring") || result.text.includes("slow");

      expect(result.isError).toBe(true);
      expect(found).toBe(true);
      expect(result.text).toContain(tool);
      expect(w.fake.ops).toEqual([]);
    },
  );
});

describe("candidate lists offer only references that work", () => {
  /** Two notes and two places that differ only by day. */
  const doubled = (): TripPlan => {
    const trip = lisbonTrip();
    blocksOf(trip, S.day1).push(placeBlock(501, "Starbucks"));
    blocksOf(trip, S.day2).push(placeBlock(502, "Starbucks"));
    return trip;
  };

  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_move_block", { block: "Starbucks", target_section: "Food" }],
    ["wanderlog_move_place", { place_ref: "Starbucks", target_section: "Food" }],
  ])("%s lists them and never says the choice made no difference", async (tool, args) => {
    const w = await startWorld(doubled());

    const listed = await call(w, tool, args);
    const chosen = await call(w, tool, {
      ...args,
      ...("block" in args ? { block: "1st Starbucks" } : { place_ref: "1st Starbucks" }),
    });

    expect(listed.text).toContain("is ambiguous");
    expect(chosen.isError, chosen.text).toBe(false);
    expect(chosen.text).not.toContain("made no difference");
  });

  it("wanderlog_move_block says when entries cannot be told apart by an ordinal", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.food).push(noteBlock(900, "first aid\n"), noteBlock(901, "first aid\n"));
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_move_block", { block: "first aid", position: 1 });

    expect(result.text).toContain("is ambiguous");
    expect(w.fake.ops).toEqual([]);
  });
});

describe("remove_place and a linked expense", () => {
  it.each([
    [211, true],
    [null, false],
  ])("linked to %s is mentioned: %s", async (blockId, said) => {
    const trip = lisbonTrip();
    must(must(trip.itinerary.budget).expenses?.[0])["blockId"] = blockId;
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_remove_place", { place_ref: "Belem Tower" });

    expect(result.text.includes("Its linked expense is still in the budget.")).toBe(said);
  });
});
