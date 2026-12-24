import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { deleteTrip } from "../../src/tools/delete-trip.ts";
import { sortDay } from "../../src/tools/sort-day.ts";
import type { Block, TripPlan } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";
import { readBack } from "../support/read-back.ts";

/** Live round trip for sort_day and delete_trip on a throwaway trip. */
describe("sort_day and delete_trip (live round-trip)", () => {
  let session: LiveSession | undefined;
  let ctx: AppContext;
  let tripKey: string | undefined;
  let title: string;

  beforeAll(async () => {
    session = await openLiveSession();
    ctx = session.ctx;
    tripKey = await session.createTrip({
      label: "sort-day",
      destination: "Lisbon",
      start: "2099-01-01",
      end: "2099-01-02",
    });
    title = (await ctx.rest.getTrip(tripKey)).title;
  });

  afterAll(async () => {
    await session?.close();
  });

  const blocksIn = (trip: TripPlan) =>
    trip.itinerary.sections.find((s) => s.mode === "dayPlan" && s.date === "2099-01-01")?.blocks ??
    [];
  const dayOneBlocks = (check: (blocks: Block[]) => void) =>
    readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        check(blocksIn(trip));
      },
    ).then(blocksIn);

  it("sorts timed stops and leaves the day note at the top", async () => {
    const noteResult = await addNote(ctx, {
      trip_key: must(tripKey),
      text: "Day note pinned at the top",
      day: "day 1",
    });
    if (noteResult.isError) throw new Error(must(noteResult.content[0]).text);

    for (const [place, start_time, end_time] of [
      ["Castelo de São Jorge", "15:00", "16:30"],
      ["Time Out Market Lisboa", "12:00", "13:00"],
      ["Pastéis de Belém", "08:30", "09:00"],
    ] as const) {
      const result = await addPlace(ctx, {
        trip_key: must(tripKey),
        place,
        day: "day 1",
        start_time,
        end_time,
      });
      if (result.isError) throw new Error(`add_place ${place}: ${must(result.content[0]).text}`);
    }

    const result = await sortDay(ctx, { trip_key: must(tripKey), day: "day 1" });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("Sorted day 2099-01-01");

    await dayOneBlocks((blocks) => {
      expect(blocks[0]?.type).toBe("note");
      const times = blocks
        .slice(1)
        .map((block) => (block as { startTime?: string }).startTime ?? null);
      expect(times).toEqual(["08:30", "12:00", "15:00"]);
    });

    const again = await sortDay(ctx, { trip_key: must(tripKey), day: "day 1" });
    expect(must(again.content[0]).text).toContain("already in chronological order");
  }, 90_000);

  it("refuses a wrong confirm_title, then deletes the trip", async () => {
    const refused = await deleteTrip(ctx, {
      trip_key: must(tripKey),
      confirm_title: `${title}_typo`,
    });
    expect(refused.isError).toBe(true);
    await expect(ctx.rest.getTrip(must(tripKey))).resolves.toBeDefined();

    const deleted = await deleteTrip(ctx, { trip_key: must(tripKey), confirm_title: title });
    expect(deleted.isError).toBeUndefined();
    await readBack(
      () =>
        ctx.rest.getTrip(must(tripKey)).then(
          () => "still there",
          (err: unknown) => String(err),
        ),
      (outcome) => {
        expect(outcome).toMatch(/not found/i);
      },
    );
  }, 30_000);
});
