import { describe, expect, it } from "vitest";
import { searchPlaces } from "../../src/tools/search-places.ts";
import type { PlaceSuggestion, TripPlan } from "../../src/types.ts";
import { failure, placeSearch, reply, success, toolContext } from "../support/tool-context.ts";
import { LISBON, lisbonTrip } from "../support/trips.ts";

const suggestion = (i: number): PlaceSuggestion => ({
  place_id: `p${String(i)}`,
  description: `Full ${String(i)}`,
  structured_formatting: { main_text: `Name ${String(i)}`, secondary_text: `Street ${String(i)}` },
});

function setup(found: PlaceSuggestion[], trip: TripPlan = lisbonTrip(), geos = [LISBON]) {
  const asked: Record<string, unknown>[] = [];
  const { ctx } = toolContext(trip, {
    geos,
    rest: {
      searchPlacesAutocomplete: (request: Record<string, unknown>) => {
        asked.push(request);
        return Promise.resolve(found);
      },
      searchPlacesByText: () => Promise.resolve([]),
    },
  });
  return { ctx, asked };
}

const bare = { place_id: "x", description: "Only a description" } as PlaceSuggestion;
const mainOnly = {
  place_id: "y",
  description: "d",
  structured_formatting: { main_text: "Main only" },
} as PlaceSuggestion;

/** A trip with nothing placed on a map. */
function unplaced(): TripPlan {
  const trip = lisbonTrip();
  for (const section of trip.itinerary.sections) section.blocks = [];
  return trip;
}

describe("search_places", () => {
  it("searches around the trip with a fresh session token", async () => {
    const world = setup([suggestion(1)]);

    await searchPlaces(world.ctx, { trip_key: "T", query: "Cafe" });
    await searchPlaces(world.ctx, { trip_key: "T", query: "Cafe" });

    const request = {
      input: "Cafe",
      sessionToken: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      location: { latitude: 38.7, longitude: -9.1 },
      radius: 15000,
    };
    expect(world.asked).toEqual([request, request]);
    expect(world.asked[0]?.["sessionToken"]).not.toBe(world.asked[1]?.["sessionToken"]);
  });

  it("makes the one search request and looks no place up", async () => {
    const { rest, requests } = placeSearch({ found: [{ name: "Cafe", place_id: "c1" }] });
    const { ctx } = toolContext(lisbonTrip(), { geos: [LISBON], rest });

    const result = await searchPlaces(ctx, { trip_key: "T", query: "Cafe" });

    expect(reply(result).isError).toBe(false);
    expect(requests.map(([kind]) => kind)).toEqual(["search"]);
  });

  it("falls back to the trip's destination", async () => {
    const world = setup([suggestion(1)], unplaced());

    await searchPlaces(world.ctx, { trip_key: "T", query: "Cafe" });

    expect(world.asked[0]?.["location"]).toEqual({ latitude: 38.72, longitude: -9.14 });
  });

  it.each([
    ["concise", "1. Name 1 — Street 1\n2. Only a description\n3. Main only"],
    [
      "detailed",
      "1. Name 1 — Street 1\n   place_id: p1\n2. Only a description\n   place_id: x\n3. Main only\n   place_id: y",
    ],
  ] as const)("lists results in %s form", async (response_format, text) => {
    const world = setup([suggestion(1), bare, mainOnly]);

    const result = await searchPlaces(world.ctx, {
      trip_key: "T",
      query: "q",
      response_format,
    });

    expect(reply(result)).toEqual(success(text));
  });

  it("lists at most eight, concisely by default", async () => {
    const world = setup(Array.from({ length: 9 }, (_, i) => suggestion(i + 1)));

    const result = await searchPlaces(world.ctx, { trip_key: "T", query: "q" });

    expect(reply(result)).toEqual(
      success(
        Array.from(
          { length: 8 },
          (_, i) => `${String(i + 1)}. Name ${String(i + 1)} — Street ${String(i + 1)}`,
        ).join("\n"),
      ),
    );
  });

  it("says when nothing matched", async () => {
    const world = setup([]);

    const result = await searchPlaces(world.ctx, { trip_key: "T", query: "yak" });

    expect(reply(result)).toEqual(
      success('No results for "yak" near Lisbon Getaway. Try broadening the query.'),
    );
  });

  it("refuses a trip with no location at all", async () => {
    const world = setup([], unplaced(), []);

    const result = await searchPlaces(world.ctx, { trip_key: "T", query: "q" });

    expect(reply(result)).toEqual(
      failure(
        "Cannot determine trip location\n\nThis trip has no associated geo and no existing places.",
      ),
    );
    expect(world.asked).toEqual([]);
  });
});
