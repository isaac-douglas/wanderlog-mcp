import { WanderlogAuthError, WanderlogError, WanderlogNetworkError } from "../../src/errors.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestSignal } from "../../src/cancellation.ts";
import { settlesAtOnce } from "../support/settles-at-once.ts";
import {
  aggregateFacets,
  buildSearchBody,
  pollSearch,
  projectOffer,
  findHotels,
  searchHotels,
  type SearchHotelsArgs,
} from "../../src/tools/search-hotels.ts";
import type { LodgingOffer, LodgingSearchResponse } from "../../src/types.ts";
import type { AppContext } from "../../src/context.ts";
import { must } from "../support/must.ts";
import { failure, reply, success } from "../support/tool-context.ts";

const GEO = {
  geo_id: 80,
  name: "Pattaya",
  country: "Thailand",
  bounds: [100.85, 12.77, 100.98, 13.0] as [number, number, number, number],
};

describe("buildSearchBody", () => {
  it("maps minimal args to the wire-format body", () => {
    const body = buildSearchBody(
      {
        check_in: "2026-06-01",
        check_out: "2026-06-03",
        destination: "Pattaya",
        adult_count: 2,
        room_count: 1,
        children_ages: [],
        sort_by: "ratings",
        limit: 10,
      },
      GEO,
    );
    expect(body.geoId).toBe(80);
    expect(body.bounds).toEqual([100.85, 12.77, 100.98, 13.0]);
    expect(body.startDate).toBe("2026-06-01");
    expect(body.endDate).toBe("2026-06-03");
    expect(body.adultCount).toBe(2);
    expect(body.roomCount).toBe(1);
    expect(body.childrenAges).toEqual([]);
    expect(body.sortBy).toBe("ratings");
    // sources is optional; the default lives in RestClient.searchLodgings,
    // so buildSearchBody may emit it as undefined or omit the key.
    expect(body.filters?.hotelOrVacationRental ?? "both").toBe("both");
  });

  it("passes through every filter when provided", () => {
    const body = buildSearchBody(
      {
        check_in: "2026-06-01",
        check_out: "2026-06-03",
        geo_id: 80,
        adult_count: 2,
        room_count: 1,
        children_ages: [4, 9],
        sort_by: "price_low_to_high",
        limit: 10,
        price_range: [50, 500],
        hotel_classes: [4, 5],
        min_guest_rating: 8,
        lodging_types: ["hotel"],
        accommodation_types: ["entire_place"],
        hotel_or_vacation_rental: "hotel",
        amenities: ["pool", "wifi"],
        min_beds_in_room: 2,
        property_name: "Hyatt",
        vacation_rental_amenities: ["kitchen"],
        sources: ["expedia"],
      },
      GEO,
    );
    expect(body.childrenAges).toEqual([4, 9]);
    expect(body.sortBy).toBe("lowestToHighest");
    expect(body.sources).toEqual(["expedia"]);
    expect(body.filters?.priceRange).toEqual({ minPrice: 50, maxPrice: 500 });
    expect(body.filters?.hotelClasses).toEqual([4, 5]);
    expect(body.filters?.minGuestRating).toBe(8);
    expect(body.filters?.propertyTypes?.lodgingTypes).toEqual(["hotel"]);
    expect(body.filters?.propertyTypes?.accommodationTypes).toEqual(["entire_place"]);
    expect(body.filters?.hotelOrVacationRental).toBe("hotel");
    expect(body.filters?.amenities).toEqual(["pool", "wifi"]);
    expect(body.filters?.minBedsInRoom).toBe(2);
    expect(body.filters?.propertyName).toBe("Hyatt");
    expect(body.filters?.vacationRentalFilters?.amenities).toEqual(["kitchen"]);
  });

  it("throws WanderlogValidationError if geo has no bounds", () => {
    expect(() =>
      buildSearchBody(
        {
          check_in: "2026-06-01",
          check_out: "2026-06-03",
          destination: "Pattaya",
        },
        { geo_id: 999, name: "Nowhere", country: null, bounds: null },
      ),
    ).toThrow(/no bounds/);
  });
});

function rate(amount: number, site: string, opts: { freeCancel?: boolean; member?: boolean } = {}) {
  return {
    amount,
    currencyCode: "INR",
    site,
    bookingUrl: `https://example.com/${site.toLowerCase()}`,
    hasFreeCancellation: opts.freeCancel ?? false,
    hasMemberDeal: opts.member ?? false,
  };
}

describe("projectOffer", () => {
  it("computes price_min/max from priceRates and points url at the cheapest", () => {
    const offer: LodgingOffer = {
      lodging: {
        id: { type: "google", lodgingId: "abc" },
        name: "Test Hotel",
        rating: { source: "Google", value: 8.5 },
        ratingCount: 200,
        location: { latitude: 12.93, longitude: 100.91 },
        images: [{ url: "u", thumbnailUrl: "thumb" }],
      },
      priceRates: [
        rate(9345, "Expedia", { freeCancel: true }),
        rate(8872, "Google"),
        rate(11048, "Booking.com"),
      ],
    };
    const projected = projectOffer(offer);
    expect(projected.price_min).toBe(8872);
    expect(projected.price_max).toBe(11048);
    expect(projected.currency).toBe("INR");
    expect(projected.url).toBe("https://example.com/google");
    expect(projected.thumbnail).toBe("thumb");
    expect(projected.rating).toBe(8.5);
    expect(projected.rating_count).toBe(200);
    expect(projected.location).toEqual({ lat: 12.93, lng: 100.91 });
    expect(projected.deals).toHaveLength(3);
    expect(projected.deals.map((d) => d.vendor)).toEqual(["Expedia", "Google", "Booking.com"]);
    expect(projected.deals[0]?.free_cancellation).toBe(true);
  });

  it("falls back to single priceRate when priceRates is missing", () => {
    const offer: LodgingOffer = {
      lodging: {
        id: { type: "google", lodgingId: "abc" },
        name: "Test Hotel",
        location: { latitude: 0, longitude: 0 },
      },
      priceRate: rate(5000, "Google"),
    };
    const projected = projectOffer(offer);
    expect(projected.price_min).toBe(5000);
    expect(projected.price_max).toBe(5000);
    expect(projected.deals).toHaveLength(1);
    expect(projected.url).toBe("https://example.com/google");
  });

  it("returns null for missing rating/rating_count/thumbnail", () => {
    const offer: LodgingOffer = {
      lodging: {
        id: { type: "google", lodgingId: "abc" },
        name: "Test Hotel",
        location: { latitude: 0, longitude: 0 },
      },
      priceRate: rate(5000, "Google"),
    };
    const projected = projectOffer(offer);
    expect(projected.rating).toBeNull();
    expect(projected.rating_count).toBeNull();
    expect(projected.thumbnail).toBeNull();
  });
});

function offerWith(args: {
  hotelClass?: number;
  amenities?: string[];
  lodgingType?: string;
  accommodationType?: string;
  rates: { amount: number; site: string }[];
}): LodgingOffer {
  return {
    lodging: {
      id: { type: "google", lodgingId: Math.random().toString() },
      name: "Test",
      location: { latitude: 0, longitude: 0 },
      ...(args.hotelClass === undefined ? {} : { hotelClass: args.hotelClass }),
      ...(args.amenities && {
        amenities: args.amenities.map((name) => ({ name, category: null })),
      }),
      ...(args.lodgingType === undefined ? {} : { lodgingType: args.lodgingType }),
      ...(args.accommodationType === undefined
        ? {}
        : { accommodationType: args.accommodationType }),
    },
    priceRates: args.rates.map((r) => ({
      amount: r.amount,
      currencyCode: "USD",
      site: r.site,
      bookingUrl: "u",
    })),
  };
}

