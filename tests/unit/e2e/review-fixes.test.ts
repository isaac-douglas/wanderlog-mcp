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
    ["before 1st Starbucks on day 2", [0, 502, 503]],
    ["after last Starbucks", [502, 503, 0]],
    ["before 2nd Starbucks on day 2", [502, 0, 503]],
  ])("adds %s", async (position, order) => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_add_note", { text: "New", day: "day 2", position });

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, S.day2)).toEqual(order.map((id) => id || added(w, S.day2)));
  });

  it.each<[Record<string, unknown>, number, number[]]>([
    [
      { block: "tram 15", target_day: "day 2", before: "2nd Starbucks on day 2" },
      S.day2,
      [502, 212, 503],
    ],
    [{ block: "3rd Starbucks", before: "1st Starbucks on day 2" }, S.day2, [503, 502]],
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
    ["before 3rd Starbucks", "counts differently"],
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

/** Belem Tower is on day 1; day 2 only speaks of it. */
const mentioned = (): TripPlan => {
  const trip = lisbonTrip();
  blocksOf(trip, S.day2).push(
    noteBlock(700, "Buy Belem Tower tickets\n"),
    placeBlock(701, "Belem Tower Gift Shop"),
  );
  return trip;
};

describe("an exact place elsewhere beats a mention in the destination", () => {
  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_add_note", { text: "New", day: "day 2", position: "before Belem Tower" }],
    ["wanderlog_add_checklist", { items: ["a"], day: "day 2", position: "after Belem Tower" }],
    ["wanderlog_add_place", { place: "Time Out", day: "day 2", position: "before belem tower" }],
    ["wanderlog_move_block", { block: "tram 15", target_day: "day 2", before: "Belem Tower" }],
  ])("%s refuses", async (tool, args) => {
    const w = await startWorld(mentioned());
    w.fake.places = CATALOG;

    const result = await call(w, tool, args);

    expect(result.text).toContain("is not in the destination; it is in day 2026-05-03");
    expect(w.fake.ops).toEqual([]);
  });

  it.each<[string, number]>([
    ["before Belem Tower Gift Shop", 701],
    ["before note: Belem Tower", 700],
    ["before Gift Shop", 701],
  ])("still places %s", async (position, neighbour) => {
    const w = await startWorld(mentioned());

    const result = await call(w, "wanderlog_add_note", { text: "New", day: "day 2", position });

    expect(result.isError, result.text).toBe(false);
    const order = ids(w, S.day2);
    expect(order[order.indexOf(must(added(w, S.day2))) + 1]).toBe(neighbour);
  });
});

