import { describe, expect, it } from "vitest";
import {
  aggregateFacets,
  buildSearchBody,
  projectOffer,
  findHotels,
  searchHotels,
  type SearchHotelsArgs,
} from "../../src/tools/search-hotels.ts";
import { ratingOf } from "../../src/tools/hotel-results.ts";
import type { LodgingInfo, LodgingOffer, LodgingPriceRate } from "../../src/types.ts";
import type { AppContext } from "../../src/context.ts";
import { must } from "../support/must.ts";
import { reply } from "../support/tool-context.ts";

const GEO = { id: 80, name: "Pattaya", bounds: [1, 2, 3, 4] as [number, number, number, number] };
const stay = { geo_id: 80, check_in: "2026-06-01", check_out: "2026-06-03" };

const rate = (amount: number, more: Partial<LodgingPriceRate> = {}): LodgingPriceRate => ({
  amount,
  currencyCode: "USD",
  site: "google",
  bookingUrl: "https://b.example/x",
  ...more,
});

const hotel = (
  name: string,
  rates: LodgingPriceRate[],
  lodging: Partial<LodgingInfo> = {},
): LodgingOffer => ({
  lodging: {
    id: { type: "google", lodgingId: name },
    name,
    location: { latitude: 1, longitude: 2 },
    ...lodging,
  },
  priceRates: rates,
});

const scored = (source: string, value: number) => ({ rating: { source, value } });

function context(offers: LodgingOffer[]) {
  const bodies: Parameters<AppContext["rest"]["searchLodgings"]>[0][] = [];
  const ctx = {
    userId: 1,
    config: {},
    rest: {
      getGeo: () => Promise.resolve(GEO),
      searchLodgings: (body: (typeof bodies)[number]) => {
        bodies.push(body);
        return Promise.resolve({ isComplete: true, offers });
      },
    },
  } as unknown as AppContext;
  const find = (args: Partial<SearchHotelsArgs> = {}) => findHotels(ctx, { ...stay, ...args });
  const names = async (args: Partial<SearchHotelsArgs> = {}) =>
    (await find(args)).offers.map((o) => o.name);
  const text = async (args: Partial<SearchHotelsArgs> = {}) =>
    reply(await searchHotels(ctx, { ...stay, ...args })).text;
  return { bodies, find, names, text };
}

describe("the request sent to Wanderlog", () => {
  const geo = { geo_id: 80, name: "P", country: null, bounds: GEO.bounds };
  const body = (args: Partial<SearchHotelsArgs>) => buildSearchBody({ ...stay, ...args }, geo);

  it.each([
    ["ratings", "ratings"],
    ["deals", "ratings"],
    ["price_low_to_high", "lowestToHighest"],
    ["price_high_to_low", "ratings"],
  ] as const)("asks for %s as the website's %s", (sort_by, sent) => {
    expect(body({ sort_by }).sortBy).toBe(sent);
  });

  it("names vacation rentals as the website does", () => {
    expect(body({ hotel_or_vacation_rental: "rental" }).filters?.hotelOrVacationRental).toBe(
      "vacationRental",
    );
  });

  it("sends the price band in the website's form", () => {
    expect(body({ price_range: [1, 2] }).filters?.priceRange).toEqual({ minPrice: 1, maxPrice: 2 });
  });
});

// Unsorted, as the real replies came
const PRICES = [
  hotel("A", [rate(140)]),
  hotel("None", []),
  hotel("B", [rate(200), rate(38.35, { site: "kayak" })]),
  hotel("Euro", [rate(1, { currencyCode: "EUR" })]),
  hotel("C", [rate(102.3)]),
  hotel("D", [rate(58.39)]),
];