describe("aggregateFacets", () => {
  it("counts hotel_classes, amenities, lodging_types, accommodation_types, sources", () => {
    const offers: LodgingOffer[] = [
      offerWith({
        hotelClass: 4,
        amenities: ["pool", "wifi"],
        lodgingType: "hotel",
        accommodationType: "entire_place",
        rates: [
          { amount: 100, site: "Google" },
          { amount: 110, site: "Expedia" },
        ],
      }),
      offerWith({
        hotelClass: 5,
        amenities: ["pool", "gym"],
        lodgingType: "hotel",
        accommodationType: "private_room",
        rates: [{ amount: 200, site: "Google" }],
      }),
      offerWith({
        hotelClass: 4,
        amenities: ["wifi"],
        lodgingType: "hostel",
        rates: [{ amount: 50, site: "Airbnb" }],
      }),
    ];
    const f = aggregateFacets(offers, "USD");
    expect(f.hotel_classes).toEqual({ "4": 2, "5": 1 });
    expect(f.amenities).toEqual({ pool: 2, wifi: 2, gym: 1 });
    expect(f.lodging_types).toEqual({ hotel: 2, hostel: 1 });
    expect(f.accommodation_types).toEqual({
      entire_place: 1,
      private_room: 1,
    });
    expect(f.sources).toEqual({ Google: 2, Expedia: 1, Airbnb: 1 });
  });

  it("computes 4 price quartile buckets over the price set", () => {
    const offers: LodgingOffer[] = Array.from({ length: 8 }, (_, i) =>
      offerWith({ rates: [{ amount: (i + 1) * 100, site: "Google" }] }),
    );
    const f = aggregateFacets(offers, "USD");
    expect(f.price_buckets).toHaveLength(4);
    expect(f.price_buckets[0]?.min).toBe(100);
    expect(f.price_buckets[3]?.max).toBeNull();
    const total = f.price_buckets.reduce((s, b) => s + b.count, 0);
    expect(total).toBe(8);
  });

  it("returns an empty/zero-valued facets shape for an empty offer list", () => {
    const f = aggregateFacets([], "USD");
    expect(f.hotel_classes).toEqual({});
    expect(f.amenities).toEqual({});
    expect(f.lodging_types).toEqual({});
    expect(f.accommodation_types).toEqual({});
    expect(f.sources).toEqual({});
    expect(f.price_buckets).toEqual([]);
  });
});

function fakeCtx(overrides: Partial<AppContext["rest"]> = {}): AppContext {
  return {
    rest: {
      geoAutocomplete: () => Promise.resolve([]),
      getGeo: () => {
        return Promise.reject(new Error("getGeo not stubbed"));
      },
      getTripWithResources: () => {
        return Promise.reject(new Error("getTripWithResources not stubbed"));
      },
      ...overrides,
    },
  } as unknown as AppContext;
}

describe("resolveGeo", () => {
  it("auto-picks the exact, then most popular, candidate and lists 2 alternatives", async () => {
    const { resolveGeo } = await import("../../src/tools/search-hotels.ts");
    const ctx = fakeCtx({
      geoAutocomplete: () =>
        Promise.resolve([
          { id: 1, name: "Pattaya", countryName: "USA", popularity: 5, latitude: 0, longitude: 0 },
          {
            id: 2,
            name: "Pattaya",
            countryName: "Thailand",
            popularity: 95,
            latitude: 0,
            longitude: 0,
            bounds: [1, 2, 3, 4] as [number, number, number, number],
          },
          {
            id: 3,
            name: "Pattaya Beach",
            countryName: "Thailand",
            popularity: 50,
            latitude: 0,
            longitude: 0,
          },
        ]),
    });
    const result = await resolveGeo(ctx, { destination: "Pattaya" });
    expect(result.geo.geo_id).toBe(2);
    expect(result.geo.country).toBe("Thailand");
    expect(result.geo.bounds).toEqual([1, 2, 3, 4]);
    expect(result.alternative_geos.map((g: { geo_id: number }) => g.geo_id)).toEqual([1, 3]);
  });

  it("throws destination_not_found when geoAutocomplete returns []", async () => {
    const { resolveGeo } = await import("../../src/tools/search-hotels.ts");
    const ctx = fakeCtx({ geoAutocomplete: () => Promise.resolve([]) });
    await expect(resolveGeo(ctx, { destination: "NowhereLand" })).rejects.toMatchObject({
      code: "destination_not_found",
    });
  });

  it("uses getGeo for explicit geo_id", async () => {
    const { resolveGeo } = await import("../../src/tools/search-hotels.ts");
    const ctx = fakeCtx({
      getGeo: (id: number) =>
        Promise.resolve({
          id,
          name: "Pattaya",
          countryName: "Thailand",
          bounds: [10, 20, 30, 40] as [number, number, number, number],
        }),
    });
    const result = await resolveGeo(ctx, { geo_id: 80 });
    expect(result.geo.geo_id).toBe(80);
    expect(result.geo.bounds).toEqual([10, 20, 30, 40]);
    expect(result.alternative_geos).toEqual([]);
  });
});

function makeOffer(name: string): LodgingOffer {
  return {
    lodging: {
      id: { type: "google", lodgingId: name },
      name,
      location: { latitude: 0, longitude: 0 },
    },
    priceRate: {
      amount: 100,
      currencyCode: "USD",
      site: "Google",
      bookingUrl: "u",
    },
  };
}

describe("pollSearch", () => {
  it("returns immediately when isComplete:true on first call", async () => {
    let calls = 0;
    const result = await pollSearch({
      fetchPage: () => {
        calls++;
        return Promise.resolve({
          isComplete: true,
          offers: [makeOffer("A")],
        });
      },
      maxRetries: 3,
      sleep: () => Promise.resolve(undefined),
    });
    expect(calls).toBe(1);
    expect(result.complete).toBe(true);
    expect(result.offers).toHaveLength(1);
  });

  it("polls up to maxRetries then returns complete:false", async () => {
    let calls = 0;
    const result = await pollSearch({
      fetchPage: () => {
        calls++;
        return Promise.resolve({
          isComplete: false,
          offers: [makeOffer("A")],
        });
      },
      maxRetries: 3,
      sleep: () => Promise.resolve(undefined),
    });
    expect(calls).toBe(4); // initial + 3 retries
    expect(result.complete).toBe(false);
  });
});

function handlerCtx(overrides: Partial<AppContext["rest"]> = {}): AppContext {
  return {
    config: {} as never,
    rest: {
      geoAutocomplete: () => Promise.resolve([]),
      getGeo: () => Promise.resolve({ id: 80, name: "Pattaya", bounds: [1, 2, 3, 4] }),
      getTripWithResources: () =>
        Promise.resolve({
          tripPlan: {} as never,
          geos: [],
        }),
      searchLodgings: () => Promise.resolve({ isComplete: true, offers: [] }),
      setCurrencyPreference: () => Promise.resolve(undefined),
      ...overrides,
    },
  } as unknown as AppContext;
}