describe("one counting per call", () => {
  it.each<[string, Record<string, unknown>]>([
    ["4th before 2nd", { block: "3rd Starbucks", before: "2nd Starbucks" }],
    ["a text match", { block: "2nd Starbucks", after: "3rd Starbucks" }],
  ])("counts over the whole trip without a destination: %s", async (_what, args) => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_move_block", args);

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, S.day2)).toEqual([503, 502]);
  });

  it("does not count again in the item's own day", async () => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_move_block", {
      block: "3rd Starbucks",
      before: "1st Starbucks",
    });

    expect(result.text).toContain("different sections");
    expect(w.fake.ops).toEqual([]);
  });

  it.each(["before 2nd Starbucks", "before 3rd Starbucks", "after last Starbucks on day 1x"])(
    "never guesses at %s",
    async (position) => {
      const w = await startWorld(starbucks());

      const result = await call(w, "wanderlog_add_note", { text: "New", day: "day 2", position });

      expect(result.isError).toBe(true);
      expect(w.fake.ops).toEqual([]);
    },
  );

  it.each<[string, string]>([
    ["before 2nd Starbucks", '[use "1st Starbucks on 2026-05-04"]'],
    ["before 3rd Starbucks", '[use "2nd Starbucks on 2026-05-04"]'],
  ])("offers the day for %s, and the offer works", async (position, offer) => {
    const w = await startWorld(starbucks());
    const args = { text: "New", day: "day 2" };

    const refused = await call(w, "wanderlog_add_note", { ...args, position });
    const offered = /\[use "([^"]+)"\]/.exec(offer)?.[1] ?? "";
    const retried = await call(w, "wanderlog_add_note", { ...args, position: `before ${offered}` });

    expect(refused.text).toContain("counts differently");
    expect(refused.text).toContain(offer);
    expect(retried.isError, retried.text).toBe(false);
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "wanderlog_add_note",
      { text: "New", section: "Food", position: "before 2nd Starbucks" },
      "use 'first' or 'last', or name a neighbour only one item matches",
    ],
    [
      "wanderlog_move_block",
      { block: "tram 15", target_section: "Food", before: "2nd Starbucks" },
      "give `position` (a number) instead",
    ],
  ])("%s points elsewhere for an undated list", async (tool, args, hint) => {
    const trip = starbucks();
    blocksOf(trip, S.notes).push(placeBlock(600, "Starbucks"));
    blocksOf(trip, S.food).push(placeBlock(601, "Starbucks"), placeBlock(602, "Starbucks"));
    const w = await startWorld(trip);

    const result = await call(w, tool, args);

    expect(result.text).toContain("counts differently");
    expect(result.text).toContain(hint);
    expect(result.text).not.toContain("wanderlog.com");
    expect(w.fake.ops).toEqual([]);
  });

  it("does not take a note for a place that is not there", async () => {
    const trip = starbucks();
    blocksOf(trip, S.food).push(noteBlock(600, "Starbucks run\n"), noteBlock(601, "Starbucks\n"));
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_move_block", {
      block: "tram 15",
      target_section: "Food",
      before: "4th Starbucks",
    });

    expect(result.isError, result.text).toBe(true);
    expect(w.fake.ops).toEqual([]);
  });
});

describe("a reply names the neighbour", () => {
  it.each<[string, Record<string, unknown>, string]>([
    [
      "wanderlog_add_note",
      { text: "N", day: "day 1", position: "before Belem" },
      "before Belem Tower",
    ],
    [
      "wanderlog_add_checklist",
      { items: ["a"], day: "day 1", position: "after Belem" },
      "after Belem Tower",
    ],
    [
      "wanderlog_add_place",
      { place: "Time Out", day: "day 1", position: "before Belem" },
      "before Belem Tower",
    ],
    [
      "wanderlog_move_block",
      { block: "tram 15", target_day: "day 1", before: "Belem" },
      "before Belem Tower",
    ],
    [
      "wanderlog_move_block",
      { block: "Belem Tower", after: "Jeronimos" },
      "after Jeronimos Monastery",
    ],
  ])("%s %j", async (tool, args, named) => {
    const w = await startWorld(lisbonTrip());
    w.fake.places = CATALOG;

    const result = await call(w, tool, args);

    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain(named);
  });

  it("names a checklist's neighbouring item", async () => {
    const w = await startWorld(lisbonTrip());
    await call(w, "wanderlog_add_checklist", {
      items: ["Socks", "Hat"],
      section: "Food",
      title: "Pack",
    });

    const result = await call(w, "wanderlog_add_checklist", {
      items: ["Gloves"],
      existing: "Pack",
      position: "after Socks",
    });

    expect(result.text).toContain('after "Socks"');
  });
});

describe("a candidate list that was cut says so", () => {
  const crowded = (): TripPlan => {
    const trip = lisbonTrip();
    for (let id = 600; id < 612; id++) blocksOf(trip, S.food).push(placeBlock(id, "Starbucks"));
    for (let id = 700; id < 712; id++) blocksOf(trip, S.food).push(noteBlock(id, "kiwi\n"));
    return trip;
  };

  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_move_block", { block: "Starbucks", position: 1 }],
    ["wanderlog_move_block", { block: "kiwi", position: 1 }],
    ["wanderlog_move_place", { place_ref: "Starbucks", target_day: "day 1" }],
    ["wanderlog_add_note", { text: "N", section: "Food", position: "before Starbucks" }],
  ])("%s %j", async (tool, args) => {
    const w = await startWorld(crowded());

    const result = await call(w, tool, args);

    expect(result.text).toContain("10 of 12 shown");
  });

  it("says nothing of the sort about a whole list", async () => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_move_block", { block: "Starbucks", position: 1 });

    expect(result.text).not.toContain("shown");
  });
});