describe("sorting by price", () => {
  it.each([
    ["price_low_to_high", ["B", "D", "C", "A"]],
    ["price_high_to_low", ["A", "C", "D", "B"]],
  ] as const)("orders %s, what has no comparable price last", async (sort_by, priced) => {
    expect(await context(PRICES).names({ sort_by, currency: undefined })).toEqual([
      ...priced,
      "None",
      "Euro",
    ]);
  });

  it("applies the limit after sorting", async () => {
    expect(await context(PRICES).names({ sort_by: "price_low_to_high", limit: 2 })).toEqual([
      "B",
      "D",
    ]);
  });

  it("says how many are priced only in another currency", async () => {
    expect(await context(PRICES).text({ sort_by: "price_low_to_high" })).toContain(
      "1 offer is priced only in another currency than USD, and so not compared.",
    );
  });
});

describe("price_range", () => {
  it("keeps offers whose lowest price is in the band, ends included", async () => {
    const found = await context(PRICES).find({ price_range: [58.39, 140] });

    expect(found.offers.map((o) => o.name)).toEqual(["A", "C", "D"]);
    expect(found.total_results).toBe(3);
    expect(found.found_results).toBe(6);
    expect(found.applied_filters).toEqual({ price_range: [58.39, 140] });
    expect(found.available_filters.price_buckets.reduce((n, b) => n + b.count, 0)).toBe(3);
  });

  it("shows the filters of everything found when nothing matches", async () => {
    const text = await context(PRICES).text({ price_range: [1000, 2000] });

    expect(text).toContain("0 of 0 offers matching the filters, of the 6 Wanderlog sent");
    expect(text).toContain("Filters for everything found (offers with each):");
    expect(text).toContain("price_range, in USD:");
  });
});

describe("property_name", () => {
  it("is matched here, case and accents apart", async () => {
    const world = context([hotel("Hôtel Belém Palace", []), hotel("Ibis", [])]);

    expect(await world.names({ property_name: "hotel BELEM" })).toEqual(["Hôtel Belém Palace"]);
  });
});

describe("hotel_classes", () => {
  it("is checked here", async () => {
    const world = context([
      hotel("Four", [], { hotelClass: 4 }),
      hotel("Five", [], { hotelClass: 5 }),
      hotel("Unknown", []),
    ]);

    expect(await world.names({ hotel_classes: [5] })).toEqual(["Five"]);
  });
});

describe("filters this server cannot check", () => {
  it("are not called applied", async () => {
    const text = await context([hotel("A", [])]).text({
      amenities: ["pool"],
      sources: ["kayak"],
      hotel_classes: [4],
    });

    expect(text).toContain("Filters applied: hotel_classes 4");
    expect(text).toContain("Asked of Wanderlog, not checked here: amenities pool; sources kayak");
  });
});

describe("guest ratings", () => {
  it.each([
    ["google", 4.3, 5],
    ["Kayak", 8.7, 10],
    ["expedia", 4.1, 5],
    ["hotelsCom", 4, 5],
    ["tripadvisor", 4, 5],
    ["airbnb", 4.9, 5],
    ["vrbo", 4, 5],
    ["yelp", 4, 5],
    ["wanderlog", 9, 10],
  ])("knows %s scores are out of %i", (source, value, scale) => {
    expect(ratingOf(scored(source, value))).toEqual({
      rating: value,
      scale,
      score: (value * 10) / scale,
    });
  });

  it("takes Wanderlog's own score, out of 10, over the vendor's, as the website does", () => {
    expect(ratingOf({ ...scored("google", 4.3), wanderlogRating: 8.1 })).toEqual({
      rating: 8.1,
      scale: 10,
      score: 8.1,
    });
  });

  it("claims no scale for an unknown source or a score above its scale", () => {
    expect(ratingOf(scored("elsewhere", 4))).toEqual({ rating: 4, scale: null, score: null });
    expect(ratingOf(scored("google", 8))).toEqual({ rating: 8, scale: null, score: null });
    expect(ratingOf({ wanderlogRating: null })).toEqual({ rating: null, scale: null, score: null });
  });

  const MIXED = [
    hotel("Google 4.3", [], scored("google", 4.3)),
    hotel("Kayak 9.2", [], scored("kayak", 9.2)),
    hotel("Unrated", []),
    hotel("Google 4.8", [], scored("google", 4.8)),
    hotel("Kayak 7", [], scored("kayak", 7)),
    hotel("Odd", [], scored("elsewhere", 10)),
  ];

  it("sorts across scales", async () => {
    expect(await context(MIXED).names()).toEqual([
      "Google 4.8",
      "Kayak 9.2",
      "Google 4.3",
      "Kayak 7",
      "Unrated",
      "Odd",
    ]);
  });

  it("puts the more reviewed of equal scores first", async () => {
    const world = context([
      hotel("Few", [], { ...scored("google", 4), ratingCount: 2 }),
      hotel("Many", [], { ...scored("kayak", 8), ratingCount: 90 }),
    ]);

    expect(await world.names()).toEqual(["Many", "Few"]);
  });

  it("applies min_guest_rating out of 10", async () => {
    const world = context(MIXED);

    expect(await world.names({ min_guest_rating: 9 })).toEqual(["Google 4.8", "Kayak 9.2"]);
    expect(await world.text({ min_guest_rating: 9 })).toContain(
      "1 offer whose score has no known scale was left out.",
    );
  });

  it("shows each scale, and none where unknown", async () => {
    const text = await context(MIXED).text();

    expect(text).toContain("Google 4.3 · rated 4.3/5 ·");
    expect(text).toContain("Kayak 9.2 · rated 9.2/10 ·");
    expect(text).toContain("Odd · rated 10 (scale not given) ·");
  });
});

