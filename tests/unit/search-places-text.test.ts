import { describe, expect, it, vi } from "vitest";
import { WanderlogNetworkError } from "../../src/errors.ts";
import { isGenericQuery, searchPlaces } from "../../src/tools/search-places.ts";
import { RestClient, type TextSearchPlace } from "../../src/transport/rest.ts";
import type { PlaceSuggestion } from "../../src/types.ts";
import { reply, success, toolContext } from "../support/tool-context.ts";
import { LISBON, lisbonTrip } from "../support/trips.ts";

const named: PlaceSuggestion = { place_id: "a1", description: "Autocomplete Cafe" };
const found: TextSearchPlace = {
  placeId: "t1",
  name: "Slice House",
  formattedAddress: "1 Rua Nova, Lisbon",
};

function setup(autocomplete: PlaceSuggestion[] | Error, text: TextSearchPlace[] | Error) {
  const asked: [string, unknown][] = [];
  const answer = <T>(value: T | Error) =>
    value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  const { ctx } = toolContext(lisbonTrip(), {
    geos: [LISBON],
    rest: {
      searchPlacesAutocomplete: () => {
        asked.push(["autocomplete", null]);
        return answer(autocomplete);
      },
      searchPlacesByText: (request: unknown) => {
        asked.push(["text", request]);
        return answer(text);
      },
    },
  });
  const search = async (query: string, response_format: "concise" | "detailed" = "concise") =>
    reply(await searchPlaces(ctx, { trip_key: "T", query, response_format }));
  return { asked, search, kinds: () => asked.map(([kind]) => kind) };
}

const down = new WanderlogNetworkError("down");

describe("isGenericQuery", () => {
  it.each([
    "pizza",
    "Coffee",
    "restaurants",
    "ski rental",
    "sushi restaurant",
    "hiking trail",
    "coffee near the hotel",
    "best view in town",
    "Best view",
    "ski  rental",
    "beaches",
    "churches near me",
    "museum",
    "Park",
    "vegan restaurant",
    "ice cream",
    "zoo",
    "thai food",
    "  coffee ",
  ])("takes %s for a kind of place", (query) => {
    expect(isGenericQuery(query)).toBe(true);
  });

  it.each(["Coffee Lab", "Time Out Market", "Senso-ji", "Pizza Hut", "Esbar", ""])(
    "takes %s for a name",
    (query) => {
      expect(isGenericQuery(query)).toBe(false);
    },
  );
});

describe("search_places by text", () => {
  it("searches by text, around the trip, for a kind of place", async () => {
    const world = setup([named], [found]);

    expect(await world.search("pizza", "detailed")).toEqual(
      success("1. Slice House — 1 Rua Nova, Lisbon\n   place_id: t1"),
    );
    expect(world.asked).toEqual([
      ["text", { query: "pizza", latitude: 38.7, longitude: -9.1, radiusMeters: 15000 }],
    ]);
  });

  it("completes a name as before", async () => {
    const world = setup([named], [found]);

    expect(await world.search("Autocomplete Cafe Lisboa")).toEqual(success("1. Autocomplete Cafe"));
    expect(world.kinds()).toEqual(["autocomplete"]);
  });

  it("searches by text when completion finds no name", async () => {
    const world = setup([], [found]);

    expect((await world.search("Slice House")).text).toContain("Slice House");
    expect(world.kinds()).toEqual(["autocomplete", "text"]);
  });

  it.each([[[]], [down]])("completes a name where the text search gives %o", async (text) => {
    const world = setup([named], text);

    expect(await world.search("pizza")).toEqual(success("1. Autocomplete Cafe"));
    expect(world.kinds()).toEqual(["text", "autocomplete"]);
  });

  it("says the wider search failed when nothing else found anything", async () => {
    for (const query of ["pizza", "Slice House"]) {
      const result = await setup([], down).search(query);

      expect(result.isError).toBe(false);
      expect(result.text).toContain("The wider search failed");
    }
  });

  it("says when neither finds anything", async () => {
    expect((await setup([], []).search("pizza")).text).toContain('No results for "pizza"');
  });

  it("shows at most eight, with how far each is where no address is given", async () => {
    const places = Array.from({ length: 10 }, (_, i) => ({
      placeId: `p${String(i)}`,
      name: `P${String(i)}`,
      latitude: 38.7 + i * 0.01,
      longitude: -9.1,
    }));
    const lines = (await setup([], places).search("pizza")).text.split("\n");

    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe("1. P0 — 0.0 km from the trip's centre");
    expect(lines[1]).toBe("2. P1 — 1.1 km from the trip's centre");
  });
});

describe("a place with neither address nor position", () => {
  it("is named alone", async () => {
    const world = setup([], [{ placeId: "p", name: "Nowhere", latitude: 1 }]);

    expect(await world.search("pizza")).toEqual(success("1. Nowhere"));
  });
});

describe("the distance to a place", () => {
  it("is measured over the globe", async () => {
    const far = { placeId: "p", name: "Far", latitude: 48.7, longitude: 0.9 };

    expect(await setup([], [far]).search("pizza")).toEqual(
      success("1. Far — 1369.6 km from the trip's centre"),
    );
  });

  it("is left out with only a longitude", async () => {
    const half = { placeId: "p", name: "Half", longitude: 1 };

    expect(await setup([], [half]).search("pizza")).toEqual(success("1. Half"));
  });
});

describe("searchPlacesByText", () => {
  const ask = async (data: unknown) => {
    const urls: string[] = [];
    const client = new RestClient({
      cookieHeader: "c",
      baseUrl: "http://wanderlog.test",
      wsBaseUrl: "ws://wanderlog.test",
      userAgent: "wanderdog-test",
    });
    vi.stubGlobal("fetch", (url: unknown) => {
      urls.push(String(url));
      return Promise.resolve(new Response(JSON.stringify({ success: true, data })));
    });
    try {
      const result = await client.searchPlacesByText({
        query: "ski rental",
        latitude: 1,
        longitude: 2,
        radiusMeters: 3,
      });
      return { result, urls };
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it("sends the request the website sends, and keeps the places with an id and a name", async () => {
    const { result, urls } = await ask([
      null,
      { name: "No id" },
      { placeId: "", name: "Blank id" },
      { placeId: "x" },
      found,
    ]);

    expect(result).toEqual([found]);
    const url = new URL(urls[0] ?? "");
    expect(url.pathname).toBe("/api/placesAPI/searchPlaces");
    expect(JSON.parse(url.searchParams.get("request") ?? "")).toEqual({
      query: "ski rental",
      latitude: 1,
      longitude: 2,
      radiusMeters: 3,
    });
  });

  it("reads a reply without a list as nothing found", async () => {
    expect((await ask(undefined)).result).toEqual([]);
  });
});
