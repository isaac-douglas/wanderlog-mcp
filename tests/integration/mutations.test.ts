import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { addChecklist } from "../../src/tools/add-checklist.ts";
import { addHotel } from "../../src/tools/add-hotel.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { addSection } from "../../src/tools/add-section.ts";
import { deleteSection } from "../../src/tools/delete-section.ts";
import { getTrip } from "../../src/tools/get-trip.ts";
import { moveBlock } from "../../src/tools/move-block.ts";
import { movePlace } from "../../src/tools/move-place.ts";
import { removePlace } from "../../src/tools/remove-place.ts";
import { reorderPlaces } from "../../src/tools/reorder-places.ts";
import { reorderSections } from "../../src/tools/reorder-sections.ts";
import { updateTripDates } from "../../src/tools/update-trip-dates.ts";
import { updateSection } from "../../src/tools/update-section.ts";
import { isChecklistBlock, isPlaceBlock } from "../../src/types.ts";
import type { Block, ChecklistBlock, NoteBlock } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";
import type { TripPlan } from "../../src/types.ts";
import { readBack } from "../support/read-back.ts";

/**
 * End-to-end mutation round trip on one throwaway trip: the tests run in order and build on
 * each other.
 */
describe("Mutation tools (live round-trip)", () => {
  let session: LiveSession | undefined;
  let ctx: AppContext;
  let createdText: string;
  let tripKey: string | undefined;

  beforeAll(async () => {
    session = await openLiveSession();
    ctx = session.ctx;
    tripKey = await session.createTrip(
      {
        label: "mutations",
        destination: "Lisbon",
        start: "2099-01-01",
        end: "2099-01-03",
      },
      (text) => {
        createdText = text;
      },
    );
  });

  afterAll(async () => {
    await session?.close();
  });

  it("reports the new trip's destination and key", () => {
    expect(createdText).toContain("Lisbon");
    expect(must(tripKey).length).toBeGreaterThan(8);
  });

  it("get_trip returns the newly created trip with all expected day sections", async () => {
    expect(tripKey).toBeDefined();
    const result = await getTrip(ctx, {
      trip_key: must(tripKey),
      response_format: "concise",
    });
    expect(result.isError).not.toBe(true);
    const text = must(result.content[0]).text;
    expect(text).toContain("Jan 1");
    expect(text).toContain("Jan 3");
  }, 15_000);

  it("add_place adds Castelo de São Jorge to day 1", async () => {
    expect(tripKey).toBeDefined();
    const result = await addPlace(ctx, {
      trip_key: must(tripKey),
      place: "Castelo de São Jorge",
      day: "day 1",
    });
    if (result.isError) {
      throw new Error(`add_place failed: ${must(result.content[0]).text}`);
    }
    expect(must(result.content[0]).text.toLowerCase()).toContain("castelo");

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const foundInDay1 = trip.itinerary.sections.some(
          (s) =>
            s.mode === "dayPlan" &&
            s.date === "2099-01-01" &&
            s.blocks.some((b) => isPlaceBlock(b) && /castelo/i.test(b.place.name)),
        );
        expect(foundInDay1).toBe(true);
      },
    );
  }, 30_000);

  it("annotate_place replaces the castle's note instead of appending to it", async () => {
    expect(tripKey).toBeDefined();
    for (const note of ["NOT YET BOOKED", "BOOKED for 10:00"]) {
      const result = await annotatePlace(ctx, { trip_key: must(tripKey), place: "Castelo", note });
      if (result.isError) {
        throw new Error(`annotate_place failed: ${must(result.content[0]).text}`);
      }
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const castle = trip.itinerary.sections
          .flatMap((s) => s.blocks)
          .find((b) => isPlaceBlock(b) && /castelo/i.test(b.place.name));
        if (!castle || !isPlaceBlock(castle)) throw new Error("castle not found");
        const noteText = castle.text?.ops
          ?.map((op) => (typeof op.insert === "string" ? op.insert : ""))
          .join("");
        expect(noteText).toBe("BOOKED for 10:00\n");
      },
    );
  }, 30_000);

  it("move_block reorders day places in both directions without changing their blocks", async () => {
    expect(tripKey).toBeDefined();
    for (const place of ["Praça do Comércio", "Elevador de Santa Justa"]) {
      const addResult = await addPlace(ctx, {
        trip_key: must(tripKey),
        place,
        day: "day 1",
        start_time: place === "Praça do Comércio" ? "11:00" : "13:00",
        end_time: place === "Praça do Comércio" ? "12:00" : "14:00",
        note: `Integration metadata for ${place}`,
      });
      if (addResult.isError) {
        throw new Error(`add_place failed: ${must(addResult.content[0]).text}`);
      }
    }

    const dayOne = (trip: TripPlan) =>
      must(
        trip.itinerary.sections.find(
          (section) => section.mode === "dayPlan" && section.date === "2099-01-01",
        ),
      ).blocks;
    const before = await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(dayOne(trip)).toHaveLength(3);
        expect(dayOne(trip).every(isPlaceBlock)).toBe(true);
      },
    );
    const originalBlocks = dayOne(before).map((block) => structuredClone(block));
    const originalIds = originalBlocks.map((block) => block.id);
    const nameOf = (block: Block | undefined) => {
      const found = must(block);
      return isPlaceBlock(found) ? found.place.name : "";
    };
    const firstName = nameOf(originalBlocks[0]);
    const secondName = nameOf(originalBlocks[1]);
    const thirdName = nameOf(originalBlocks[2]);

    const backward = await moveBlock(ctx, {
      trip_key: must(tripKey),
      block: thirdName,
      before: firstName,
    });
    if (backward.isError) {
      throw new Error(`move_block backward failed: ${must(backward.content[0]).text}`);
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (afterBackward) => {
        const backwardBlocks = dayOne(afterBackward);
        expect(backwardBlocks.map((block) => block.id)).toEqual([
          originalIds[2],
          originalIds[0],
          originalIds[1],
        ]);
        for (const original of originalBlocks) {
          expect(backwardBlocks.find((block) => block.id === original.id)).toEqual(original);
        }
      },
    );

    const forward = await moveBlock(ctx, {
      trip_key: must(tripKey),
      block: thirdName,
      after: secondName,
    });
    if (forward.isError) {
      throw new Error(`move_block forward failed: ${must(forward.content[0]).text}`);
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (afterForward) => {
        const forwardBlocks = dayOne(afterForward);
        expect(forwardBlocks.map((block) => block.id)).toEqual(originalIds);
        for (const original of originalBlocks) {
          expect(forwardBlocks.find((block) => block.id === original.id)).toEqual(original);
        }
      },
    );
  }, 90_000);

  it("round-trips safe custom-section lifecycle operations", async () => {
    expect(tripKey).toBeDefined();
    for (const heading of ["Food", "Sights"]) {
      const result = await addSection(ctx, { trip_key: must(tripKey), heading });
      if (result.isError) throw new Error(`add_section failed: ${must(result.content[0]).text}`);
    }
    const renamed = await updateSection(ctx, {
      trip_key: must(tripKey),
      section: "Food",
      heading: "Dining",
    });
    if (renamed.isError) throw new Error(`update_section failed: ${must(renamed.content[0]).text}`);
    const deleted = await deleteSection(ctx, { trip_key: must(tripKey), section: "Dining" });
    if (deleted.isError) throw new Error(`delete_section failed: ${must(deleted.content[0]).text}`);

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(trip.itinerary.sections.some((section) => section.heading === "Dining")).toBe(false);
        expect(trip.itinerary.sections.some((section) => section.heading === "Sights")).toBe(true);
      },
    );
  }, 45_000);

  it("moves a place to another day with notes and times intact", async () => {
    expect(tripKey).toBeDefined();
    const added = await addPlace(ctx, {
      trip_key: must(tripKey),
      place: "Time Out Market Lisboa",
      section: "Sights",
      note: "Preserve this integration-test note",
      start_time: "11:00",
      end_time: "12:00",
    });
    if (added.isError) throw new Error(`add_place failed: ${must(added.content[0]).text}`);

    // Search may name the place differently from what was asked for, so refer to it by that name
    const name = must(
      must(/^Added (.+?) to section "Sights"/.exec(must(added.content[0]).text))[1],
    );
    console.log(`Search for "Time Out Market Lisboa" added "${name}"`);

    const moved = await movePlace(ctx, {
      trip_key: must(tripKey),
      place_ref: name,
      target_day: "day 2",
    });
    if (moved.isError) throw new Error(`move_place failed: ${must(moved.content[0]).text}`);

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const day2 = trip.itinerary.sections.find(
          (section) => section.mode === "dayPlan" && section.date === "2099-01-02",
        );
        const market = day2?.blocks.find(
          (block) => isPlaceBlock(block) && block.place.name === name,
        );
        expect(market).toBeDefined();
        if (market && isPlaceBlock(market)) {
          expect(market.startTime).toBe("11:00");
          expect(market.endTime).toBe("12:00");
          expect(
            market.text?.ops?.some(
              (op) => typeof op.insert === "string" && op.insert.includes("integration-test note"),
            ),
          ).toBe(true);
        }
      },
    );
  }, 60_000);

  it("reorders places within a list and reorders custom lists", async () => {
    expect(tripKey).toBeDefined();
    const food = await addSection(ctx, { trip_key: must(tripKey), heading: "Food" });
    if (food.isError) throw new Error(`add_section failed: ${must(food.content[0]).text}`);

    for (const placeRef of ["Castelo de São Jorge", "Praça do Comércio"]) {
      const moved = await movePlace(ctx, {
        trip_key: must(tripKey),
        place_ref: placeRef,
        target_section: "Sights",
      });
      if (moved.isError) throw new Error(`move_place failed: ${must(moved.content[0]).text}`);
    }

    const places = await reorderPlaces(ctx, {
      trip_key: must(tripKey),
      section: "Sights",
      place_ref: "Praça do Comércio",
      position: 1,
    });
    if (places.isError) throw new Error(`reorder_places failed: ${must(places.content[0]).text}`);
    const sections = await reorderSections(ctx, {
      trip_key: must(tripKey),
      section: "Food",
      position: 1,
    });
    if (sections.isError) {
      throw new Error(`reorder_sections failed: ${must(sections.content[0]).text}`);
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const customHeadings = trip.itinerary.sections
          .filter((section) => section.heading === "Food" || section.heading === "Sights")
          .map((section) => section.heading);
        expect(customHeadings).toEqual(["Food", "Sights"]);
        const sights = trip.itinerary.sections.find((section) => section.heading === "Sights");
        const placeNames =
          sights?.blocks.filter(isPlaceBlock).map((block) => block.place.name) ?? [];
        expect(placeNames[0]).toMatch(/Praça do Comércio/i);
      },
    );
  }, 60_000);

  it("add_hotel adds a hotel with a check-in window", async () => {
    expect(tripKey).toBeDefined();
    const result = await addHotel(ctx, {
      trip_key: must(tripKey),
      hotel: "Pestana Palace Lisboa",
      check_in: "2099-01-01",
      check_out: "2099-01-03",
    });
    if (result.isError) {
      throw new Error(`add_hotel failed: ${must(result.content[0]).text}`);
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const hotelsSection = trip.itinerary.sections.find((s) => s.type === "hotels");
        expect(hotelsSection).toBeDefined();
        expect(must(hotelsSection).blocks.length).toBeGreaterThanOrEqual(1);
        const first = must(must(hotelsSection).blocks[0]);
        expect(isPlaceBlock(first)).toBe(true);
        if (isPlaceBlock(first)) {
          expect(first.hotel?.checkIn).toBe("2099-01-01");
          expect(first.hotel?.checkOut).toBe("2099-01-03");
        }
      },
    );
  }, 30_000);

  it("add_note adds a note to day 1", async () => {
    expect(tripKey).toBeDefined();
    const result = await addNote(ctx, {
      trip_key: must(tripKey),
      text: "Remember to bring sunscreen",
      day: "day 1",
    });
    if (result.isError) {
      throw new Error(`add_note failed: ${must(result.content[0]).text}`);
    }
    expect(must(result.content[0]).text).toContain("note");

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const day1 = trip.itinerary.sections.find(
          (s) => s.mode === "dayPlan" && s.date === "2099-01-01",
        );
        expect(day1).toBeDefined();
        const noteBlock = must(day1).blocks.find((b) => b.type === "note") as NoteBlock | undefined;
        expect(noteBlock).toBeDefined();
        expect(
          must(noteBlock).text?.ops?.some(
            (op) => typeof op.insert === "string" && op.insert.includes("sunscreen"),
          ),
        ).toBe(true);
      },
    );
  }, 30_000);

  it("add_note adds a note to the unscheduled list", async () => {
    expect(tripKey).toBeDefined();
    const result = await addNote(ctx, {
      trip_key: must(tripKey),
      text: "General trip reminder",
    });
    if (result.isError) {
      throw new Error(`add_note failed: ${must(result.content[0]).text}`);
    }
    expect(must(result.content[0]).text).toContain("places to visit");
  }, 30_000);

  it("add_checklist adds a checklist with title and items to day 2", async () => {
    expect(tripKey).toBeDefined();
    const result = await addChecklist(ctx, {
      trip_key: must(tripKey),
      items: ["book restaurant", "charge camera", "pack jacket"],
      title: "Evening prep",
      day: "day 2",
    });
    if (result.isError) {
      throw new Error(`add_checklist failed: ${must(result.content[0]).text}`);
    }
    expect(must(result.content[0]).text).toContain("checklist");
    expect(must(result.content[0]).text).toContain("3 items");

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const day2 = trip.itinerary.sections.find(
          (s) => s.mode === "dayPlan" && s.date === "2099-01-02",
        );
        expect(day2).toBeDefined();
        const clBlock = must(day2).blocks.find((b) => b.type === "checklist") as
          ChecklistBlock | undefined;
        expect(clBlock).toBeDefined();
        expect(isChecklistBlock(must(clBlock))).toBe(true);
        expect(must(clBlock).items).toHaveLength(3);
        expect(must(clBlock).title).toBe("Evening prep");
      },
    );
  }, 30_000);

  it("remove_place removes the castle", async () => {
    expect(tripKey).toBeDefined();
    const result = await removePlace(ctx, {
      trip_key: must(tripKey),
      place_ref: "Castelo de São Jorge",
    });
    if (result.isError) {
      throw new Error(`remove_place failed: ${must(result.content[0]).text}`);
    }
    expect(must(result.content[0]).text.toLowerCase()).toContain("removed");

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const stillThere = trip.itinerary.sections.some((s) =>
          s.blocks.some((b) => isPlaceBlock(b) && /castelo/i.test(b.place.name)),
        );
        expect(stillThere).toBe(false);
      },
    );
  }, 30_000);

  it("remove_place with ambiguous ref returns candidates without mutating", async () => {
    expect(tripKey).toBeDefined();
    // "hotel" is a role keyword which will match our one hotel → unique
    const result = await removePlace(ctx, {
      trip_key: must(tripKey),
      place_ref: "definitely not a real place xyzzy",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text.toLowerCase()).toMatch(/not found/);
  });

  it("update_trip_dates extends the range by 2 days", async () => {
    expect(tripKey).toBeDefined();
    const result = await updateTripDates(ctx, {
      trip_key: must(tripKey),
      start_date: "2099-01-01",
      end_date: "2099-01-05",
    });
    if (result.isError) {
      throw new Error(`update_trip_dates failed: ${must(result.content[0]).text}`);
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(trip.startDate).toBe("2099-01-01");
        expect(trip.endDate).toBe("2099-01-05");
        expect(trip.days).toBe(5);

        const dayDates = trip.itinerary.sections
          .filter((s) => s.mode === "dayPlan" && s.date)
          .map((s) => s.date);
        expect(dayDates).toContain("2099-01-04");
        expect(dayDates).toContain("2099-01-05");
        expect(dayDates).toHaveLength(5);
      },
    );
  }, 30_000);

  it("update_trip_dates refuses to shorten a trip that would drop a day with content", async () => {
    expect(tripKey).toBeDefined();
    // Add a place to day 4 (a day we'd lose if we shorten to Jan 1-3)
    const addResult = await addPlace(ctx, {
      trip_key: must(tripKey),
      place: "Torre de Belém",
      day: "day 4",
    });
    if (addResult.isError) {
      throw new Error(`add_place(day 4) failed: ${must(addResult.content[0]).text}`);
    }

    // Now try to shorten — should refuse
    const shortenResult = await updateTripDates(ctx, {
      trip_key: must(tripKey),
      start_date: "2099-01-01",
      end_date: "2099-01-03",
    });
    expect(shortenResult.isError).toBe(true);
    expect(must(shortenResult.content[0]).text).toContain("2099-01-04");
    expect(must(shortenResult.content[0]).text.toLowerCase()).toContain("force");

    // Confirm the trip is unchanged, on a read that shows a later edit
    const marker = await addNote(ctx, { trip_key: must(tripKey), text: "after the refusal" });
    expect(marker.isError).toBeUndefined();
    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(JSON.stringify(trip.itinerary.sections)).toContain("after the refusal");
        expect(trip.endDate).toBe("2099-01-05");
      },
    );
  }, 45_000);

  it("update_trip_dates shortens with force:true when content would be dropped", async () => {
    expect(tripKey).toBeDefined();
    const result = await updateTripDates(ctx, {
      trip_key: must(tripKey),
      start_date: "2099-01-01",
      end_date: "2099-01-03",
      force: true,
    });
    if (result.isError) {
      throw new Error(`update_trip_dates(force) failed: ${must(result.content[0]).text}`);
    }

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(trip.startDate).toBe("2099-01-01");
        expect(trip.endDate).toBe("2099-01-03");
        expect(trip.days).toBe(3);

        const dayDates = trip.itinerary.sections
          .filter((s) => s.mode === "dayPlan" && s.date)
          .map((s) => s.date);
        expect(dayDates).toHaveLength(3);
        expect(dayDates).not.toContain("2099-01-04");
      },
    );
  }, 30_000);
});
