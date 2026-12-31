import { afterEach, describe, expect, it, vi } from "vitest";
import { WanderlogAuthError, WanderlogError, WanderlogNetworkError } from "../../src/errors.ts";
import { destinationGeo, rankGeos } from "../../src/resolvers/geo.ts";
import {
  findHotels,
  resolveGeo as hotelGeo,
  searchHotels,
  type SearchHotelsArgs,
} from "../../src/tools/search-hotels.ts";
import { findGuides, resolveGeo as guideGeo } from "../../src/tools/search-guides.ts";
import { createTrip } from "../../src/tools/create-trip.ts";
import { isGenericQuery, searchPlaces } from "../../src/tools/search-places.ts";
import type { AppContext } from "../../src/context.ts";
import type { LodgingOffer, LodgingSearchResponse } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { reply, success, toolContext } from "../support/tool-context.ts";
import { LISBON, lisbonTrip } from "../support/trips.ts";

const stay = { geo_id: 80, check_in: "2026-06-01", check_out: "2026-06-03" };
const BOUNDS: [number, number, number, number] = [1, 2, 3, 4];

const hotel = (
  name: string,
  rating?: number,
  ratingCount?: number,
  bookingUrl: string | null = "https://b.example",
): LodgingOffer => ({
  lodging: {
    id: { type: "google", lodgingId: name },
    name,
    location: { latitude: 1, longitude: 2 },
    ...(rating === undefined ? {} : { rating: { source: "google", value: rating } }),
    ...(ratingCount === undefined ? {} : { ratingCount }),
  },
  priceRate: { amount: 10, currencyCode: "USD", site: "google", bookingUrl },
});

function context(pages: (LodgingSearchResponse | Error)[], geos: object[] = []) {
  let asked = 0;
  return {
    userId: 1,
    config: {},
    rest: {
      getGeo: () => Promise.resolve({ id: 80, name: "Pattaya", bounds: BOUNDS }),
      geoAutocomplete: () => Promise.resolve(geos),
      searchLodgings: () => {
        const page = must(pages[Math.min(asked++, pages.length - 1)]);
        return page instanceof Error ? Promise.reject(page) : Promise.resolve(page);
      },
    },
  } as unknown as AppContext;
}

const done = (offers: LodgingOffer[]) => ({ isComplete: true, offers });

describe("the ratings sort and few reviews", () => {
  it("puts scores from under 20 reviews, or an unknown number, after the others", async () => {
    const found = await findHotels(
      context([
        done([
          hotel("One review", 5, 1),
          hotel("Unrated", undefined, 500),
          hotel("Nineteen", 4.95, 19),
          hotel("Uncounted", 4.99),
          hotel("Many", 4.9, 4000),
          hotel("Twenty", 4, 20),
        ]),
      ]),
      stay,
    );

    expect(found.offers.map((o) => o.name)).toEqual([
      "Many",
      "Twenty",
      "One review",
      "Uncounted",
      "Nineteen",
      "Unrated",
    ]);
  });
});

const geo = (id: number, name: string, popularity: number, more: object = {}) => ({
  id,
  name,
  popularity,
  latitude: 0,
  longitude: 0,
  bounds: BOUNDS,
  ...more,
});

const TAHOE = [
  geo(1, "Lake Tahoe (California)", 90, { countryName: "United States" }),
  geo(2, "South Lake Tahoe", 40, { stateName: "California", countryName: "United States" }),
];
const PARIS = [
  geo(1, "Paris", 5, { stateName: "Texas", countryName: "United States" }),
  geo(2, "Paris", 99, { countryName: "France" }),
];