describe("deals", () => {
  it("puts the biggest markdown first and leaves the rest as they came", async () => {
    const world = context([
      hotel("Plain", [rate(10)]),
      hotel("Tenth", [rate(90, { nightlyStrikethrough: { amount: 100, currencyCode: "USD" } })]),
      hotel("Half", [rate(10), rate(50, { nightlyStrikethrough: 100 })]),
      hotel("Higher", [rate(90, { nightlyStrikethrough: 80 })]),
    ]);

    expect(await world.names({ sort_by: "deals" })).toEqual(["Half", "Tenth", "Plain", "Higher"]);
  });
});

describe("how prices read", () => {
  const LONG = hotel("Palace", [
    rate(2299.065, {
      site: "expedia",
      bookingUrl: "/hotels/details/1/palace",
      frequency: "nightly",
      total: { amount: 4598.13, currencyCode: "USD" },
    }),
    rate(2500, { site: "kayak", frequency: "monthly" }),
    rate(2600, {
      site: "airbnb",
      total: { amount: 5200, currencyCode: "USD" },
      isTotalBeforeTaxes: true,
      hasFreeCancellation: true,
    }),
  ]);

  it("is one line per hotel: its lowest price, that vendor's link and how many others", async () => {
    const text = await context([LONG]).text();

    expect(text.split("\n\n")[1]).toBe(
      "1. Palace · at 1,2 · expedia USD 2299.07/night (total USD 4598.13): " +
        "https://wanderlog.com/hotels/details/1/palace · +2 other vendors (detailed lists all)",
    );
  });

  it("lists every vendor with its basis when detailed", async () => {
    const text = await context([LONG]).text({ response_format: "detailed" });

    expect(text).toContain("- kayak USD 2500/month: https://b.example/x");
    expect(text).toContain(
      "- airbnb USD 2600 (total USD 5200 before taxes) (free cancellation): https://b.example/x",
    );
  });

  it("says one other vendor in the singular, and none for a single vendor", async () => {
    const two = await context([hotel("Two", [rate(1), rate(2, { site: "kayak" })])]).text();
    const one = await context([hotel("One", [rate(1), rate(2)])]).text();

    expect(two).toContain("+1 other vendor (");
    expect(one).not.toContain("other vendor");
  });

  it("prints a photo link whole", async () => {
    const found = await context([
      hotel("P", [], { images: [{ url: "/a.jpg", thumbnailUrl: "/t.jpg" }] }),
    ]).find();

    expect(must(found.offers[0]).thumbnail).toBe("https://wanderlog.com/t.jpg");
  });
});

