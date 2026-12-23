import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addJournal } from "../../src/tools/add-journal.ts";
import { listJournal } from "../../src/tools/list-journal.ts";
import { editJournal } from "../../src/tools/edit-journal.ts";
import { removeJournal } from "../../src/tools/remove-journal.ts";
import type { JournalStop, TripPlan } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";
import { readBack } from "../support/read-back.ts";

/**
 * Live round-trip for the journal tools against the real Wanderlog API.
 * Creates a throwaway trip, adds a place (location anchor for place search),
 * then adds / lists / edits / removes a journal stop — re-reading over REST
 * between steps for authoritative assertions.
 */
describe("Journal tools (live round-trip)", () => {
  let session: LiveSession | undefined;
  let ctx: AppContext;
  let tripKey: string | undefined;

  const stopByTitle = (trip: TripPlan, sub: string): JournalStop | undefined =>
    (trip.itinerary.journal?.stops ?? []).find((s) =>
      (s.title ?? "").toLowerCase().includes(sub.toLowerCase()),
    );

  beforeAll(async () => {
    session = await openLiveSession();
    ctx = session.ctx;
    tripKey = await session.createTrip({
      label: "journal",
      destination: "Tokyo",
      start: "2099-03-01",
      end: "2099-03-03",
    });
    const place = await addPlace(ctx, { trip_key: tripKey, place: "Tokyo Tower" });
    if (place.isError) throw new Error(`add_place failed: ${must(place.content[0]).text}`);
  });

  afterAll(async () => {
    await session?.close();
  });

  it("add_journal reuses an itinerary place (no override needed)", async () => {
    const res = await addJournal(ctx, {
      trip_key: must(tripKey),
      place: "Tokyo Tower",
      text: "Visited the tower at dawn.",
      date: "2099-03-02",
      time: "08:30",
    });
    if (res.isError) throw new Error(`add_journal failed: ${must(res.content[0]).text}`);
    expect(must(res.content[0]).text).toContain("reused a place already in your trip");

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const stop = stopByTitle(trip, "tokyo tower");
        expect(stop).toBeDefined();
        expect(must(stop).type).toBe("confirmed");
        expect(must(stop).place?.name).toMatch(/Tokyo Tower/);
        expect(must(stop).dateTime).toBe("2099-03-02T08:30");
        expect(must(stop).media).toEqual([]);
        expect(must(stop).text?.ops?.[0]?.insert).toBe("Visited the tower at dawn.");
      },
    );
  }, 30_000);

  it("add_journal prompts (no mutation) for a place not in the itinerary", async () => {
    const res = await addJournal(ctx, { trip_key: must(tripKey), place: "Senso-ji" });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("isn't a place in");
    // unchanged: still exactly the one Tokyo Tower stop, on a read that shows a later edit
    const marker = await addNote(ctx, { trip_key: must(tripKey), text: "after the prompt" });
    expect(marker.isError).toBeUndefined();
    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(JSON.stringify(trip.itinerary.sections)).toContain("after the prompt");
        expect(trip.itinerary.journal?.stops ?? []).toHaveLength(1);
      },
    );
  }, 20_000);

  it("list_journal shows the stop", async () => {
    const res = await listJournal(ctx, { trip_key: must(tripKey) });
    expect(res.isError).not.toBe(true);
    expect(must(res.content[0]).text).toMatch(/Tokyo Tower/);
    expect(must(res.content[0]).text).toContain("Visited the tower at dawn.");
  }, 15_000);

  it("edit_journal changes title/text/date and summary (server-confirmed)", async () => {
    const res = await editJournal(ctx, {
      trip_key: must(tripKey),
      title: "tokyo tower",
      new_title: "Tokyo Tower (sunrise)",
      new_text: "Beat the crowds before 9am.",
      new_date: "2099-03-01",
      new_summary: "Three days in Tokyo.",
    });
    if (res.isError) throw new Error(`edit_journal failed: ${must(res.content[0]).text}`);

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const stop = stopByTitle(trip, "sunrise");
        expect(stop).toBeDefined();
        expect(must(stop).title).toBe("Tokyo Tower (sunrise)");
        expect(must(stop).text?.ops?.[0]?.insert).toBe("Beat the crowds before 9am.");
        expect(must(stop).dateTime).toBe("2099-03-01T08:30"); // date changed, time preserved
        expect(must(stop).place?.name).toMatch(/Tokyo Tower/); // place preserved
        expect(trip.itinerary.journal?.summary).toBe("Three days in Tokyo.");
      },
    );
  }, 30_000);

  it("edit_journal returns not-found for a non-matching title", async () => {
    const res = await editJournal(ctx, {
      trip_key: must(tripKey),
      title: "no_such_stop_xyz",
      new_text: "x",
    });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text.toLowerCase()).toContain("not found");
  }, 15_000);

  it("remove_journal deletes the stop", async () => {
    const res = await removeJournal(ctx, { trip_key: must(tripKey), title: "sunrise" });
    if (res.isError) throw new Error(`remove_journal failed: ${must(res.content[0]).text}`);

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(trip.itinerary.journal?.stops ?? []).toHaveLength(0);
      },
    );
  }, 30_000);
});
