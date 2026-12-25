import { afterAll, beforeAll, expect, it } from "vitest";
import { addChecklist } from "../../src/tools/add-checklist.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { deltaToMarkdown } from "../../src/rich-text.ts";
import { renameDay } from "../../src/tools/rename-day.ts";
import { updateSection } from "../../src/tools/update-section.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { isPlaceBlock } from "../../src/types.ts";
import { moveBlock } from "../../src/tools/move-block.ts";
import { setChecklistItem } from "../../src/tools/set-checklist-item.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

/** Moves a note and a checklist between days on a throwaway trip, and reads them back. */
let session: LiveSession | undefined;
let tripKey = "";

beforeAll(async () => {
  session = await openLiveSession();
  tripKey = await session.createTrip({
    label: "move-items",
    destination: "Lisbon",
    start: "2099-01-01",
    end: "2099-01-03",
  });
});

afterAll(async () => {
  await session?.close();
});

it("moves a note and a checklist to another day with their content", async () => {
  const { ctx } = must(session);
  await addNote(ctx, { trip_key: tripKey, text: "Move me", day: "day 1" });
  await addChecklist(ctx, { trip_key: tripKey, items: ["Pack me"], day: "day 1" });
  const blocks = async (date: string) =>
    must(
      (await ctx.tripCache.get(tripKey)).itinerary.sections.find((s) => s.date === date),
    ).blocks.map(({ id, type }) => ({ id, type }));
  const before = await blocks("2099-01-01");

  for (const block of ["Move me", "Pack me"]) {
    const result = await moveBlock(ctx, { trip_key: tripKey, block, target_day: "day 2" });
    expect(result.isError, must(result.content[0]).text).toBeFalsy();
  }

  // Read the server's copy, not ours
  ctx.tripCache.clear();
  ctx.pool.closeAll();
  expect(await blocks("2099-01-01")).toEqual([]);
  expect(await blocks("2099-01-02")).toEqual(before);
}, 30_000);

it("adds at a position, adds a checklist item and removes it", async () => {
  const { ctx } = must(session);
  const day = "day 3";
  const text = (result: Awaited<ReturnType<typeof addNote>>) => must(result.content[0]).text;
  await addChecklist(ctx, { trip_key: tripKey, items: ["Keys"], title: "Live", day });
  await addNote(ctx, { trip_key: tripKey, text: "Above", day, position: "before Keys" });
  const added = await addChecklist(ctx, {
    trip_key: tripKey,
    items: ["Passport"],
    existing: "Live",
    position: "first",
  });
  expect(text(added)).toContain("[ ] Passport; [ ] Keys");
  const removed = await setChecklistItem(ctx, {
    trip_key: tripKey,
    item: "Passport",
    remove: true,
  });
  expect(text(removed)).toContain("It now reads: [ ] Keys");

  ctx.tripCache.clear();
  ctx.pool.closeAll();
  const section = must(
    (await ctx.tripCache.get(tripKey)).itinerary.sections.find((s) => s.date === "2099-01-03"),
  );
  expect(section.blocks.map((b) => b.type)).toEqual(["note", "checklist"]);
}, 30_000);

// To confirm live: that the server takes `text` on a list and on a day, set and then edited
it("writes a day's and a list's own note, then rewrites them", async () => {
  const { ctx } = must(session);
  for (const note of ["First words", "**Bold** [link](https://example.com)"]) {
    // A refusal would only show as words that are not there, without its reason
    const day1 = await renameDay(ctx, { trip_key: tripKey, day: "day 1", note });
    const list = await updateSection(ctx, { trip_key: tripKey, section: "Notes", note });
    for (const result of [day1, list]) {
      expect(result.isError, result.content[0]?.text).toBeFalsy();
    }
    ctx.tripCache.clear();
    ctx.pool.closeAll();
    const { sections } = (await ctx.tripCache.get(tripKey)).itinerary;
    const day = sections.find((s) => s.date === "2099-01-01");
    const notes = sections.find((s) => s.heading === "Notes");
    for (const stored of [day?.text, notes?.text]) {
      expect(deltaToMarkdown(stored).trim()).toBe(note);
    }
  }
}, 60_000);

// To confirm live: that the server keeps a name that is not Google's for the place_id
it("keeps a place's own display name", async () => {
  const { ctx } = must(session);
  const added = await addPlace(ctx, {
    trip_key: tripKey,
    place: "Time Out Market Lisboa",
    display_name: "Our flat",
    day: "day 3",
  });
  expect(added.isError, must(added.content[0]).text).toBeFalsy();

  ctx.tripCache.clear();
  ctx.pool.closeAll();
  const { sections } = (await ctx.tripCache.get(tripKey)).itinerary;
  const names = must(sections.find((s) => s.date === "2099-01-03")).blocks.flatMap((b) =>
    isPlaceBlock(b) ? [b.place.name] : [],
  );
  expect(names).toContain("Our flat");
}, 30_000);

it("moves a place to another day, keeping its note and times", async () => {
  const { ctx } = must(session);
  const added = await addPlace(ctx, {
    trip_key: tripKey,
    place: "Castelo de São Jorge",
    day: "day 1",
    note: "Go early",
    start_time: "09:00",
  });
  expect(added.isError, must(added.content[0]).text).toBeFalsy();
  const held = async () =>
    (await ctx.tripCache.get(tripKey)).itinerary.sections.flatMap((s) =>
      s.blocks.flatMap((block) => (isPlaceBlock(block) ? [{ date: s.date, block }] : [])),
    );
  const before = must((await held()).find((p) => p.date === "2099-01-01")).block;

  const moved = await moveBlock(ctx, {
    trip_key: tripKey,
    block: before.place.name,
    target_day: "day 2",
  });
  expect(moved.isError, must(moved.content[0]).text).toBeFalsy();

  ctx.tripCache.clear();
  ctx.pool.closeAll();
  const found = (await held()).filter((p) => p.block.id === before.id);
  expect(found).toEqual([{ date: "2099-01-02", block: before }]);
}, 30_000);
