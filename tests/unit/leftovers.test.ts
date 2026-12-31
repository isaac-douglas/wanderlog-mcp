import { describe, expect, it } from "vitest";
import type { WanderlogError } from "../../src/errors.ts";
import { must } from "../support/must.ts";
import type { AppContext } from "../../src/context.ts";
import {
  findHotels,
  projectOffer,
  searchHotels,
  type SearchHotelsArgs,
} from "../../src/tools/search-hotels.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { addChecklist } from "../../src/tools/add-checklist.ts";
import { datesMeant } from "../../src/resolvers/booking.ts";
import { resolveFlightRef } from "../../src/resolvers/flight-ref.ts";
import { resolvePlaceRef, refuseUnclearPlace } from "../../src/resolvers/place-ref.ts";
import { retryAdvice } from "../../src/resolvers/retry.ts";
import { findItem } from "../../src/tools/items.ts";
import type {
  Block,
  LodgingOffer,
  LodgingPriceRate,
  PlaceData,
  TripPlan,
} from "../../src/types.ts";
import { reply, toolContext } from "../support/tool-context.ts";
import { LISBON, lisbonTrip, place, text } from "../support/trips.ts";

const stay = { geo_id: 80, check_in: "2026-06-01", check_out: "2026-06-05" };

interface Body {
  sortBy: string;
  filters: { priceRange: unknown; hotelClasses: unknown };
}

const rate = (amount: number, extra: Partial<LodgingPriceRate> = {}): LodgingPriceRate => ({
  amount,
  currencyCode: "USD",
  site: "google",
  bookingUrl: "",
  ...extra,
});

const hotel = (name: string, ...priceRates: LodgingPriceRate[]): LodgingOffer => ({
  lodging: {
    id: { type: "google", lodgingId: name },
    name,
    location: { latitude: 1, longitude: 2 },
  },
  priceRates,
});

function context(offers: LodgingOffer[], asked: Body[] = []) {
  return {
    userId: 1,
    config: {},
    rest: {
      getGeo: () => Promise.resolve({ id: 80, name: "Pattaya", bounds: [1, 2, 3, 4] }),
      searchLodgings: (body: Body) => {
        asked.push(body);
        return Promise.resolve({ isComplete: true, offers });
      },
    },
  } as unknown as AppContext;
}

const said = async (offers: LodgingOffer[], args: Partial<SearchHotelsArgs> = {}) =>
  reply(await searchHotels(context(offers), { ...stay, ...args })).text;

describe("what Wanderlog is asked, since its search is capped", () => {
  it("is the price band, class and price sort in the site's form", async () => {
    const asked: Body[] = [];
    await findHotels(context([], asked), {
      ...stay,
      price_range: [50, 90],
      hotel_classes: [2],
      sort_by: "price_low_to_high",
    });

    expect(asked[0]).toMatchObject({
      sortBy: "lowestToHighest",
      filters: { priceRange: { minPrice: 50, maxPrice: 90 }, hotelClasses: [2] },
    });
  });

  it("is not the cheapest first when the dearest are wanted", async () => {
    const asked: Body[] = [];
    await findHotels(context([], asked), { ...stay, sort_by: "price_high_to_low" });

    expect(asked[0]?.sortBy).toBe("ratings");
  });

  it("leaves the band out while finding the currency, then sends it", async () => {
    const asked: Body[] = [];
    const offers = [hotel("A", rate(60)), hotel("B", rate(70))];
    await findHotels(context(offers, asked), { ...stay, currency: "usd", price_range: [50, 90] });

    expect(asked.map((body) => body.filters.priceRange)).toEqual([
      null,
      { minPrice: 50, maxPrice: 90 },
    ]);
  });

  it("searches once where there is no band to add", async () => {
    const asked: Body[] = [];
    const offers = [hotel("A", rate(60)), hotel("B", rate(70))];
    await findHotels(context(offers, asked), { ...stay, currency: "usd" });

    expect(asked).toHaveLength(1);
  });

  it("counts offers as those Wanderlog sent", async () => {
    const offers = [hotel("A", rate(60)), hotel("B", rate(100))];

    expect(await said(offers)).toContain("\n2 of 2 offers Wanderlog sent\n");
    expect(await said(offers, { price_range: [50, 90] })).toContain(
      "\n1 of 1 offer matching the filters, of the 2 Wanderlog sent\n",
    );
  });
});

