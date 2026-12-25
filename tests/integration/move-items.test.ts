import { afterAll, beforeAll, expect, it } from "vitest";
import { addChecklist } from "../../src/tools/add-checklist.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { moveBlock } from "../../src/tools/move-block.ts";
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