describe("a destination followed by more than the geo says of itself", () => {
  it.each(["South Lake Tahoe, CA", "South Lake Tahoe, California, USA"])("reads %s", (wanted) => {
    expect(rankGeos(TAHOE, wanted)[0]?.id).toBe(2);
  });

  it("chooses between equal names by the rest", () => {
    expect(rankGeos(PARIS, "Paris, Texas, USA")[0]?.id).toBe(1);
    expect(rankGeos(PARIS, "Paris, TX")[0]?.id).toBe(1);
  });

  // The city's name has more to it, so only the state is named by the text before the comma
  it.each([
    ["Washington, DC", "Washington", "Washington D.C.", "District of Columbia"],
    ["New York, NY", "New York", "New York City", "New York"],
  ])("does not take the state for %s", (wanted, name, cityName, cityState) => {
    const more = { countryName: "United States" };
    const city = (popularity: number) =>
      geo(1, cityName, popularity, { stateName: cityState, ...more });
    const state = (popularity: number) => geo(2, name, popularity, { stateName: name, ...more });

    expect(rankGeos([state(5), city(99)], wanted)[0]?.id).toBe(1);
    expect(destinationGeo([city(5), state(99)], wanted)?.id).toBe(1);
  });

  it("leaves a geo with no state, or its own name for one, to popularity or order", () => {
    const found = [
      geo(1, "Washington", 5),
      geo(2, "Washington", 1, { stateName: "Washington" }),
      geo(3, "Washington", 9),
    ];

    expect(rankGeos(found, "Washington, DC")[0]?.id).toBe(3);
    expect(destinationGeo(found, "Washington, DC")?.id).toBe(1);
  });

  it("stays behind a whole exact name", () => {
    const found = [geo(1, "Paris", 99), geo(2, "Paris, TX", 1)];

    expect(rankGeos(found, "Paris, TX")[0]?.id).toBe(2);
  });

  it("is written to by Wanderlog's own order, unless one is named in full", () => {
    expect(destinationGeo(PARIS, "Paris, TX")?.id).toBe(1);
    expect(destinationGeo([...PARIS].reverse(), "Paris, TX")?.id).toBe(1);
    expect(destinationGeo(PARIS, "Paris, France")?.id).toBe(2);
    expect(destinationGeo(PARIS, "Paris")?.id).toBe(2);
    expect(destinationGeo(TAHOE, "South Lake Tahoe, CA")?.id).toBe(2);
    expect(destinationGeo(PARIS, "Somewhere")?.id).toBe(1);
    expect(destinationGeo(PARIS.slice(2), "Paris")).toBeUndefined();
  });

  it("prefers more of the rest, whatever order they came in", () => {
    expect(rankGeos([...PARIS].reverse(), "Paris, Texas, USA")[0]?.id).toBe(1);
  });

  it.each([
    ["Paris", {}],
    ["Paris, Texas", { stateName: "Texas" }],
    ["Paris, France", { countryName: "France" }],
    ["Paris", { name: "Paris (Lamar County)" }],
  ])("chooses by popularity among those %s names in full", (wanted, more) => {
    const found = [geo(1, "Paris", 1, more), geo(2, "Paris", 9, more), geo(3, "Lyon", 99)];

    expect(destinationGeo(found, wanted)?.id).toBe(2);
  });

  it("names a geo by its state on the chosen reply too", async () => {
    const ctx = context([done([])], PARIS.slice(0, 1));
    const state = { state: "Texas" };

    expect((await guideGeo(ctx, { destination: "Paris" })).geo).toMatchObject(state);
    expect(
      (await findHotels(ctx, { ...stay, geo_id: undefined, destination: "Paris" })).geo,
    ).toMatchObject(state);
  });

  it("reads the state of a geo given by id", async () => {
    const ctx = context([done([])]);
    ctx.rest.getGeo = () => Promise.resolve({ id: 80, name: "Paris", stateName: "Texas" });

    expect((await hotelGeo(ctx, { geo_id: 80 })).geo).toMatchObject({ state: "Texas" });
  });

  it.each([
    ["Paris, TX", 1],
    ["Paris, France", 2],
  ])("creates a trip for %s in geo %i", async (destination, id) => {
    const created: unknown[] = [];
    const { ctx } = toolContext(lisbonTrip(), {
      rest: {
        geoAutocomplete: () => Promise.resolve(PARIS),
        createTrip: (args: unknown) => {
          created.push(args);
          return Promise.resolve({ key: "k", viewKey: "v", id: 9, title: "T" });
        },
      },
    });

    await createTrip(ctx, { destination, start_date: "2027-01-01", end_date: "2027-01-02" });

    expect(created).toEqual([expect.objectContaining({ geoIds: [id] })]);
  });

  it("names each other match with its state", async () => {
    const text = reply(
      await searchHotels(context([done([])], PARIS), {
        ...stay,
        geo_id: undefined,
        destination: "Paris",
      }),
    ).text;

    expect(text).toContain("Paris, France (geo_id 2)");
    expect(text).toContain("Other matches for that name: Paris, Texas, United States (geo_id 1)");
    const guides = await guideGeo(context([], PARIS), { destination: "Paris" });
    expect(guides.alternative_geos[0]).toMatchObject({ state: "Texas" });
  });
});