describe("more rooms than one", () => {
  const offers = [
    hotel("A", rate(60, { frequency: "nightly", total: { amount: 480, currencyCode: "USD" } })),
  ];

  it.each(["concise", "detailed"] as const)("labels both amounts (%s)", async (response_format) => {
    expect(await said(offers, { room_count: 2, response_format })).toContain(
      "USD 60/night per room (total USD 480 for all rooms)",
    );
  });

  it("says nothing of rooms for one", async () => {
    expect(await said(offers)).toContain("USD 60/night (total USD 480)");
  });
});

describe("a monthly rate", () => {
  const monthly = (amount: number, total?: number, currencyCode = "USD") =>
    rate(amount, {
      site: "airbnb",
      frequency: "monthly",
      ...(total === undefined ? {} : { total: { amount: total, currencyCode } }),
    });
  const offers = [
    hotel("Month", monthly(900, 240)),
    hotel("Night", rate(100)),
    hotel("Untotalled", monthly(10)),
    hotel("Elsewhere", monthly(10, 40, "EUR")),
  ];
  const names = async (args: Partial<SearchHotelsArgs>) =>
    (await findHotels(context(offers), { ...stay, ...args })).offers.map((o) => o.name);

  it("is compared by its total over the nights, and not at all without one", async () => {
    expect(await names({ sort_by: "price_low_to_high" })).toEqual([
      "Month",
      "Night",
      "Untotalled",
      "Elsewhere",
    ]);
    expect(await names({ price_range: [0, 70] })).toEqual(["Month"]);
  });

  it("is shared between the rooms", async () => {
    expect(await names({ price_range: [0, 30], room_count: 2 })).toEqual(["Month"]);
  });

  it("is ranked beside a nightly rate of the same offer", async () => {
    const both = hotel("Both", monthly(900, 800), rate(100));
    const found = await findHotels(context([both]), stay);

    expect(found.offers[0]).toMatchObject({ price_min: 100, price_max: 200 });
    expect(found.available_filters.price_buckets[0]?.min).toBe(100);
    expect(await said([both], { response_format: "detailed" })).toMatch(
      /- google USD 100\n {3}- airbnb USD 900\/month/,
    );
  });
});

describe("deals with nothing marked down", () => {
  const none = "No offer is marked down, so they are in Wanderlog's order.";

  it("says so", async () => {
    expect(await said([hotel("A", rate(60))], { sort_by: "deals" })).toContain(none);
  });

  it.each([
    [[hotel("A", rate(60, { nightlyStrikethrough: 90 }))], "deals"],
    [[hotel("A", rate(60))], "ratings"],
    [[], "deals"],
  ] as const)("is silent otherwise", async (offers, sort_by) => {
    expect(await said([...offers], { sort_by })).not.toContain(none);
  });
});

describe("add_place with names that differ only in their accents", () => {
  const add = async (query: string, names: string[]) => {
    const found = names.map((name, i) => ({
      place_id: `p${String(i)}`,
      description: `${name}, Hanoi`,
      structured_formatting: { main_text: name, secondary_text: "Hanoi" },
    }));
    const added: string[] = [];
    const { ctx, submitted } = toolContext(lisbonTrip(), {
      geos: [LISBON],
      rest: {
        searchPlacesAutocomplete: () => Promise.resolve(found),
        getPlaceDetails: (id: string): Promise<PlaceData> => {
          added.push(id);
          return Promise.resolve(place(id));
        },
        getPlacePhotos: () => Promise.resolve([]),
      },
    });
    const result = reply(await addPlace(ctx, { trip_key: "T", place: query }));
    return { ...result, added, submitted };
  };

  it("asks which is meant", async () => {
    const result = await add("pho", ["Pho 24", "Phở Thìn", "Phone Shop"]);

    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      'Several places match "pho", so nothing was added:\n  1. Pho 24, Hanoi (place_id p0)\n  2. Phở Thìn, Hanoi (place_id p1)\n\nCall again with the place_id of the one you mean.',
    );
    expect(result.submitted).toEqual([]);
  });

  it.each([
    ["pho", ["Pho 24", "Pho Ga"]],
    ["pho", ["Phở Thìn", "Phở Gia Truyền"]],
    ["pho", ["Pho", "Phở Thìn"]],
    ["pho", ["Phone Shop", "Pho 24", "Phở Thìn"]],
    ["phở", ["Phở Thìn", "Pho 24"]],
    ["Louvre", ["Louvre Museum", "Hotel du Louvre"]],
  ])("takes the first for %s of %j", async (query, names) => {
    expect((await add(query, names)).added).toEqual(["p0"]);
  });
});

