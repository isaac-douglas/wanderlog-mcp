import { describe, expect, it } from "vitest";
import type { Block, ChecklistBlock } from "../../../src/types.ts";
import { startWorld, type World } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import { blocksOf, CATALOG, KEY, lisbonTrip, noteBlock, S } from "../../support/trips.ts";

const call = (w: World, tool: string, args: Record<string, unknown>) =>
  w.call(tool, { trip_key: KEY, ...args });

const doc = (w: World) => must(w.fake.trips.get(KEY)).doc;

const label = (block: Block): string => {
  if (block.type === "place") return (block as { place: { name: string } }).place.name;
  if (block.type === "note")
    return must((block as { text: { ops: { insert: string }[] } }).text.ops[0]).insert.trim();
  return block.type;
};

const day1 = (w: World) => blocksOf(doc(w), S.day1).map(label);

const items = (w: World) => {
  const block = must(blocksOf(doc(w), S.day1).find((b) => b.type === "checklist"));
  return (block as ChecklistBlock).items.map((item) => [
    must(item.text?.ops?.[0]).insert as string,
    item.checked,
  ]);
};

/** A second checklist that shares the word "battery" with no title. */
const twoChecklists = () => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.day2]).blocks.push({
    id: 800,
    type: "checklist",
    title: "Camera bag",
    items: [{ id: 801, text: { ops: [{ insert: "Spare battery\n" }] } }],
  });
  return trip;
};

const world = async () => {
  const w = await startWorld(lisbonTrip());
  w.fake.places = CATALOG;
  return w;
};

describe("adding at a position", () => {
  const before = ["Belem Tower", "Take tram 15", "Jeronimos Monastery", "checklist"];
  const anchors: [string | undefined, number][] = [
    [undefined, 4],
    ["last", 4],
    ["first", 0],
    ["before Jeronimos", 2],
    ["after Belem", 1],
    ["After: tram 15", 2],
    ["before Day one", 3],
  ];

  it.each(anchors)("a note at %j", async (position, at) => {
    const w = await world();

    const result = await call(w, "wanderlog_add_note", { text: "New", day: "day 1", position });

    expect(result.isError, result.text).toBe(false);
    expect(day1(w)).toEqual([...before.slice(0, at), "New", ...before.slice(at)]);
  });

  it.each(anchors)("a place at %j", async (position, at) => {
    const w = await world();

    const result = await call(w, "wanderlog_add_place", {
      place_id: "pid-time-out-market",
      day: "day 1",
      note: "Lunch",
      start_time: "12:00",
      position,
    });

    expect(result.isError, result.text).toBe(false);
    expect(day1(w)).toEqual([...before.slice(0, at), "Time Out Market", ...before.slice(at)]);
    expect(blocksOf(doc(w), S.day1)[at]).toMatchObject({ startTime: "12:00" });
  });

  it.each(anchors)("a checklist at %j", async (position, at) => {
    const w = await world();

    await call(w, "wanderlog_add_checklist", { items: ["x"], day: "day 1", position });

    expect(day1(w)).toEqual([...before.slice(0, at), "checklist", ...before.slice(at)]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["wanderlog_add_note", { text: "New", position: "after Castle" }, "is not in the destination"],
    ["wanderlog_add_note", { text: "New", position: "after Narnia" }, "No itinerary block"],
    ["wanderlog_add_note", { text: "New", position: "middle" }, 'Unknown position "middle"'],
    ["wanderlog_add_checklist", { items: ["x"], position: "3" }, 'Unknown position "3"'],
    [
      "wanderlog_add_place",
      { place_id: "pid-time-out-market", position: "after Castle" },
      "not in the",
    ],
  ])("%s refuses %j and writes nothing", async (tool, args, message) => {
    const w = await world();

    const result = await call(w, tool, { day: "day 1", ...args });

    expect(result.text).toContain(message);
    expect(w.fake.ops).toEqual([]);
  });

  it("finds the named item again after someone else moves it", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, [
        { p: ["itinerary", "sections", S.day1, "blocks", 0], li: noteBlock(900, "Theirs\n") },
      ]);
    });

    await call(w, "wanderlog_add_note", { text: "New", day: "day 1", position: "after Belem" });

    expect(day1(w)).toEqual(["Theirs", "Belem Tower", "New", ...before.slice(1)]);
  });
});

