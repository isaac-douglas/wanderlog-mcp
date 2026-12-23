import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { removePlace } from "../../src/tools/remove-place.ts";
import { isPlaceBlock } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";
import type { TripPlan } from "../../src/types.ts";
import { readBack } from "../support/read-back.ts";

/**
 * Isolated live test for the per-trip submit mutex introduced to fix the
 * "Conflict from simultaneous commit" bug observed during real Claude Code
 * usage. Creates a dedicated throwaway trip so nothing can interact with
 * other mutation tests in the same run.
 */
describe("Parallel write safety (live)", () => {
  let session: LiveSession | undefined;
  let ctx: AppContext;
  let tripKey: string | undefined;

  beforeAll(async () => {
    session = await openLiveSession();
    ctx = session.ctx;
    tripKey = await session.createTrip({
      label: "parallel",
      destination: "Lisbon",
      start: "2099-06-01",
      end: "2099-06-05",
    });
  });

  afterAll(async () => {
    await session?.close();
  });

  it("five parallel add_place calls on the same trip all succeed with no conflicts or duplicates", async () => {
    expect(tripKey).toBeDefined();

    const queries = [
      { place: "Mosteiro dos Jerónimos", day: "day 1" },
      { place: "Oceanário de Lisboa", day: "day 2" },
      { place: "Castelo de São Jorge", day: "day 3" },
      { place: "Pastéis de Belém", day: "day 4" },
      { place: "Parque Eduardo VII", day: "day 5" },
    ];

    const results = await Promise.all(
      queries.map((q) =>
        addPlace(ctx, {
          trip_key: must(tripKey),
          place: q.place,
          day: q.day,
        }),
      ),
    );

    const failures = results.filter((r) => r.isError);
    if (failures.length > 0) {
      throw new Error(
        `${String(failures.length)}/${String(results.length)} parallel adds failed:\n${failures.map((f) => must(f.content[0]).text).join("\n---\n")}`,
      );
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const dayBlocks = trip.itinerary.sections
          .filter((s) => s.mode === "dayPlan")
          .map((s) => ({
            date: s.date,
            count: s.blocks.length,
          }));

        // Each of the 5 days should have exactly 1 place. Before the mutex fix,
        // most would race and fail with "Conflict from simultaneous commit",
        // leaving days empty, and LLM retries would create duplicates.
        const counts = dayBlocks.map((d) => d.count);
        expect(counts).toEqual([1, 1, 1, 1, 1]);

        // Total = 5 blocks across 5 days, no duplicates on any day
        const total = counts.reduce((a, b) => a + b, 0);
        expect(total).toBe(5);
      },
    );
  }, 90_000);

  it("keeps an annotation attached to its place while a preceding removal shifts the list", async () => {
    const june1 = (trip: TripPlan) =>
      must(
        trip.itinerary.sections.find(
          (section) => section.mode === "dayPlan" && section.date === "2099-06-01",
        ),
      ).blocks;
    const before = await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(june1(trip).some(isPlaceBlock)).toBe(true);
      },
    );
    const removed = must(june1(before).find(isPlaceBlock));
    const existingIds = new Set(june1(before).map((block) => block.id));

    const added = await addPlace(ctx, {
      trip_key: must(tripKey),
      place: "Belém Tower",
      day: "day 1",
    });
    if (added.isError) throw new Error(must(added.content[0]).text);

    const newPlace = (trip: TripPlan) =>
      june1(trip).find((block) => !existingIds.has(block.id) && isPlaceBlock(block));
    const afterAdd = await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(newPlace(trip)).toBeDefined();
      },
    );
    const target = newPlace(afterAdd);
    if (!target || !isPlaceBlock(target)) throw new Error("new place block not found");

    const note = `PARALLEL_IDENTITY_${String(Date.now())}`;
    const [removeResult, annotateResult] = await Promise.all([
      removePlace(ctx, {
        trip_key: must(tripKey),
        place_ref: removed.place.name,
      }),
      annotatePlace(ctx, {
        trip_key: must(tripKey),
        place: target.place.name,
        note,
        start_time: "14:15",
        end_time: "15:30",
      }),
    ]);
    if (removeResult.isError) throw new Error(must(removeResult.content[0]).text);
    if (annotateResult.isError) throw new Error(must(annotateResult.content[0]).text);

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (finalTrip) => {
        const finalBlocks = finalTrip.itinerary.sections.flatMap((section) => section.blocks);
        expect(finalBlocks.some((block) => block.id === removed.id)).toBe(false);
        const finalTarget = finalBlocks.find((block) => block.id === target.id);
        expect(finalTarget && isPlaceBlock(finalTarget)).toBe(true);
        if (!finalTarget || !isPlaceBlock(finalTarget)) {
          throw new Error("annotated place block not found");
        }
        expect(finalTarget.startTime).toBe("14:15");
        expect(finalTarget.endTime).toBe("15:30");
        expect(
          finalTarget.text?.ops
            ?.map((op) => (typeof op.insert === "string" ? op.insert : ""))
            .join(""),
        ).toContain(note);
      },
    );
  }, 90_000);
});