const block = (id: number, name: string): Block => ({
  id,
  type: "place",
  place: place(name),
  text: text("\n"),
});

const note = (id: number, value: string): Block => ({ id, type: "note", text: text(value) });

function tripOf(blocks: Block[]): TripPlan {
  return {
    key: "T",
    title: "T",
    startDate: "2026-06-01",
    endDate: "2026-06-02",
    itinerary: {
      sections: [{ id: 1, type: "normal", mode: "placeList", heading: "Places", blocks }],
    },
  } as unknown as TripPlan;
}

describe("a place named with a leading article it does not have", () => {
  it.each(["the Louvre", "The louvre"])("is found: %s", (ref) => {
    expect(resolvePlaceRef(tripOf([block(1, "Louvre")]), ref)).toMatchObject({
      kind: "unique",
    });
  });

  it("is not dropped from a kind word", () => {
    expect(resolvePlaceRef(tripOf([block(1, "Car Museum")]), "the car").kind).toBe("none");
  });

  it("gives way to a name that has it", () => {
    const trip = tripOf([block(1, "Ritz"), block(2, "The Ritz")]);

    expect(resolvePlaceRef(trip, "the ritz")).toMatchObject({ match: { blockIndex: 1 } });
  });
});

describe("what is only inside a word, said in a note too", () => {
  const trip = tripOf([block(1, "Supermarket Pingo"), note(2, "go to the market")]);
  const advice = (refused: () => unknown) => {
    try {
      refused();
    } catch (err) {
      return (err as WanderlogError).hint;
    }
    throw new Error("not refused");
  };
  const plain = "Call again with the full name of the one you mean.";

  it("offers the note where the tool takes one", () => {
    expect(advice(() => findItem(trip, "market", "block"))).toBe(
      'Call again with the full name of the one you mean, or "note: market" for what a note says.',
    );
    expect(findItem(trip, "note: market", "block").block.id).toBe(2);
  });

  it("offers a checklist's words as such", () => {
    const listed = { id: 3, type: "checklist", title: "Buy at market", items: [] } as Block;
    const found = tripOf([block(1, "Supermarket Pingo"), listed]);

    expect(advice(() => findItem(found, "market", "block"))).toContain('or "checklist: market"');
  });

  it("offers no note where none says it, nor to a tool for places", () => {
    const bare = tripOf([block(1, "Supermarket Pingo")]);

    expect(advice(() => findItem(bare, "market", "block"))).toBe(plain);
    expect(
      advice(() => {
        refuseUnclearPlace(trip, "market");
      }),
    ).toBe(plain);
  });
});

describe("advice that counts", () => {
  it("drops the article", () => {
    const trip = tripOf([block(1, "Cafe"), block(2, "Cafe")]);
    const resolve = (ref: string) => resolvePlaceRef(trip, ref);
    const found = resolve("the Cafe");
    if (found.kind !== "ambiguous") throw new Error(found.kind);
    const tried: string[] = [];
    retryAdvice(trip, found.candidates, "the Cafe", (ref) => {
      tried.push(ref);
      return resolve(ref);
    });

    expect(tried[0]).toBe("1st Cafe");
  });
});

describe("add_checklist with a leading space", () => {
  const list = (id: number, title: string, items: string[]): Block =>
    ({
      id,
      type: "checklist",
      title,
      items: items.map((t, i) => ({ id: i, checked: false, text: text(`${t}\n`) })),
    }) as unknown as Block;
  const add = async (existing: string) => {
    const { ctx } = toolContext(
      tripOf([list(5, "Baking", ["buttermilk"]), list(6, "Shop", ["Milk"])]),
    );
    return reply(await addChecklist(ctx, { trip_key: "T", items: ["new"], existing }));
  };

  it("means the whole word", async () => {
    const result = await add(" milk");

    expect(result.isError).toBe(false);
    expect(result.text).toContain('"Shop"');
  });

  it("is part of any word without one", async () => {
    expect((await add("milk")).text).toContain("matches 2 checklists");
  });
});