describe("searchHotels (handler)", () => {
  it("rejects when no destination mode is set", async () => {
    const res = await searchHotels(handlerCtx(), {
      check_in: "2026-06-01",
      check_out: "2026-06-03",
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/exactly one of/i);
  });

  it("rejects when more than one mode is set", async () => {
    const res = await searchHotels(handlerCtx(), {
      destination: "Pattaya",
      geo_id: 80,
      check_in: "2026-06-01",
      check_out: "2026-06-03",
    });
    expect(res.isError).toBe(true);
  });

  it("rejects when check_out <= check_in", async () => {
    const res = await searchHotels(handlerCtx(), {
      destination: "Pattaya",
      check_in: "2026-06-03",
      check_out: "2026-06-01",
    });
    expect(res.isError).toBe(true);
  });

  it("finds offers, geo, and facets for a successful search", async () => {
    const offer: LodgingOffer = {
      lodging: {
        id: { type: "google", lodgingId: "x" },
        name: "Hotel Pattaya",
        rating: { source: "Google", value: 9 },
        ratingCount: 100,
        location: { latitude: 12.93, longitude: 100.91 },
        amenities: [{ name: "pool", category: null }],
        hotelClass: 4,
        lodgingType: "hotel",
      },
      priceRates: [
        { amount: 5000, currencyCode: "INR", site: "Google", bookingUrl: "g" },
        { amount: 5500, currencyCode: "INR", site: "Expedia", bookingUrl: "e" },
      ],
    };
    const ctx = handlerCtx({
      geoAutocomplete: () =>
        Promise.resolve([
          {
            id: 80,
            name: "Pattaya",
            countryName: "Thailand",
            popularity: 90,
            latitude: 0,
            longitude: 0,
            bounds: [1, 2, 3, 4],
          },
        ]),
      searchLodgings: () => Promise.resolve({ isComplete: true, offers: [offer] }),
    });
    const parsed = await findHotels(ctx, {
      destination: "Pattaya",
      check_in: "2026-06-01",
      check_out: "2026-06-03",
      limit: 5,
    });
    expect(parsed.geo.geo_id).toBe(80);
    expect(parsed.offers).toHaveLength(1);
    expect(must(parsed.offers[0]).name).toBe("Hotel Pattaya");
    expect(parsed.total_results).toBe(1);
    expect(parsed.returned).toBe(1);
    expect(parsed.available_filters.amenities["pool"]).toBe(1);
    expect(parsed.complete).toBe(true);
    // No currency requested => response is labelled with the offers' own currency.
    expect(parsed.currency).toBe("INR");
  });

  it("slices to limit and reports total_results from the full set", async () => {
    const offers: LodgingOffer[] = Array.from({ length: 25 }, (_, i) => ({
      lodging: {
        id: { type: "google", lodgingId: String(i) },
        name: `Hotel ${String(i)}`,
        location: { latitude: 0, longitude: 0 },
      },
      priceRate: {
        amount: 100 + i,
        currencyCode: "USD",
        site: "Google",
        bookingUrl: "u",
      },
    }));
    const ctx = handlerCtx({
      getGeo: () =>
        Promise.resolve({
          id: 80,
          name: "Pattaya",
          bounds: [1, 2, 3, 4] as [number, number, number, number],
        }),
      searchLodgings: () => Promise.resolve({ isComplete: true, offers }),
    });
    const parsed = await findHotels(ctx, {
      geo_id: 80,
      check_in: "2026-06-01",
      check_out: "2026-06-03",
      limit: 5,
    });

    expect(parsed.total_results).toBe(25);
    expect(parsed.returned).toBe(5);
    expect(parsed.offers).toHaveLength(5);
  });

  it("sets the session currency before searching", async () => {
    const calls: string[] = [];
    const ctx = handlerCtx({
      getGeo: () =>
        Promise.resolve({
          id: 80,
          name: "Pattaya",
          bounds: [1, 2, 3, 4] as [number, number, number, number],
        }),
      setCurrencyPreference: (c: string) => {
        calls.push(c);
        return Promise.resolve();
      },
      searchLodgings: () =>
        Promise.resolve({
          isComplete: true,
          offers: [
            {
              lodging: {
                id: { type: "google", lodgingId: "u" },
                name: "Unpriced",
                location: { latitude: 0, longitude: 0 },
              },
            },
          ],
        }),
    });
    await searchHotels(ctx, {
      geo_id: 80,
      check_in: "2026-06-01",
      check_out: "2026-06-03",
      currency: "ARS",
    });
    expect(calls).toEqual(["ARS"]);
  });

  it("does not mutate the shared session currency when no currency is passed", async () => {
    const calls: string[] = [];
    const ctx = handlerCtx({
      getGeo: () =>
        Promise.resolve({
          id: 80,
          name: "Pattaya",
          bounds: [1, 2, 3, 4] as [number, number, number, number],
        }),
      setCurrencyPreference: (c: string) => {
        calls.push(c);
        return Promise.resolve();
      },
    });
    const parsed = await findHotels(ctx, {
      geo_id: 80,
      check_in: "2026-06-01",
      check_out: "2026-06-03",
    });
    // No explicit currency => never touch the global session preference.
    expect(calls).toEqual([]);

    // With no offers and no config default, the response label falls back to USD.
    expect(parsed.currency).toBe("USD");
  });

  it("labels the response from the offers' currency when none is requested", async () => {
    const calls: string[] = [];
    const ctx = handlerCtx({
      getGeo: () =>
        Promise.resolve({
          id: 80,
          name: "Pattaya",
          bounds: [1, 2, 3, 4] as [number, number, number, number],
        }),
      setCurrencyPreference: (c: string) => {
        calls.push(c);
        return Promise.resolve();
      },
      searchLodgings: () =>
        Promise.resolve({
          isComplete: true,
          offers: [
            {
              lodging: {
                id: { type: "google", lodgingId: "x" },
                name: "Hotel Pattaya",
                location: { latitude: 0, longitude: 0 },
              },
              priceRate: {
                amount: 5000,
                currencyCode: "THB",
                site: "Google",
                bookingUrl: "u",
              },
            },
          ],
        }),
    });
    const parsed = await findHotels(ctx, {
      geo_id: 80,
      check_in: "2026-06-01",
      check_out: "2026-06-03",
    });
    expect(calls).toEqual([]);

    expect(parsed.currency).toBe("THB");
  });

  it("response_format='detailed' surfaces amenities and metadata; 'concise' (default) omits them", async () => {
    const offer: LodgingOffer = {
      lodging: {
        id: { type: "google", lodgingId: "x" },
        name: "Hotel Pattaya",
        location: { latitude: 0, longitude: 0 },
        amenities: [
          { name: "pool", category: "outdoor" },
          { name: "wifi", category: null },
        ],
        hotelClass: 5,
        lodgingType: "hotel",
        accommodationType: "entire_place",
        images: [{ url: "u", thumbnailUrl: "thumb" }],
      },
      priceRate: {
        amount: 100,
        currencyCode: "USD",
        site: "Google",
        bookingUrl: "u",
      },
    };
    const ctx = handlerCtx({
      getGeo: () =>
        Promise.resolve({
          id: 80,
          name: "Pattaya",
          bounds: [1, 2, 3, 4] as [number, number, number, number],
        }),
      searchLodgings: () => Promise.resolve({ isComplete: true, offers: [offer] }),
    });

    const stay = { geo_id: 80, check_in: "2026-06-01", check_out: "2026-06-03" };
    const lines = async (format?: "detailed") =>
      reply(await searchHotels(ctx, { ...stay, response_format: format })).text.split("\n");
    const detail = [
      "   5-star · hotel · entire_place",
      "   Amenities: pool, wifi",
      "   Photo: thumb",
    ];

    const detailed = await lines("detailed");
    const concise = await lines();

    expect(detailed).toEqual(expect.arrayContaining(detail));
    expect(concise).toEqual([
      ...detailed.slice(0, 4),
      "1. Hotel Pattaya · at 0,0 · Google USD 100: u",
      ...detailed.slice(4 + detail.length + 2),
    ]);
  });
});

const STAY = { check_in: "2026-06-01", check_out: "2026-06-03" };
const BOUNDS: [number, number, number, number] = [1, 2, 3, 4];

/** The request for a search with no options. */
const PLAIN_BODY = {
  geoId: 80,
  bounds: BOUNDS,
  startDate: "2026-06-01",
  endDate: "2026-06-03",
  adultCount: 2,
  roomCount: 1,
  childrenAges: [],
  sortBy: "ratings",
  sources: undefined,
  filters: {
    priceRange: null,
    hotelClasses: null,
    minGuestRating: null,
    propertyTypes: { lodgingTypes: null, accommodationTypes: null },
    hotelOrVacationRental: "both",
    amenities: null,
    minBedsInRoom: null,
    propertyName: "",
    vacationRentalFilters: { amenities: [] },
  },
};

const bare = (name: string, extra: Partial<LodgingOffer> = {}): LodgingOffer => ({
  lodging: {
    id: { type: "google", lodgingId: name },
    name,
    location: { latitude: 1, longitude: 2 },
  },
  ...extra,
});

/** A handler context that records what the hotel search was asked. */
function searching(pages: { isComplete: boolean; offers: LodgingOffer[] }[] = []) {
  const bodies: unknown[] = [];
  const ctx = handlerCtx({
    searchLodgings: (body) => {
      bodies.push(body);
      return Promise.resolve(
        pages[Math.min(bodies.length, pages.length) - 1] ?? { isComplete: true, offers: [] },
      );
    },
  });
  return { ctx, bodies };
}

describe("search_hotels request and reply", () => {
  it("fills in every default in the request", () => {
    expect(
      buildSearchBody(
        { ...STAY, geo_id: 80 },
        { geo_id: 80, name: "Pattaya", country: null, bounds: BOUNDS },
      ),
    ).toEqual(PLAIN_BODY);
  });

  it("sends the defaults and reports an empty result in full", async () => {
    const { ctx, bodies } = searching();

    const result = await findHotels(ctx, { geo_id: 80, ...STAY });

    expect(bodies).toEqual([PLAIN_BODY]);
    expect(result).toStrictEqual({
      geo: { geo_id: 80, name: "Pattaya", country: null, bounds: BOUNDS },
      alternative_geos: [],
      currency: "USD",
      complete: true,
      total_results: 0,
      found_results: 0,
      returned: 0,
      applied_filters: {},
      passed_filters: {},
      unknown_scale_left_out: 0,
      band_sent: false,
      other_currency: 0,
      available_filters: {
        hotel_classes: {},
        amenities: {},
        lodging_types: {},
        accommodation_types: {},
        sources: {},
        price_buckets: [],
      },
      offers: [],
    });
  });

  it("returns ten offers unless told otherwise", async () => {
    const offers = Array.from({ length: 11 }, (_, i) => makeOffer(String(i)));
    const { ctx } = searching([{ isComplete: true, offers }]);

    const result = await findHotels(ctx, { geo_id: 80, ...STAY });

    expect(result).toMatchObject({
      total_results: 11,
      returned: 10,
    });
  });

  it("echoes every filter it was given", async () => {
    const filters = {
      price_range: [50, 500] as [number, number],
      hotel_classes: [4],
      min_guest_rating: 0,
      lodging_types: ["hotel"],
      accommodation_types: ["entire_place"],
      hotel_or_vacation_rental: "rental" as const,
      amenities: ["pool"],
      min_beds_in_room: 2,
      property_name: "Hyatt",
      vacation_rental_amenities: ["kitchen"],
      sources: ["expedia"],
    };
    const { ctx } = searching();

    const result = await findHotels(ctx, { geo_id: 80, ...STAY, ...filters });

    const { price_range, hotel_classes, min_guest_rating, property_name, ...passed } = filters;
    expect(result.applied_filters).toStrictEqual({
      price_range,
      min_guest_rating,
      property_name,
      hotel_classes,
    });
    expect(result.passed_filters).toStrictEqual(passed);
  });

  it("leaves an empty property name out of the applied filters", async () => {
    const { ctx } = searching();

    const result = await findHotels(ctx, { geo_id: 80, ...STAY, property_name: "" });

    expect(result.applied_filters).toEqual({});
  });

  it("labels an empty result with the configured currency", async () => {
    const { ctx } = searching();
    Object.assign(ctx.config, { defaultCurrency: "CHF" });

    const result = await findHotels(ctx, { geo_id: 80, ...STAY });

    expect(result.currency).toBe("CHF");
  });

  it("asks again after 800 ms while the search is incomplete", async () => {
    vi.useFakeTimers();
    const { ctx, bodies } = searching([
      { isComplete: false, offers: [] },
      { isComplete: true, offers: [] },
    ]);

    const done = searchHotels(ctx, { geo_id: 80, ...STAY });
    await vi.advanceTimersByTimeAsync(799);
    expect(bodies).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(bodies).toHaveLength(2);
    vi.useRealTimers();
  });

  it.each([
    [
      "both destination and geo_id",
      { destination: "Pattaya", geo_id: 80, ...STAY },
      "Pass exactly one of destination or geo_id.",
    ],
    [
      "a same-day stay",
      { geo_id: 80, check_in: "2026-06-01", check_out: "2026-06-01" },
      "check_out (2026-06-01) must be after check_in (2026-06-01)",
    ],
    [
      "an unknown destination",
      { destination: "Atlantis", ...STAY },
      'No geo found matching "Atlantis"\n\nTry a more specific name (include the country) or pass an explicit geo_id from a prior search.\n\nNext steps:\n• Retry wanderlog_search_hotels with a more specific destination string (include the country or region).',
    ],
  ])("refuses %s", async (_case, args, message) => {
    const { ctx, bodies } = searching();

    expect(reply(await searchHotels(ctx, args))).toEqual(failure(message));
    expect(bodies).toEqual([]);
  });

  it("refuses a geo with no map bounds", async () => {
    const ctx = handlerCtx({
      getGeo: () => Promise.resolve({ id: 7, name: "Nowhere", countryName: "Atlantis" }),
    });

    expect(reply(await searchHotels(ctx, { geo_id: 7, ...STAY }))).toEqual(
      failure("Geo 7 (Nowhere) has no bounds; cannot search lodgings."),
    );
  });
});

describe("resolveGeo shape", () => {
  it("keeps each candidate's country and bounds, and treats no popularity as least", async () => {
    const { resolveGeo } = await import("../../src/tools/search-hotels.ts");
    const at = { latitude: 0, longitude: 0 };
    const ctx = fakeCtx({
      geoAutocomplete: () =>
        Promise.resolve([
          { id: 1, name: "Obscure", ...at },
          { id: 2, name: "Top", popularity: 9, ...at },
          { id: 3, name: "Second", popularity: 5, countryName: "Laos", bounds: BOUNDS, ...at },
          { id: 4, name: "Also obscure", ...at },
        ]),
    });

    expect(await resolveGeo(ctx, { destination: "x" })).toEqual({
      geo: { geo_id: 2, name: "Top", country: null, bounds: null },
      alternative_geos: [
        { geo_id: 3, name: "Second", country: "Laos", bounds: BOUNDS },
        { geo_id: 1, name: "Obscure", country: null, bounds: null },
      ],
    });
  });

  it("reads country and bounds from an explicit geo", async () => {
    const { resolveGeo } = await import("../../src/tools/search-hotels.ts");
    const ctx = fakeCtx({
      getGeo: () =>
        Promise.resolve({ id: 80, name: "Pattaya", countryName: "Thailand", bounds: BOUNDS }),
    });

    expect((await resolveGeo(ctx, { geo_id: 80 })).geo).toEqual({
      geo_id: 80,
      name: "Pattaya",
      country: "Thailand",
      bounds: BOUNDS,
    });
  });
});

describe("offer projection edges", () => {
  it("defaults the missing parts of a deal and a property", () => {
    const priceRate = { amount: 10, currencyCode: "USD", site: "Google", bookingUrl: "u" };
    const offer = bare("x", { priceRates: [], priceRate });
    offer.lodging.images = [];

    expect(projectOffer(offer)).toStrictEqual({
      name: "x",
      url: "u",
      rating: null,
      rating_scale: null,
      score: null,
      rating_count: null,
      price_min: 10,
      price_max: 10,
      currency: "USD",
      location: { lat: 1, lng: 2 },
      thumbnail: null,
      deals: [
        {
          vendor: "Google",
          price: 10,
          currency: "USD",
          per: null,
          total: null,
          discount: 0,
          url: "u",
          free_cancellation: false,
          member_deal: false,
        },
      ],
      amenities: [],
      hotel_class: null,
      lodging_type: null,
      accommodation_type: null,
    });
    expect(aggregateFacets([offer], "USD").sources).toEqual({ Google: 1 });
  });

  it("links the first of two equally cheap deals", () => {
    const offer = bare("x", { priceRates: [rate(10, "First"), rate(10, "Second")] });

    expect(projectOffer(offer).url).toBe("https://example.com/first");
  });

  it.each([
    ["no rate field", bare("h1")],
    ["an empty rate list", bare("h1", { priceRates: [] })],
  ])("keeps an offer with %s, without a price", (_case, offer) => {
    expect(projectOffer(offer)).toMatchObject({
      name: "h1",
      price_min: null,
      price_max: null,
      url: "",
      currency: "",
      deals: [],
    });
  });

  it("compares prices only within one currency", () => {
    const offer = bare("x", {
      priceRates: [
        { ...rate(900, "First"), currencyCode: "THB" },
        { ...rate(30, "Second"), currencyCode: "USD" },
      ],
    });

    expect(projectOffer(offer)).toMatchObject({
      url: "https://example.com/first",
      currency: "THB",
      price_min: 900,
      price_max: 900,
    });
  });
});

describe("facets", () => {
  it("counts nothing for a property that reports nothing", () => {
    expect(aggregateFacets([bare("x")], "USD")).toEqual({
      hotel_classes: {},
      amenities: {},
      lodging_types: {},
      accommodation_types: {},
      sources: {},
      price_buckets: [],
    });
  });
});

describe("price buckets", () => {
  const priced = (amounts: number[]) =>
    amounts.map((amount) => bare(String(amount), { priceRates: [rate(amount, "Google")] }));

  it("splits unsorted prices at the quartiles", () => {
    // Offers with no price must not take up places in the ranking
    const f = aggregateFacets(
      [bare("none"), ...priced([80, 10, 50, 30, 70, 20, 60, 40]), bare("none either")],
      "INR",
    );

    expect(f.price_buckets).toEqual([
      { min: 10, max: 30, count: 2 },
      { min: 30, max: 50, count: 2 },
      { min: 50, max: 70, count: 2 },
      { min: 70, max: null, count: 2 },
    ]);
  });

  it("buckets only the offers that have a price, taken from either rate field", () => {
    const f = aggregateFacets(
      [bare("none"), bare("single", { priceRates: [], priceRate: rate(40, "Google") })],
      "INR",
    );

    expect(f.sources).toEqual({ Google: 1 });
    expect(f.price_buckets).toEqual([
      { min: 40, max: 40, count: 0 },
      { min: 40, max: 40, count: 0 },
      { min: 40, max: 40, count: 0 },
      { min: 40, max: null, count: 1 },
    ]);
  });

  it("leaves an offer whose amount arrives as null out of the buckets", () => {
    const wire = JSON.parse(
      '{"amount":null,"currencyCode":"USD","site":"G","bookingUrl":"u"}',
    ) as ReturnType<typeof rate>;

    expect(aggregateFacets([bare("x", { priceRate: wire })], "USD").price_buckets).toEqual([]);
  });
});

describe("pollSearch waits", () => {
  const poll = async (maxRetries: number) => {
    const waits: number[] = [];
    let calls = 0;
    const result = await pollSearch({
      fetchPage: () => {
        calls++;
        return Promise.resolve({ isComplete: false, offers: [makeOffer(String(calls))] });
      },
      maxRetries,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    return { result, waits, calls };
  };

  it("waits between attempts but not after the last, and returns the latest page", async () => {
    const { result, waits, calls } = await poll(3);

    expect(calls).toBe(4);
    expect(waits).toEqual([800, 800, 800]);
    expect(result).toEqual({ offers: [makeOffer("4")], complete: false });
  });

  it("returns nothing when no attempt is allowed", async () => {
    const { result, calls } = await poll(-1);

    expect(calls).toBe(0);
    expect(result).toEqual({ offers: [], complete: false });
  });
});

describe("search_hotels as the assistant reads it", () => {
  const lodging = (name: string, extra: object = {}) => ({
    id: { type: "google" as const, lodgingId: name },
    name,
    location: { latitude: 1.5, longitude: 2 },
    ...extra,
  });
  const offers: LodgingOffer[] = [
    {
      lodging: lodging("Sea\n2. View", {
        rating: { source: "Google", value: 4.5 },
        ratingCount: 1,
        hotelClass: 4,
        lodgingType: "hotel",
        amenities: [{ name: "pool", category: null }],
      }),
      priceRates: [
        { amount: 120, currencyCode: "EUR", site: "kayak", bookingUrl: "https://k" },
        {
          amount: 100,
          currencyCode: "EUR",
          site: "expedia",
          bookingUrl: "https://e",
          hasFreeCancellation: true,
          hasMemberDeal: true,
        },
      ],
    },
    {
      lodging: lodging("Plain"),
      priceRate: { amount: 300, currencyCode: "EUR", site: "google", bookingUrl: "https://g" },
    },
  ];
  const ctx = (extra: Partial<AppContext["rest"]> = {}) =>
    handlerCtx({
      geoAutocomplete: () =>
        Promise.resolve([
          {
            id: 80,
            name: "Pattaya",
            countryName: "Thailand",
            popularity: 9,
            latitude: 0,
            longitude: 0,
            bounds: [1, 2, 3, 4],
          },
          { id: 81, name: "Pattaya Bay", latitude: 0, longitude: 0 },
          { id: 82, name: "Pattani", latitude: 0, longitude: 0 },
        ]),
      searchLodgings: () => Promise.resolve({ isComplete: true, offers }),
      setCurrencyPreference: () => Promise.resolve(),
      ...extra,
    });
  const ARGS = { destination: "Pattaya", ...STAY };
  const SET =
    "This search set the currency preference of your Wanderlog login to EUR. It was not put back.";

  it("lays out offers, cheapest vendor first, and the filters that would narrow them", async () => {
    const result = reply(
      await searchHotels(ctx(), {
        ...ARGS,
        hotel_classes: [4, 5],
        min_guest_rating: 0,
        limit: 5,
      }),
    );

    expect(result).toEqual(
      success(
        [
          "Pattaya, Thailand (geo_id 80) · 2026-06-01 → 2026-06-03",
          "1 of 1 offer matching the filters, of the 2 Wanderlog sent",
          "Other matches for that name: Pattaya Bay (geo_id 81); Pattani (geo_id 82)",
          "Filters applied: min_guest_rating 0; hotel_classes 4, 5",
          "Taxes not stated unless a total says before taxes.",
          "",
          "1. Sea 2. View · rated 4.5/5 (1 review) · at 1.5,2 · expedia EUR 100 (free cancellation, member deal): https://e · +1 other vendor (detailed lists all)",
          "",
          "Filters for these results (offers with each):",
          "  hotel_classes: 4 (1)",
          "  amenities: pool (1)",
          "  lodging_types: hotel (1)",
          "  sources: kayak (1), expedia (1)",
          "  price_range, in EUR: 100 or more (1)",
        ].join("\n"),
      ),
    );
  });

  it("lists every vendor, cheapest first, when detailed", async () => {
    const result = reply(await searchHotels(ctx(), { ...ARGS, response_format: "detailed" }));

    expect(result.text).toContain(
      [
        "1. Sea 2. View · rated 4.5/5 (1 review) · at 1.5,2",
        "   4-star · hotel",
        "   Amenities: pool",
        "   - expedia EUR 100 (free cancellation, member deal): https://e",
        "   - kayak EUR 120: https://k",
      ].join("\n"),
    );
  });

  it("adds no detail lines for a property Wanderlog tells nothing more about", async () => {
    const plain = ctx({
      searchLodgings: () => Promise.resolve({ isComplete: true, offers: offers.slice(1) }),
    });

    const result = reply(
      await searchHotels(plain, { ...ARGS, currency: "EUR", response_format: "detailed" }),
    );

    expect(result.text.split("\n\n")[1]).toBe(
      "1. Plain · at 1.5,2\n   - google EUR 300: https://g",
    );
  });

  it("finds hotels in a currency for a caller that asks to hear nothing of it", async () => {
    const found = await findHotels(ctx(), { ...ARGS, currency: "EUR" });

    expect(found.currency).toBe("EUR");
  });

  it("labels a price that arrives without a currency with the configured one", async () => {
    const unlabelled = ctx({
      searchLodgings: () =>
        Promise.resolve({
          isComplete: true,
          offers: [
            {
              lodging: lodging("Bare"),
              priceRate: { amount: 7, currencyCode: "", site: "google", bookingUrl: "https://g" },
            },
          ],
        }),
    });
    Object.assign(unlabelled.config, { defaultCurrency: "chf" });

    const result = reply(await searchHotels(unlabelled, ARGS));

    expect(result.text).toContain("· google CHF 7: https://g");
    expect(result.text).toContain("price_range, in CHF: 7 or more (1)");
  });

  it("says when the search had not finished, and leaves empty parts out", async () => {
    vi.useFakeTimers();
    const unfinished = ctx({
      searchLodgings: () => Promise.resolve({ isComplete: false, offers: [] }),
    });

    const done = searchHotels(unfinished, { ...ARGS, currency: "EUR" });
    await vi.runAllTimersAsync();

    expect(reply(await done)).toEqual(
      success(
        [
          "Pattaya, Thailand (geo_id 80) · 2026-06-01 → 2026-06-03",
          "0 of 0 offers Wanderlog sent (Wanderlog had not finished searching: asking again may find more)",
          "Other matches for that name: Pattaya Bay (geo_id 81); Pattani (geo_id 82)",
          "",
          SET,
        ].join("\n"),
      ),
    );
    vi.useRealTimers();
  });

  const nothing = () =>
    Promise.resolve({ isComplete: true, offers: [{ lodging: lodging("Unpriced") }] });

  it("says the currency was set even when the search then fails", async () => {
    let calls = 0;
    const failing = ctx({
      searchLodgings: () =>
        ++calls === 1 ? nothing() : Promise.reject(new Error("socket hang up")),
    });

    expect(reply(await searchHotels(failing, { ...ARGS, currency: "EUR" }))).toEqual(
      failure(`Unexpected error: socket hang up\n\n${SET}`),
    );
  });

  it.each([
    ["refused it", new WanderlogError("Wanderlog refused it", "refused")],
    ["turned it away unread", new WanderlogError("Slow down", "rate_limited")],
    ["wants a new login", new WanderlogAuthError()],
  ])("claims no change when Wanderlog %s", async (_how, error) => {
    const refused = ctx({
      searchLodgings: nothing,
      setCurrencyPreference: () => Promise.reject(error),
    });

    expect(reply(await searchHotels(refused, { ...ARGS, currency: "EUR" }))).toEqual(
      failure(error.toUserMessage()),
    );
  });

  const MAYBE =
    "The currency preference of your Wanderlog login may have been changed to EUR: Wanderlog did not confirm it, and it is not put back.";

  it.each([
    ["the reply never came", new WanderlogNetworkError("timed out")],
    ["its server failed", new WanderlogError("500", "upstream_error")],
    ["something unforeseen broke", new Error("socket hang up")],
  ])("says the currency may have changed when %s", async (_how, error) => {
    const failing = ctx({
      searchLodgings: nothing,
      setCurrencyPreference: () => Promise.reject(error),
    });

    const result = reply(await searchHotels(failing, { ...ARGS, currency: "EUR" }));

    expect(result.isError).toBe(true);
    expect(result.text.endsWith(`\n\n${MAYBE}`)).toBe(true);
  });

  const mixed: LodgingOffer[] = [
    {
      lodging: lodging("Mixed"),
      priceRates: [
        { amount: 900, currencyCode: "THB", site: "kayak", bookingUrl: "https://k" },
        { amount: 30, currencyCode: "USD", site: "expedia", bookingUrl: "https://e" },
      ],
    },
    { lodging: lodging("Unpriced") },
    {
      lodging: lodging("Half"),
      priceRates: [
        { amount: null as never, currencyCode: "USD", site: "google", bookingUrl: "https://g" },
        { amount: 5, currencyCode: "USD", site: "kayak", bookingUrl: "https://k2" },
      ],
    },
  ];

  it("shows each price in its own currency, unsorted unless they compare", async () => {
    const searched = ctx({
      searchLodgings: () => Promise.resolve({ isComplete: true, offers: mixed }),
    });

    const result = reply(await searchHotels(searched, { ...ARGS, response_format: "detailed" }));

    expect(result.text.split("\n\n").slice(1, 4)).toEqual([
      "1. Mixed · at 1.5,2\n   - kayak THB 900: https://k\n   - expedia USD 30: https://e",
      "2. Unpriced · at 1.5,2\n   no price",
      "3. Half · at 1.5,2\n   - google no price: https://g\n   - kayak USD 5: https://k2",
    ]);
    // Buckets hold one currency's prices, never a mix
    expect(result.text).toContain("price_range, in THB: 900 or more (1)");
  });

  it("keeps everything Wanderlog's partners wrote to its own line", async () => {
    const odd = "a\nb";
    const said: LodgingOffer[] = [
      {
        lodging: lodging(odd, {
          lodgingType: odd,
          accommodationType: odd,
          amenities: [{ name: odd, category: null }],
          images: [{ url: "u", thumbnailUrl: odd }],
        }),
        priceRate: { amount: 1, currencyCode: odd, site: odd, bookingUrl: odd },
      },
    ];
    const searched = ctx({
      geoAutocomplete: () =>
        Promise.resolve([
          { id: 1, name: odd, countryName: odd, latitude: 0, longitude: 0, bounds: [1, 2, 3, 4] },
          { id: 2, name: odd, latitude: 0, longitude: 0 },
        ]),
      searchLodgings: () => Promise.resolve({ isComplete: true, offers: said }),
    });

    const result = reply(await searchHotels(searched, { ...ARGS, response_format: "detailed" }));

    expect(result.text).not.toMatch(/^b/m);
    expect(result.text).toContain("   - a b a b 1: a b");
  });

  it.each(["rupees", "U$D"])(
    "refuses a default currency of %j before searching",
    async (configured) => {
      const searched = ctx({
        geoAutocomplete: () => Promise.reject(new Error("should not be asked")),
      });
      Object.assign(searched.config, { defaultCurrency: configured });

      expect(reply(await searchHotels(searched, ARGS))).toEqual(
        failure(
          `WANDERLOG_DEFAULT_CURRENCY is "${configured}", which is not a three-letter currency code\n\nCorrect that setting.`,
        ),
      );
    },
  );

  it("does not mind that setting when a currency is passed", async () => {
    const searched = ctx();
    Object.assign(searched.config, { defaultCurrency: "rupees" });

    expect(reply(await searchHotels(searched, { ...ARGS, currency: "EUR" })).isError).toBe(false);
  });
});

describe("search_hotels in a currency the account is not set to", () => {
  const ARGS = { geo_id: 80, ...STAY };
  const offer = (currencyCode: string | undefined, i: number): LodgingOffer => ({
    lodging: {
      id: { type: "google", lodgingId: String(i) },
      name: `Hotel ${String(i)}`,
      location: { latitude: 0, longitude: 0 },
    },
    ...(currencyCode !== undefined && {
      priceRate: { amount: 10, currencyCode, site: "google", bookingUrl: "u" },
    }),
  });
  /** A finished search with one offer per currency; undefined is an offer with no price. */
  const priced = (...currencies: (string | undefined)[]): LodgingSearchResponse => ({
    isComplete: true,
    offers: currencies.map(offer),
  });
  const unfinished = (page: LodgingSearchResponse) => ({ ...page, isComplete: false });

  interface Options {
    preference?: string;
    userId?: number;
    /** Answers instead of the account's preference; undefined leaves it to that. */
    search?: (n: number) => Promise<LodgingSearchResponse> | undefined;
    /** Fails the nth change of preference, after it took effect when `took` says so. */
    set?: (n: number) => Error | undefined;
    took?: boolean;
    log?: string[];
  }

  /** An account whose hotel prices come in its saved preference, as live. */
  function account(options: Options = {}) {
    const log = options.log ?? [];
    const state = { preference: options.preference ?? "USD" };
    const bodies: Parameters<AppContext["rest"]["searchLodgings"]>[0][] = [];
    const limits: (number | undefined)[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    let searches = 0;
    let sets = 0;
    const ctx = fakeCtx({
      getGeo: () => Promise.resolve({ id: 80, name: "Pattaya", bounds: [1, 2, 3, 4] }),
      searchLodgings: async (body) => {
        const n = ++searches;
        bodies.push(body);
        log.push(`search in ${state.preference}`);
        await Promise.resolve();
        return options.search?.(n) ?? priced(state.preference, state.preference);
      },
      setCurrencyPreference: async (currency: string, limit?: number) => {
        const n = ++sets;
        limits.push(limit);
        signals.push(requestSignal.getStore());
        log.push(`set ${currency}`);
        await Promise.resolve();
        const error = options.set?.(n);
        if (!error || options.took) state.preference = currency;
        if (error) throw error;
      },
    });
    Object.assign(ctx, { config: {}, userId: options.userId ?? 1 });
    return { ctx, log, state, bodies, limits, signals };
  }

  /** A search that stays unanswered until the call's signal stops it, as RestClient's does. */
  const hangs = () =>
    new Promise<never>((_resolve, reject) => {
      must(requestSignal.getStore()).addEventListener("abort", () => {
        reject(new WanderlogError("the request was cancelled", "cancelled"));
      });
    });

  const SWITCHED = ["search in USD", "set GBP", "search in GBP", "set USD"];
  const KEPT = ["search in USD", "set GBP", "search in GBP"];
  const lost = () => new WanderlogError("500", "upstream_error");
  const no = () => new WanderlogError("Wanderlog refused it", "refused");
  const LOGIN = "currency preference of your Wanderlog login";
  const SET = `This search set the ${LOGIN} to GBP. It was not put back.`;

  async function searched(ctx: AppContext, args: Partial<SearchHotelsArgs> = {}) {
    const done = searchHotels(ctx, { ...ARGS, currency: "GBP", ...args });
    await vi.runAllTimersAsync();
    return reply(await done);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["USD", "usd"])("changes nothing when the prices already come in %s", async (asked) => {
    const { ctx, log } = account();

    const result = await searched(ctx, { currency: asked });

    expect(log).toEqual(["search in USD"]);
    expect(result.text).toContain("google USD 10");
    expect(result.text).not.toContain("preference");
  });

  it("switches for the search and sets the old currency back, saying nothing", async () => {
    const { ctx, log, state, limits } = account();

    const result = await searched(ctx, { currency: "gbp" });

    expect(log).toEqual(SWITCHED);
    expect(state.preference).toBe("USD");
    expect(result.text).toContain("google GBP 10");
    expect(result.text).not.toContain("preference");
    expect(result.text).not.toContain("Not every price");
    expect(limits).toEqual([5_000, 3_000]);
  });

  it("sets it back when the search fails", async () => {
    const { ctx, log } = account({
      search: (n) => (n === 2 ? Promise.reject(new Error("socket hang up")) : undefined),
    });

    const result = await searched(ctx);

    expect(log).toEqual(SWITCHED);
    expect(result).toEqual(failure("Unexpected error: socket hang up"));
  });

  it("sets it back when the call is cancelled, outside the cancelled signal", async () => {
    const call = new AbortController();
    const { ctx, log, signals } = account({
      search: (n) => {
        if (n !== 2) return undefined;
        const stopped = hangs();
        call.abort();
        return stopped;
      },
    });

    const result = await requestSignal.run(call.signal, () => searched(ctx));

    expect(log).toEqual(SWITCHED);
    expect(signals[1]).toBeUndefined();
    // Not passed off as the deadline
    expect(result).toEqual(failure("the request was cancelled"));
  });

  it("warns that an unanswered switch may still land, although it was set back", async () => {
    const { ctx, log, state } = account({ set: (n) => (n === 1 ? lost() : undefined), took: true });

    const result = await searched(ctx);

    expect(log).toEqual(["search in USD", "set GBP", "set USD"]);
    expect(state.preference).toBe("USD");
    expect(result).toEqual(
      failure(
        `${lost().toUserMessage()}\n\nWanderlog did not confirm the change of the ${LOGIN} to GBP. It was set back to USD, but the unanswered change to GBP may still take effect.`,
      ),
    );
  });

  it.each(["auth_expired", "refused", "not_found", "rate_limited", "cancelled"])(
    "leaves it alone when the switch failed as %s, which changes nothing",
    async (code) => {
      const error = new WanderlogError("turned away", code);
      const { ctx, log } = account({ set: () => error });

      const result = await searched(ctx);

      expect(log).toEqual(["search in USD", "set GBP"]);
      expect(result).toEqual(failure(error.toUserMessage()));
    },
  );

  it("tries the way back again after 500 ms and then 1 s", async () => {
    const { ctx, log, state } = account({ set: (n) => (n === 2 || n === 3 ? lost() : undefined) });

    const done = searchHotels(ctx, { ...ARGS, currency: "GBP" });
    await vi.advanceTimersByTimeAsync(499);
    expect(log).toEqual(SWITCHED);
    await vi.advanceTimersByTimeAsync(1);
    expect(log).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(999);
    expect(log).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1);
    const result = reply(await done);

    expect(log).toEqual([...SWITCHED, "set USD", "set USD"]);
    expect(state.preference).toBe("USD");
    expect(result.text).not.toContain("preference");
  });

  it.each([
    [
      "every try was refused",
      () => no(),
      `The ${LOGIN} is now GBP and was USD: it was switched for this search and could not be set back.`,
    ],
    [
      "no try was answered",
      () => lost(),
      `The ${LOGIN} may still be GBP; it was USD, and Wanderlog did not confirm setting it back.`,
    ],
  ])("says what is left when %s", async (_case, error, note) => {
    const { ctx, log } = account({ set: (n) => (n > 1 ? error() : undefined) });

    const result = await searched(ctx);

    expect(log).toEqual([...SWITCHED, "set USD", "set USD"]);
    expect(result.isError).toBe(false);
    expect(result.text.endsWith(`\n\n${note}`)).toBe(true);
    expect(console.error).toHaveBeenCalledWith(
      "[wanderdog] the currency preference could not be set back from GBP to USD",
    );
  });

  it("claims nothing when one try among refusals went unanswered", async () => {
    const { ctx } = account({ set: (n) => (n === 1 ? undefined : n === 2 ? lost() : no()) });

    expect((await searched(ctx)).text).toContain("may still be GBP");
  });

  it("says so after a failed search too", async () => {
    const { ctx } = account({
      set: (n) => (n > 1 ? no() : undefined),
      search: (n) => (n === 2 ? Promise.reject(new Error("socket hang up")) : undefined),
    });

    const result = await searched(ctx);

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/socket hang up\n\nThe .* is now GBP and was USD/);
  });

  it("does not claim the switch when neither it nor the way back was answered", async () => {
    const { ctx } = account({ set: () => lost() });

    const result = await searched(ctx);

    expect(result.text).toBe(
      `${lost().toUserMessage()}\n\nThe ${LOGIN} may now be GBP; it was USD, and could not be set back.`,
    );
  });

  it.each([
    ["no price was shown", priced(undefined, undefined)],
    ["only one offer showed a price", priced("USD", undefined)],
    ["prices came in several currencies", priced("USD", "USD", "THB")],
    ["the currency shown is no code", priced("US$", "US$")],
    ["the currency shown only starts as a code", priced("USDT", "USDT")],
    ["the currency shown only ends as a code", priced("xUSD", "xUSD")],
  ])("keeps the new currency when %s", async (_case, first) => {
    const { ctx, log } = account({
      search: (n) => (n === 1 ? Promise.resolve(first) : undefined),
    });

    const result = await searched(ctx);

    expect(log).toEqual(KEPT);
    expect(result.text).toContain(SET);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("logs a currency it could not set back in a call that was cancelled", async () => {
    const call = new AbortController();
    const { ctx, log } = account({
      search: (n) => {
        if (n === 1) return Promise.resolve(priced(undefined));
        const stopped = hangs();
        call.abort();
        return stopped;
      },
    });

    await requestSignal.run(call.signal, () => searched(ctx));

    expect(log).toEqual(KEPT);
    expect(console.error).toHaveBeenCalledWith(
      "[wanderdog] a stopped hotel search left the currency preference set to GBP",
    );
  });

  it("takes a finished search with no offers as the result, and changes nothing", async () => {
    const { ctx, log } = account({ search: () => Promise.resolve(priced()) });

    const result = await searched(ctx, { price_range: [1, 2] });

    expect(log).toEqual(["search in USD"]);
    expect(result.text).toContain("0 of 0 offers");
    expect(result.text).not.toContain("preference");
  });

  it("reads the search to its end before going by its prices", async () => {
    // One price of the first page, then a second currency: it cannot be told
    const { ctx, log } = account({
      search: (n) => {
        if (n === 1) return Promise.resolve(unfinished(priced("USD", "USD")));
        return n === 2 ? Promise.resolve(priced("USD", "THB")) : undefined;
      },
    });

    await searched(ctx, { limit: 1 });

    expect(log).toEqual(["search in USD", "search in USD", "set GBP", "search in GBP"]);
  });

  it("does not go by a search that never finishes", async () => {
    const { ctx, log } = account({
      search: (n) => (n <= 11 ? Promise.resolve(unfinished(priced("USD", "USD"))) : undefined),
    });

    await searched(ctx);

    expect(log).toEqual([...Array<string>(11).fill("search in USD"), "set GBP", "search in GBP"]);
  });

  it("goes by the prices, not by a rate that shows none", async () => {
    const rate = must(offer("USD", 0).priceRate);
    const unpriced = { ...rate, amount: null as never, currencyCode: "THB" };
    const { ctx, log } = account({
      search: (n) =>
        n === 1
          ? Promise.resolve({
              isComplete: true,
              offers: [{ ...offer("USD", 0), priceRates: [unpriced, rate] }, offer("USD", 1)],
            })
          : undefined,
    });

    await searched(ctx);

    expect(log).toEqual(SWITCHED);
  });

  it("says when the prices did not come in the wanted currency after all", async () => {
    const { ctx } = account({
      search: (n) => (n === 2 ? Promise.resolve(priced("GBP", "THB")) : undefined),
    });

    const result = await searched(ctx);

    expect(result.text).toContain(
      `\n\nNot every price here is in GBP: another program may have changed the ${LOGIN} during the search.`,
    );
  });

  it.each<[string, Options]>([
    ["the old currency can't be told", { search: (n) => (n === 1 ? nothingPriced() : undefined) }],
    ["the way back fails", { set: (n) => (n > 1 ? lost() : undefined) }],
  ])("searches for a caller that asks to hear nothing, when %s", async (_case, options) => {
    const { ctx } = account(options);

    const done = findHotels(ctx, { ...ARGS, currency: "GBP" });
    await vi.runAllTimersAsync();

    expect((await done).currency).toBe("GBP");
  });
  const nothingPriced = () => Promise.resolve(priced(undefined));

  it("sends the price band only once the currency is known to fit", async () => {
    const { ctx, bodies, log } = account();

    await searched(ctx, { currency: "USD", price_range: [1, 2] });

    expect(log).toEqual(["search in USD", "search in USD"]);
    expect(bodies.map((b) => b.filters?.priceRange)).toEqual([null, { minPrice: 1, maxPrice: 2 }]);
  });

  const LATE =
    "The hotel search did not finish within 40 s\n\nWanderlog is slow just now: try the same search again.";

  const UNCHANGED =
    "The hotel search did not finish within 40 s\n\nNothing was changed. Try again, or leave out currency to see prices in the saved one.";

  it.each<[string, number, string[], string]>([
    ["before anything was changed", 1, ["search in USD"], UNCHANGED],
    ["after switching, and sets it back", 2, SWITCHED, LATE],
  ])("gives up after 40 s %s", async (_case, hung, calls, message) => {
    const { ctx, log } = account({ search: (n) => (n === hung ? hangs() : undefined) });

    const done = searchHotels(ctx, { ...ARGS, currency: "GBP" });
    await vi.advanceTimersByTimeAsync(39_999);
    expect(log).toHaveLength(calls.length === 1 ? 1 : 3);
    await vi.advanceTimersByTimeAsync(1);
    // The pause before the first try at setting back, which is 0 ms
    await vi.advanceTimersByTimeAsync(1);

    await settlesAtOnce(expect(done.then(reply)).resolves.toEqual(failure(message)));
    expect(log).toEqual(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("names a search that ran out of time a timeout", async () => {
    const { ctx } = account({ search: () => hangs() });

    const done = expect(findHotels(ctx, ARGS)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(40_000);

    await settlesAtOnce(done);
  });

  it("logs that an unanswered switch may still land when the call was cancelled", async () => {
    const call = new AbortController();
    const { ctx, log } = account({
      set: (n) => {
        if (n !== 1) return undefined;
        call.abort();
        return lost();
      },
    });

    await requestSignal.run(call.signal, () => searched(ctx));

    expect(log).toEqual(["search in USD", "set GBP", "set USD"]);
    expect(console.error).toHaveBeenCalledWith(
      "[wanderdog] a stopped hotel search set the currency preference back to USD, but its unanswered change to GBP may still take effect",
    );
  });

  it("logs nothing about an unanswered switch whose reply arrives", async () => {
    const { ctx } = account({ set: (n) => (n === 1 ? lost() : undefined) });

    await searched(ctx);

    expect(console.error).not.toHaveBeenCalled();
  });

  /** Unfinished pages, then silence until the deadline; the first `before` searches answer. */
  const slowAfter = (before: number) => (n: number) => {
    if (n <= before) return undefined;
    return n === before + 1 ? Promise.resolve(unfinished(priced("XTS", "XTS"))) : hangs();
  };

  it.each<[string, Partial<SearchHotelsArgs>, number, string[]]>([
    ["without a currency", { currency: undefined }, 0, ["search in USD", "search in USD"]],
    [
      "in another currency",
      {},
      1,
      ["search in USD", "set GBP", "search in GBP", "search in GBP", "set USD"],
    ],
  ])("returns what it has after 40 s of a search %s", async (_case, args, before, calls) => {
    const { ctx, log } = account({ search: slowAfter(before) });

    const done = searchHotels(ctx, { ...ARGS, currency: "GBP", ...args });
    await vi.advanceTimersByTimeAsync(40_000);
    await vi.advanceTimersByTimeAsync(1);
    const result = reply(await done);

    expect(result.isError).toBe(false);
    expect(result.text).toContain(
      "2 of 2 offers Wanderlog sent (Wanderlog had not finished searching",
    );
    expect(log).toEqual(calls);
  });

  it("does not return part of a search that was cancelled", async () => {
    const call = new AbortController();
    const { ctx } = account({
      search: (n) => {
        if (n === 1) return Promise.resolve(unfinished(priced("USD")));
        const stopped = hangs();
        call.abort();
        return stopped;
      },
    });

    const result = await requestSignal.run(call.signal, () =>
      searched(ctx, { currency: undefined }),
    );

    expect(result).toEqual(failure("the request was cancelled"));
  });

  it("says nothing was changed when the time runs out finding the old currency", async () => {
    const { ctx, log } = account({
      search: (n) => (n === 1 ? Promise.resolve(unfinished(priced("USD", "USD"))) : hangs()),
    });

    const done = searchHotels(ctx, { ...ARGS, currency: "GBP" });
    await vi.advanceTimersByTimeAsync(40_000);

    await settlesAtOnce(expect(done.then(reply)).resolves.toEqual(failure(UNCHANGED)));
    expect(log).toEqual(["search in USD", "search in USD"]);
  });

  it("reports another failure of the search for the old currency as it is", async () => {
    const { ctx } = account({ search: () => Promise.reject(new Error("socket hang up")) });

    expect(await searched(ctx)).toEqual(failure("Unexpected error: socket hang up"));
  });

  const forever =
    (...currencies: (string | undefined)[]) =>
    (n: number) =>
      n <= 11 ? Promise.resolve(unfinished(priced(...currencies))) : undefined;

  it.each([
    ["a switch", undefined, SET],
    [
      "an unanswered switch",
      () => lost(),
      `The ${LOGIN} may have been changed to GBP: Wanderlog did not confirm it, and it is not put back.`,
    ],
  ])("says what prices came in before %s it cannot undo", async (_case, error, note) => {
    const { ctx } = account({ search: forever("USD"), set: () => error?.() });

    expect((await searched(ctx)).text).toContain(
      `${note} The first search never finished; its prices were in USD before.`,
    );
  });

  it.each([
    ["in the wanted currency", ["GBP", "GBP"]],
    ["in several", ["USD", "THB"]],
    ["without a price", [undefined]],
    ["in no real code", ["US$"]],
  ])(
    "names no earlier currency when an unfinished search's prices are %s",
    async (_case, codes) => {
      const { ctx } = account({ search: forever(...codes) });

      const result = await searched(ctx);

      expect(result.text).toContain(SET);
      expect(result.text).not.toContain("never finished");
    },
  );

  it("leaves no timer behind a search that finished", async () => {
    const { ctx } = account();

    await settlesAtOnce(searchHotels(ctx, ARGS));

    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets searches that may switch take turns, so none sets back another's choice", async () => {
    const log: string[] = [];
    const { ctx } = account({ log });

    const done = Promise.all([
      searchHotels(ctx, { ...ARGS, currency: "GBP" }),
      searchHotels(ctx, { ...ARGS, currency: "EUR" }),
      searchHotels(ctx, ARGS),
    ]);
    await vi.runAllTimersAsync();
    await done;

    expect(log).toEqual([
      ...SWITCHED,
      "search in USD",
      "set EUR",
      "search in EUR",
      "set USD",
      "search in USD",
    ]);
  });

  /** An account whose next search waits until `release`. */
  function held(options: Options) {
    let release = (): void => undefined;
    const held = account({
      ...options,
      search: (n) =>
        n === 1
          ? new Promise((_resolve, reject) => {
              release = () => {
                reject(new Error("socket hang up"));
              };
            })
          : undefined,
    });
    return {
      ...held,
      release: () => {
        release();
      },
    };
  }

  it("runs searches that set nothing together, and a switch only after all of them", async () => {
    const log: string[] = [];
    const first = held({ log, userId: 4 });
    const second = held({ log, userId: 4 });

    const one = searchHotels(first.ctx, ARGS);
    const two = searchHotels(second.ctx, ARGS);
    await settlesAtOnce(searchHotels(account({ log, userId: 4 }).ctx, ARGS));
    const switching = searchHotels(account({ log, userId: 4 }).ctx, {
      ...ARGS,
      currency: "GBP",
    });
    second.release();
    await settlesAtOnce(two);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toHaveLength(3);
    first.release();
    await settlesAtOnce(one);
    await settlesAtOnce(switching);

    expect(log.slice(3)).toEqual(SWITCHED);
  });

  it("holds others of the account until a switch is over, even a failed one", async () => {
    const log: string[] = [];
    const first = held({ log, userId: 5 });

    const switching = searchHotels(first.ctx, { ...ARGS, currency: "GBP" });
    const next = searchHotels(account({ log, userId: 5, preference: "THB" }).ctx, ARGS);
    await settlesAtOnce(searchHotels(account({ log, userId: 6 }).ctx, ARGS));
    expect(log).toEqual(["search in USD", "search in USD"]);
    first.release();
    await settlesAtOnce(switching);
    await settlesAtOnce(next);

    expect(log).toEqual(["search in USD", "search in USD", "search in THB"]);
  });
});