describe("adding to a checklist that is there", () => {
  const add = (w: World, args: Record<string, unknown>) =>
    call(w, "wanderlog_add_checklist", { existing: "Day one", items: ["New"], ...args });

  it.each<[string | undefined, string[]]>([
    [undefined, ["Buy transit card", "Charge camera", "New"]],
    ["first", ["New", "Buy transit card", "Charge camera"]],
    ["before camera", ["Buy transit card", "New", "Charge camera"]],
    ["after Buy transit card", ["Buy transit card", "New", "Charge camera"]],
  ])("adds at %j and leaves the other items as they were", async (position, order) => {
    const w = await startWorld(lisbonTrip());

    const result = await add(w, { position });

    expect(result.isError, result.text).toBe(false);
    expect(items(w).map(([text]) => text)).toEqual(order.map((text) => `${text}\n`));
    expect(result.text).toBe(
      `Added 1 items to checklist "Day one" in day 2026-05-03 of "Lisbon Getaway". It now reads: ${order.map((text) => `[${text === "Charge camera" ? "x" : " "}] ${text}`).join("; ")}`,
    );
  });

  it("prefers the checklist with that whole title", async () => {
    const trip = twoChecklists();
    (must(trip.itinerary.sections[S.day2]).blocks.at(-1) as ChecklistBlock).title = "Day one bag";
    const w = await startWorld(trip);

    await add(w, { items: ["A", "B"] });

    expect(items(w)).toHaveLength(4);
  });

  it.each<[Record<string, unknown>, string]>([
    [
      { existing: "ca" },
      '"ca" matches 2 checklists, and nothing was changed:\n  1. checklist "Day one" in',
    ],
    [{ existing: "Narnia" }, "Checklist 'Narnia' not found"],
    [{ position: "after Narnia" }, '"Narnia" matches 0 items of that checklist.'],
    [{ position: "after a" }, '"a" matches 2 items of that checklist.'],
    [{ title: "Other" }, "'title' names a new checklist: omit it with 'existing'."],
    [{ day: "day 2" }, "not found"],
  ])("refuses %j and writes nothing", async (args, message) => {
    const w = await startWorld(twoChecklists());

    const result = await add(w, args);

    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
    expect(w.fake.ops).toEqual([]);
  });

  it("adds to it where it now is when someone else edits the day", async () => {
    const w = await startWorld(lisbonTrip());
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, [
        { p: ["itinerary", "sections", S.day1, "blocks", 0], li: noteBlock(900, "Theirs\n") },
      ]);
    });

    const result = await add(w, {});

    expect(result.text).toContain("[ ] New");
    expect(items(w)).toHaveLength(3);
  });
});

it("finds an untitled checklist by an item", async () => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.day2]).blocks.push({
    id: 800,
    type: "checklist",
    items: [{ id: 801, text: { ops: [{ insert: "Sunscreen\n" }] } }],
  });
  const w = await startWorld(trip);

  const result = await call(w, "wanderlog_add_checklist", {
    existing: "sunscreen",
    items: ["Hat"],
  });

  expect(result.text).toContain("It now reads: [ ] Sunscreen; [ ] Hat");
});

describe("removing a checklist item", () => {
  const remove = (w: World, item: string) =>
    call(w, "wanderlog_set_checklist_item", { item, remove: true });

  it("removes only that item and shows what is left", async () => {
    const w = await startWorld(lisbonTrip());

    const result = await remove(w, "camera");

    expect(items(w)).toEqual([["Buy transit card\n", false]]);
    expect(result.text).toBe(
      'Removed "Charge camera" from the checklist in day 2026-05-03 of "Lisbon Getaway". It now reads: [ ] Buy transit card',
    );
    expect((await remove(w, "transit")).text).toContain("It now reads: (no items)");
  });

  it("removes nothing when several match", async () => {
    const w = await startWorld(lisbonTrip());

    const result = await remove(w, "ca");

    expect(result.text).toContain("matches 2 checklist items");
    expect(w.fake.ops).toEqual([]);
  });
});

it("finds a place by the name it is shown under, and keeps Google's everything else", async () => {
  const w = await world();

  await call(w, "wanderlog_add_place", {
    place_id: "pid-time-out-market",
    display_name: "Our flat",
    day: "day 2",
  });
  const moved = await call(w, "wanderlog_move_block", {
    block: "our flat",
    target_section: "Food",
  });

  expect(moved.isError, moved.text).toBe(false);
  const [block] = blocksOf(doc(w), S.food);
  const found = CATALOG.find((p) => p.place_id === "pid-time-out-market");
  expect(block).toMatchObject({ place: { ...found, name: "Our flat" } });
});

it("says when the place shown under our name has no address", async () => {
  const w = await world();
  w.fake.places = [{ name: "Spot", place_id: "p1", geometry: { location: { lat: 1, lng: 2 } } }];

  const result = await call(w, "wanderlog_add_place", { place_id: "p1", display_name: "Ours" });

  expect(result.text).toContain('Added Ours (Google\'s "Spot", no address) to places to visit');
});