describe("a flight named by its cities", () => {
  const trip = tripOf([
    {
      id: 1,
      type: "flight",
      depart: { airport: { iata: "EWR", cityName: "Newark" }, date: "2026-06-01" },
      arrive: { airport: { iata: "LIS", cityName: "Lisbon" } },
    } as unknown as Block,
  ]);

  it.each(["Newark to Lisbon", "newark → lisbon", "EWR-LIS"])("is found by %s", (ref) => {
    expect(resolveFlightRef(trip, ref).kind).toBe("unique");
  });
});

describe("add_place where name completion finds nothing", () => {
  const found = (placeId: string, name: string, address?: string) => ({
    placeId,
    name,
    latitude: 38.7,
    longitude: -9.1,
    ...(address === undefined ? {} : { formattedAddress: address }),
  });
  const add = async (query: string, results: ReturnType<typeof found>[]) => {
    const added: string[] = [];
    const requests: unknown[] = [];
    const { ctx, submitted } = toolContext(lisbonTrip(), {
      geos: [LISBON],
      rest: {
        searchPlacesAutocomplete: () => Promise.resolve([]),
        searchPlacesByText: (request: unknown) => {
          requests.push(request);
          return Promise.resolve(results);
        },
        getPlaceDetails: (id: string): Promise<PlaceData> => {
          added.push(id);
          return Promise.resolve(place(id));
        },
        getPlacePhotos: () => Promise.resolve([]),
      },
    });
    const result = reply(await addPlace(ctx, { trip_key: "T", place: query }));
    return { ...result, added, submitted, requests };
  };

  it("adds the one result called what was asked for", async () => {
    const result = await add("the slice house", [
      found("a", "Slice House Express"),
      found("b", "Slíce House"),
    ]);

    expect(result.added).toEqual(["b"]);
    expect(result.requests).toEqual([
      { query: "the slice house", latitude: 38.7, longitude: -9.1, radiusMeters: 15000 },
    ]);
  });

  it.each([
    ["a ramen place", [found("a", "Ichiran", "1 Rua Nova"), found("b", "Afuri")]],
    ["Afuri", [found("a", "Afuri", "1 Rua Nova"), found("b", "AFURI")]],
  ])("adds nothing and lists the candidates for %s", async (query, results) => {
    const result = await add(query, results);

    expect(result.isError).toBe(true);
    expect(result.added).toEqual([]);
    expect(result.submitted).toEqual([]);
    expect(result.text).toContain(
      `No place is clearly called "${query}" near the trip, so nothing was added:\n  1. ${must(results[0]).name}, 1 Rua Nova (place_id a)\n  2. ${must(results[1]).name} (place_id b)`,
    );
    expect(result.text).toContain("Call again with the place_id of the one you mean.");
  });

  it("lists eight at most", async () => {
    const many = Array.from({ length: 10 }, (_, i) => found(String(i), `P${String(i)}`));
    const result = await add("ramen", many);

    expect(result.text).toContain("8. P7 (place_id 7)");
    expect(result.text).not.toContain("P8");
  });

  it("finds nothing when neither search does", async () => {
    expect((await add("zzz", [])).text).toContain('No place found matching "zzz"');
  });
});

describe("what a reply says of taxes", () => {
  const line = "\nTaxes not stated unless a total says before taxes.\n";
  const total = { amount: 240, currencyCode: "USD" };

  it("says once that they are not stated", async () => {
    const text = await said([hotel("A", rate(60, { total })), hotel("B", rate(70))]);

    expect(text.split(line)).toHaveLength(2);
    expect(text).not.toContain("before taxes)");
  });

  it("says nothing where every price shown is before them", async () => {
    const text = await said([hotel("A", rate(60, { total, isTotalBeforeTaxes: true }))]);

    expect(text).toContain("(total USD 240 before taxes)");
    expect(text).not.toContain(line);
  });

  it("says nothing with no price", async () => {
    expect(await said([hotel("A")])).not.toContain(line);
  });
});