describe("a rate without a booking link", () => {
  it.each([null, "", undefined])("is printed without one (%o)", async (url) => {
    const offer = hotel("Linkless", 4, 30);
    Object.assign(must(offer.priceRate), { bookingUrl: url });
    for (const response_format of ["concise", "detailed"] as const) {
      const result = reply(
        await searchHotels(context([done([offer])]), { ...stay, response_format }),
      );

      expect(result.isError).toBe(false);
      expect(result.text).toMatch(/google USD 10$/m);
    }
  });
});

describe("a later poll that fails", () => {
  const some = { isComplete: false, offers: [hotel("Kept", 4, 30)] };
  const later = async (error: Error, args: Partial<SearchHotelsArgs> = {}) => {
    vi.useFakeTimers();
    const result = searchHotels(context([some, error]), { ...stay, ...args });
    await vi.advanceTimersByTimeAsync(1_000);
    return reply(await result);
  };
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    new WanderlogError("server error 502", "upstream_error"),
    new WanderlogError("429", "rate_limited"),
    new WanderlogNetworkError("reset"),
    new WanderlogError("odd", "unexpected_status"),
    new WanderlogError("html", "parse_error"),
  ])("keeps what was found, as unfinished: $message", async (error) => {
    const result = await later(error);

    expect(result.isError).toBe(false);
    expect(result.text).toContain(
      "1 of 1 offer Wanderlog sent (Wanderlog had not finished searching",
    );
    expect(result.text).toContain("Kept");
  });

  it.each([new WanderlogAuthError(), new Error("a bug")])(
    "is reported: $message",
    async (error) => {
      expect((await later(error)).isError).toBe(true);
    },
  );

  it("is reported while finding the account's currency", async () => {
    const result = await later(new WanderlogError("429", "rate_limited"), { currency: "EUR" });

    expect(result.isError).toBe(true);
  });
});

describe("search_places when the text search fails", () => {
  const search = async (query: string, error: Error) => {
    const { ctx } = toolContext(lisbonTrip(), {
      geos: [LISBON],
      rest: {
        searchPlacesAutocomplete: () => Promise.resolve([]),
        searchPlacesByText: () => Promise.reject(error),
      },
    });
    return reply(await searchPlaces(ctx, { trip_key: "T", query }));
  };

  it.each(["pizza", "Slice House"])("says so beside no results for %s", async (query) => {
    expect(await search(query, new WanderlogNetworkError("down"))).toEqual(
      success(
        `No results for "${query}" near Lisbon Getaway. The wider search failed, so try again later or a fuller name.`,
      ),
    );
  });

  it.each([new WanderlogAuthError(), new WanderlogError("stop", "cancelled")])(
    "still reports $code",
    async (error) => {
      expect((await search("pizza", error)).isError).toBe(true);
    },
  );
});

describe("what is a kind of place", () => {
  it.each([
    "cafés",
    "bakeries",
    "Breweries",
    "swimming pool",
    "best coffee",
    "cheap eats",
    "coffee nearby",
    "museums in Lisbon",
    "nearby coffee",
    "bakery near me",
  ])("%s is", (query) => {
    expect(isGenericQuery(query)).toBe(true);
  });

  it.each([
    "Best Western Plus",
    "Near East Bakery",
    "Cheap Monday",
    "Nearby Cafe Lisboa",
    "Best",
    "Lost in Translation",
  ])("%s is not", (query) => {
    expect(isGenericQuery(query)).toBe(false);
  });
});

describe("hotel arguments", () => {
  it("refuses a price band that ends below its start", async () => {
    const result = reply(
      await searchHotels(context([done([])]), { ...stay, price_range: [300, 100] }),
    );

    expect(result).toMatchObject({
      isError: true,
      text: "price_range is [min, max]: 300 is more than 100.",
    });
  });

  it("takes a band of one price", async () => {
    const found = await findHotels(context([done([hotel("A")])]), {
      ...stay,
      price_range: [10, 10],
    });

    expect(found.total_results).toBe(1);
  });

  it("takes a blank property_name as no filter", async () => {
    const found = await findHotels(context([done([hotel("A")])]), {
      ...stay,
      property_name: "  ",
    });

    expect(found.total_results).toBe(1);
    expect(found.applied_filters).toEqual({});
  });
});

describe("the state of the geo the guides came with", () => {
  it("is carried", async () => {
    const ctx = {
      rest: {
        listGoodGuides: () => Promise.resolve([]),
        getGuidesForGeo: () =>
          Promise.resolve({
            geo: { id: 1, name: "Paris", stateName: "Texas" },
            guides: [],
          }),
      },
    } as unknown as AppContext;

    const found = await findGuides(ctx, { geo_id: 1 });

    expect(JSON.stringify(found)).toContain('"state":"Texas"');
  });
});