describe("the amenity filter list", () => {
  it("names the 25 most common and counts the rest", async () => {
    const amenities = Array.from({ length: 30 }, (_, i) => ({
      name: `a${String(i)}`,
      category: null,
    }));
    const text = await context([
      hotel("All", [], { amenities }),
      hotel("Last", [], { amenities: amenities.slice(29) }),
    ]).text();
    const line = must(text.split("\n").find((l) => l.startsWith("  amenities:")));

    expect(line).toMatch(/^ {2}amenities: a29 \(2\), a0 \(1\), /);
    expect(line).toContain("a23 (1), and 5 more");
    expect(line).not.toContain("a24 (");
  });
});

describe("parts Wanderlog leaves out", () => {
  it("takes a total's currency from the price, and both from the search", async () => {
    const world = context([
      hotel("A", [rate(10, { total: { amount: 20 } })]),
      hotel("B", [rate(10, { currencyCode: "", total: { amount: 20 } })]),
    ]);
    const text = await world.text();

    expect(text).toContain("1. A · at 1,2 · google USD 10 (total USD 20): ");
    expect(text).toContain("2. B · at 1,2 · google USD 10 (total USD 20): ");
  });

  it("claims no scale for a score with no source", () => {
    expect(ratingOf({ rating: { value: 4 } as never })).toEqual({
      rating: 4,
      scale: null,
      score: null,
    });
  });

  it("counts several offers left out or not compared in the plural", async () => {
    const world = context([
      hotel("A", [rate(1)], scored("odd", 1)),
      hotel("B", [rate(1, { currencyCode: "EUR" })], scored("odd", 2)),
      hotel("C", [rate(1, { currencyCode: "EUR" })]),
    ]);
    const text = await world.text({ min_guest_rating: 1, price_range: [0, 5] });

    expect(text).toContain("2 offers whose score has no known scale were left out.");
    expect(text).toContain("2 offers are priced only in another currency than USD");
  });
});

describe("one deal", () => {
  const deal = (more: Partial<LodgingPriceRate>) =>
    must(projectOffer(hotel("A", [rate(90, more)])).deals[0]);

  it("is marked down by the share below the struck price only", () => {
    expect(deal({ nightlyStrikethrough: 120 }).discount).toBe(0.25);
    expect(deal({ nightlyStrikethrough: 90 }).discount).toBe(0);
    expect(deal({ nightlyStrikethrough: null }).discount).toBe(0);
    expect(deal({ amount: null as never, nightlyStrikethrough: 120 }).discount).toBe(0);
  });

  it("keeps the total's own currency", () => {
    expect(deal({ total: { amount: 1.234, currencyCode: "EUR" } }).total).toEqual({
      amount: 1.23,
      currency: "EUR",
      before_taxes: false,
    });
  });

  it("compares in the wanted currency where any rate is in it", () => {
    const offer = hotel("A", [rate(5, { currencyCode: "EUR" }), rate(10), rate(12)]);

    expect(projectOffer(offer, "USD")).toMatchObject({ price_min: 10, price_max: 12 });
    expect(projectOffer(offer, "GBP")).toMatchObject({ price_min: 5, currency: "EUR" });
  });
});

describe("what is said of other currencies and missing prices", () => {
  it("says nothing of other currencies where price plays no part", async () => {
    expect((await context(PRICES).find()).other_currency).toBe(0);
  });

  it("says no price on the line of an offer without deals", async () => {
    expect(await context([hotel("Bare", [])]).text()).toContain("1. Bare · at 1,2 · no price");
  });
});

describe("buckets and facet order", () => {
  it("buckets the wanted currency only", () => {
    expect(aggregateFacets(PRICES, "EUR").price_buckets.filter((b) => b.count > 0)).toEqual([
      { min: 1, max: null, count: 1 },
    ]);
  });

  it("keeps the order of the other lists", async () => {
    const world = context([
      hotel("A", [rate(1, { site: "kayak" })]),
      hotel("B", [rate(1)]),
      hotel("C", [rate(1)]),
    ]);

    expect(await world.text()).toContain("sources: kayak (1), google (2)");
  });
});