describe("edges of the above", () => {
  const flight = (number?: number) =>
    tripOf([
      {
        id: 1,
        type: "flight",
        depart: {},
        arrive: {},
        flightInfo: { ...(number === undefined ? {} : { number }) },
      } as unknown as Block,
    ]);

  it.each([
    [12, "zzz"],
    [undefined, "12"],
  ])("finds no flight %s by %s", (number, ref) => {
    expect(resolveFlightRef(flight(number), ref).kind).toBe("none");
  });

  it("passes over the article of a spaced reference", () => {
    expect(resolvePlaceRef(tripOf([block(1, "Louvre")]), "  the Louvre").kind).toBe("unique");
  });

  it("offers no note that does not say the word", () => {
    const trip = tripOf([block(1, "Supermarket Pingo"), note(2, "eggs")]);

    expect(() => findItem(trip, "market", "block")).toThrow("is only inside");
    try {
      findItem(trip, "market", "block");
    } catch (err) {
      expect((err as WanderlogError).hint).not.toContain("note:");
    }
  });

  it("offers a checklist where one of its texts says the word", () => {
    const listed = {
      id: 3,
      type: "checklist",
      title: "Shop",
      items: [
        { id: 1, checked: false, text: text("eggs\n") },
        { id: 2, checked: false, text: text("go to market\n") },
      ],
    } as unknown as Block;
    try {
      findItem(tripOf([block(1, "Supermarket Pingo"), listed]), "market", "block");
    } catch (err) {
      expect((err as WanderlogError).hint).toContain('"checklist: market"');
    }
    expect.assertions(1);
  });

  it("goes on where a name holds the word from its start", () => {
    const trip = tripOf([block(1, "Supermarket Pingo"), block(2, "Market Hall")]);

    expect(findItem(trip, "market", "block").block.id).toBe(2);
  });

  it("keeps an article inside a name when counting", () => {
    const trip = tripOf([block(1, "Bathe Cafe"), block(2, "Bathe Cafe")]);
    const resolve = (ref: string) => resolvePlaceRef(trip, ref);
    const found = resolve("Bathe Cafe");
    if (found.kind !== "ambiguous") throw new Error(found.kind);
    const tried: string[] = [];
    retryAdvice(trip, found.candidates, "Bathe Cafe", (ref) => {
      tried.push(ref);
      return resolve(ref);
    });

    expect(tried[0]).toBe("1st Bathe Cafe");
  });

  it("does not find a checklist by the title it lacks", async () => {
    const untitled = { id: 5, type: "checklist", items: [] } as unknown as Block;
    const { ctx } = toolContext(tripOf([untitled]));
    const result = reply(
      await addChecklist(ctx, { trip_key: "T", items: ["new"], existing: "was here" }),
    );

    expect(result.text).toContain("not found");
  });

  it("names no taxes for a rate without a price", async () => {
    const unpriced = hotel("A", { currencyCode: "USD", site: "google" } as LodgingPriceRate);

    expect(await said([unpriced])).not.toContain("Taxes");
  });

  it("takes a stay of one night where none is given", () => {
    const monthly = rate(900, {
      frequency: "monthly",
      total: { amount: 40, currencyCode: "USD" },
    });

    expect(projectOffer(hotel("A", monthly)).price_min).toBe(40);
  });
});

describe("the article before a kind word, and a day with a space after it", () => {
  it("keeps the article of a rental car there is none of", () => {
    const trip = tripOf([block(1, "Rental Car Desk")]);

    expect(resolvePlaceRef(trip, "the rental car").kind).toBe("none");
  });

  it("reads the day", () => {
    const trip = tripOf([block(1, "Louvre")]);
    Object.assign(must(trip.itinerary.sections[0]), { mode: "dayPlan", date: "2026-06-01" });

    expect(resolvePlaceRef(trip, "Louvre on day 1 ").kind).toBe("unique");
  });
});

describe("a date outside the trip with space around it", () => {
  it("is that date", () => {
    expect(datesMeant(tripOf([]), " 2027-01-01 ")).toEqual(["2027-01-01"]);
  });
});
