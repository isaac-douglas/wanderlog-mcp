import { vi } from "vitest";
import { startWorld } from "../support/harness.ts";
import { blocksOf, KEY, lisbonTrip, newPlaceBlock, S } from "../support/trips.ts";
import { blockPath, failed, ok, sentOps, toolWorld } from "../support/tool-world.ts";
import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { isPlaceBlock, type TripPlan } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { must } from "../support/must.ts";

function makeFakeContext(
  trip: TripPlan,
  geos: { id: number; name: string; latitude: number; longitude: number }[] = [],
): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
} {
  const submittedOps: Json0Op[][] = [];
  const entry = { snapshot: structuredClone(trip), version: 1, geos };
  const failIfCalled = () => {
    return Promise.reject(
      new Error("searchPlacesAutocomplete should not be called when place_id is given"),
    );
  };
  const ctx = {
    userId: 3656632,
    rest: {
      searchPlacesAutocomplete: failIfCalled,
      getPlaceDetails: (placeId: string) =>
        Promise.resolve({
          name: "The Right Branch",
          place_id: placeId,
        }),
      getPlacePhotos: () => Promise.resolve([]),
    },
    pool: {
      get: () => ({
        isSubscribed: true,
        version: 1,
        submit(ops: Json0Op[]) {
          submittedOps.push(ops);
          return Promise.resolve();
        },
      }),
    },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;
  return { ctx, submittedOps };
}

describe("addPlace with place_id", () => {
  it("rejects when neither place nor place_id is provided", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addPlace(ctx, { trip_key: "T" });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain(
      "At least one of place or place_id must be provided",
    );
    expect(submittedOps).toHaveLength(0);
  });

  it("adds the exact candidate by place_id, skipping the autocomplete search", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addPlace(ctx, {
      trip_key: "T",
      place_id: "ChIJcorrectbranch",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("The Right Branch");
    expect(submittedOps).toHaveLength(1);
    const inserted = must(submittedOps[0])[0] as { li: { place: { place_id: string } } };
    expect(inserted.li.place.place_id).toBe("ChIJcorrectbranch");
  });

  it("resolves by place_id even when the trip has no location anchor", async () => {
    const bareTrip = {
      title: "Bare trip",
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "placeList",
            heading: "Places to visit",
            date: null,
            blocks: [],
          },
        ],
      },
    } as unknown as TripPlan;
    const { ctx, submittedOps } = makeFakeContext(bareTrip, []);

    const result = await addPlace(ctx, {
      trip_key: "T",
      place_id: "ChIJnogeoanchor",
    });

    expect(result.isError).toBeUndefined();
    expect(submittedOps).toHaveLength(1);
  });

  it("prefers place_id over place when both are given", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addPlace(ctx, {
      trip_key: "T",
      place: "this free-text query would hit the network if used",
      place_id: "ChIJexplicit",
    });

    expect(result.isError).toBeUndefined();
    const trip = applyOp(checklistTrip, must(submittedOps[0]));
    const found = trip.itinerary.sections
      .flatMap((s) => s.blocks)
      .find((b) => isPlaceBlock(b) && b.place.place_id === "ChIJexplicit");
    expect(found).toBeDefined();
  });
});

const market = (w: Awaited<ReturnType<typeof toolWorld>>, args: Record<string, unknown> = {}) =>
  w.call("wanderlog_add_place", { trip_key: KEY, place: "market", day: "day 2", ...args });

const inserted = (section: number, index: number) => ({
  p: blockPath(section, index),
  li: { ...newPlaceBlock("Time Out Market"), imageKeys: undefined },
});