describe("a hotel that cannot be moved", () => {
  it.each(["wanderlog_move_block", "wanderlog_move_place"])(
    "%s offers to add it to the day",
    async (tool) => {
      const w = await startWorld(lisbonTrip());

      const result = await call(w, tool, {
        ...(tool.endsWith("block") ? { block: "Bairro Hotel" } : { place_ref: "Bairro Hotel" }),
        target_day: "day 1",
      });

      expect(result.text).toContain("wanderlog_add_place");
      expect(w.fake.ops).toEqual([]);
    },
  );

  it("says nothing of adding a place about a flight", async () => {
    const w = await startWorld(lisbonTrip());

    const result = await call(w, "wanderlog_move_block", {
      block: "the flight",
      target_day: "day 1",
    });

    expect(result.text).not.toContain("wanderlog_add_place");
  });
});

describe("the whole of a hotel refusal", () => {
  it.each<[string, Record<string, unknown>, string]>([
    [
      "the hotel",
      { block: "the hotel", target_day: "day 1" },
      'Bairro Hotel is a booking kept in "Hotels and lodging": it can be reordered there but not moved out. Nothing was changed. To have it on a day too, call wanderlog_add_place for that day; the booking stays.',
    ],
    [
      "the flight",
      { block: "the flight", target_day: "day 1" },
      'TP202 flight is a booking kept in "Flights": it can be reordered there but not moved out. Nothing was changed.',
    ],
  ])("about %s", async (_what, args, message) => {
    const w = await startWorld(lisbonTrip());

    const result = await call(w, "wanderlog_move_block", args);

    expect(result.text).toBe(message);
  });

  it("offers no adding for a note kept among hotels", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.hotels).push(noteBlock(800, "late check-in\n"));
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_move_block", {
      block: "late check",
      target_day: "day 1",
    });

    expect(result.isError, result.text).toBe(false);
  });
});

/** Two places with Starbucks in their names on day 1; three notes on day 2 speak of it. */
const branded = (): TripPlan => {
  const trip = lisbonTrip();
  blocksOf(trip, S.day1).push(
    placeBlock(520, "Starbucks Reserve"),
    placeBlock(521, "Starbucks Roastery"),
  );
  blocksOf(trip, S.day2).push(
    ...[1, 2, 3].map((i) => noteBlock(530 + i, `Starbucks run ${String(i)}\n`)),
  );
  return trip;
};

describe("notes are not places", () => {
  it.each<[string, TripPlan, Record<string, unknown>]>([
    ["a third of two", branded(), { block: "3rd Starbucks", position: 1 }],
    [
      "none on the day named",
      branded(),
      { block: "1st Starbucks on day 2", target_section: "Food" },
    ],
    [
      "a partial name elsewhere",
      mentioned(),
      { block: "tram 15", target_day: "day 2", after: "Jeronimos" },
    ],
  ])("refuses %s", async (_what, trip, args) => {
    blocksOf(trip, S.day2).push(noteBlock(540, "walk on from Jeronimos\n"));
    const w = await startWorld(trip);

    const result = await call(w, "wanderlog_move_block", args);

    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain('write "note: ');
    expect(w.fake.ops).toEqual([]);
  });

  it("are reached with note:", async () => {
    const w = await startWorld(branded());

    const result = await call(w, "wanderlog_move_block", {
      block: "note: 2nd Starbucks on day 2",
      target_section: "Food",
    });

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, S.food)).toEqual([532]);
  });
});

describe("the last one", () => {
  it.each<[string, number]>([
    ["before last Starbucks", 501],
    ["after last Starbucks", 501],
  ])("of the destination is what %s means there", async (position, neighbour) => {
    const w = await startWorld(starbucks());

    const result = await call(w, "wanderlog_add_note", { text: "New", day: "day 1", position });

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, S.day1)).toContain(neighbour);
    expect(result.text).toContain("Starbucks in");
  });
});