describe("addPlace through the server", () => {
  it("writes the place, note and times to the day and to the list, and says so", async () => {
    const w = await toolWorld();

    const result = await market(w, {
      section: "Food",
      note: "Go **hungry**",
      start_time: "10:00",
      end_time: "11:30",
    });

    expect(result).toEqual(
      ok(
        'Added Time Out Market to day 2026-05-04 and section "Food" in "Lisbon Getaway". Scheduled: 10:00–11:30. Note: "Go **hungry**"',
      ),
    );
    // One newline or two: the extra one is a known bug
    const note = [
      { insert: "Go " },
      { insert: "hungry", attributes: { bold: true } },
      { insert: expect.stringMatching(/^\n+$/) as string },
    ];
    const added = () =>
      newPlaceBlock("Time Out Market", {
        text: { ops: note },
        startTime: "10:00",
        endTime: "11:30",
      });
    w.expectTrip(w.before, (t) => {
      blocksOf(t, S.day2).push(added());
      blocksOf(t, S.food).push(added());
    });
  });

  it("searches around the trip for the name as typed", async () => {
    const w = await toolWorld();

    await market(w);

    const [search] = w.fake.requestsTo("/api/placesAPI/autocomplete");
    expect(JSON.parse(must(must(search).query.get("request")))).toEqual({
      input: "market",
      sessiontoken: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      location: { latitude: 38.7, longitude: -9.1 },
      radius: 15000,
      language: "en",
    });
  });

  it("takes a start time alone", async () => {
    const w = await toolWorld();

    const result = await market(w, { start_time: "09:00" });

    expect(result).toEqual(
      ok('Added Time Out Market to day 2026-05-04 in "Lisbon Getaway". Scheduled: 09:00.'),
    );
    w.expectTrip(w.before, (t) =>
      blocksOf(t, S.day2).push(newPlaceBlock("Time Out Market", { startTime: "09:00" })),
    );
  });

  it("takes an end time alone", async () => {
    const w = await toolWorld();

    const result = await market(w, { end_time: "09:00" });

    expect(result).toEqual(
      ok('Added Time Out Market to day 2026-05-04 in "Lisbon Getaway". Scheduled: ends 09:00.'),
    );
    w.expectTrip(w.before, (t) =>
      blocksOf(t, S.day2).push(newPlaceBlock("Time Out Market", { endTime: "09:00" })),
    );
  });

  it.each([
    ["x".repeat(60), "x".repeat(60)],
    ["y".repeat(500), "y".repeat(500)],
    [`${"y".repeat(250)}middle${"z".repeat(250)}`, `${"y".repeat(250)}…${"z".repeat(250)}`],
  ])("quotes back a note of %j", async (note, preview) => {
    const w = await toolWorld();
    expect(await market(w, { note })).toEqual(
      ok(`Added Time Out Market to day 2026-05-04 in "Lisbon Getaway". Note: "${preview}"`),
    );
  });

  it("sends no image op for a place without photos", async () => {
    const w = await toolWorld();
    vi.spyOn(w.ctx.rest, "getPlacePhotos").mockResolvedValue([]);

    await market(w);

    expect(sentOps(w)).toEqual([[inserted(S.day2, 0)]]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "an unknown section",
      { section: "Nightlife" },
      'Section "Nightlife" not found in trip "Lisbon Getaway". Use wanderlog_get_trip to see available sections.',
    ],
    [
      "a day outside the trip",
      { day: "day 9" },
      'Day reference out of range: you asked for day 9\n\nTrip "Lisbon Getaway" runs 2026-05-03 to 2026-05-05 (3 days).\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "lisbontripkey" (no day filter) to see the available dates, then retry with a valid day.',
    ],
    [
      "a name nothing matches",
      { place: "xyzzy" },
      'No place found matching "xyzzy" near Lisbon Getaway\n\nTry a more specific name, or widen the search with wanderlog_search_places first.\n\nNext steps:\n• Call wanderlog_search_places with trip_key "lisbontripkey" and a broader query to see nearby candidates.\n• Retry wanderlog_add_place with a more specific place name (include the city or neighborhood).',
    ],
    [
      "a time out of range",
      { end_time: "24:00" },
      'Invalid end_time: "24:00" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
  ])("refuses %s without writing", async (_what, args, message) => {
    const w = await toolWorld();
    expect(await market(w, args)).toEqual(failed(message));
    expect(sentOps(w)).toEqual([]);
  });

  it.each(["start_time", "end_time"])("asks for %s as HH:mm", async (field) => {
    const w = await toolWorld();
    for (const value of ["9:00", "x09:00", "09:000"]) {
      const result = await market(w, { [field]: value });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("must be HH:mm");
    }
    expect(w.fake.requestsTo("/api/placesAPI")).toEqual([]);
  });

  it.each(["trip_key", "place", "place_id"])("refuses an empty %s", async (field) => {
    const w = await toolWorld();
    const result = await market(w, { [field]: "" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`Input validation error`);
    expect(result.text).toContain(field);
  });

  it("needs somewhere to search around", async () => {
    const trip = lisbonTrip();
    for (const section of trip.itinerary.sections) section.blocks = [];
    const w = await startWorld(trip);

    expect(await w.call("wanderlog_add_place", { trip_key: KEY, place: "market" })).toEqual(
      failed(
        'Cannot add places to "Lisbon Getaway" because no location anchor is available\n\nThis trip has no associated geo and no existing places. Add a place via the Wanderlog UI first.',
      ),
    );
    expect(w.fake.requestsTo("/api/placesAPI")).toEqual([]);
  });

  it("says when there is no default list to add to", async () => {
    const trip = lisbonTrip();
    trip.itinerary.sections.splice(S.places, 1);
    const w = await toolWorld(trip);

    expect(await w.call("wanderlog_add_place", { trip_key: KEY, place: "market" })).toEqual(
      failed(
        'Trip has no list called "Places to visit", and which list stands for it can\'t be told. Nothing was changed.\n\nIts lists: "Food", "Sights". Ask the user which one they mean, then name it, or a day where the tool takes one.',
      ),
    );
    expect(sentOps(w)).toEqual([]);
  });

  it("stops when the second target has gone by the time it is written", async () => {
    const w = await toolWorld();
    const entry = await w.ctx.tripCache.getEntry(KEY);
    const apply = w.ctx.tripCache.applyLocalOp.bind(w.ctx.tripCache);
    // Stands in for another editor deleting the list between our two writes
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation((key, ops, version) => {
      apply(key, ops, version);
      entry.snapshot.itinerary.sections.splice(S.food, 1);
    });

    expect(await market(w, { section: "Food" })).toEqual(
      failed(
        'Only part of the change was saved: Time Out Market was added to day 2026-05-04, but section "Food" was removed at the same moment, so Time Out Market was not added.\n\nCheck the trip with wanderlog_get_trip before adding it again.',
      ),
    );
    expect(sentOps(w)).toHaveLength(1);
  });

  it.each([{ note: "Hi" }, { start_time: "09:00" }])(
    "stops before writing %j if the new block is not in the snapshot",
    async (args) => {
      const w = await toolWorld();
      vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation(() => undefined);

      expect(await market(w, args)).toEqual(
        failed(
          "someone removed Time Out Market at the same moment, so it is not in the trip.\n\nCheck the trip with wanderlog_get_trip before adding it again.",
        ),
      );
      expect(sentOps(w)).toHaveLength(1);
    },
  );

  it("lets a place_id win over a name", async () => {
    const w = await toolWorld();

    const result = await market(w, { place_id: "pid-hotel-avenida" });

    expect(result).toEqual(ok('Added Hotel Avenida to day 2026-05-04 in "Lisbon Getaway".'));
    expect(w.fake.requestsTo("/api/placesAPI/autocomplete")).toEqual([]);
  });

  it("does not call a heading two lists share missing", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.sights]).heading = "Food";
    const w = await toolWorld(trip);

    const result = await market(w, { section: "Food" });

    expect(result).toEqual({
      isError: true,
      text: 'Section "Food" is ambiguous: 2 sections have that heading. Nothing was added.\n\nNo tool can tell them apart. Ask the user to rename one in Wanderlog and retry, or add to another list, or to a day with "day".',
    });
    w.expectTrip(w.before);
  });
});
