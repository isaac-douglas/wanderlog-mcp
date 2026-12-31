import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestSignal } from "../../src/cancellation.ts";
import type { AppContext } from "../../src/context.ts";
import { WanderlogError, WanderlogNetworkError, WanderlogSlowError } from "../../src/errors.ts";
import { resolvePlaceRef } from "../../src/resolvers/place-ref.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { findHotels, searchHotels, type SearchHotelsArgs } from "../../src/tools/search-hotels.ts";
import { submitOp } from "../../src/tools/shared.ts";
import type { Block, LodgingOffer, PlaceData, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { reply, toolContext } from "../support/tool-context.ts";
import { LISBON, lisbonTrip, place, text } from "../support/trips.ts";

const stay = { geo_id: 80, check_in: "2026-06-01", check_out: "2026-06-05" };

const hotel = (name: string, amount: number | null, currencyCode = "THB"): LodgingOffer => ({
  lodging: {
    id: { type: "google", lodgingId: name },
    name,
    location: { latitude: 1, longitude: 2 },
  },
  priceRates: amount === null ? [] : [{ amount, currencyCode, site: "google", bookingUrl: "" }],
});

const many = (count: number, amount: number, prefix: string) =>
  Array.from({ length: count }, (_, i) => hotel(`${prefix}${String(i)}`, amount));

type Answer = LodgingOffer[] | Error | "hangs";

/** Answers the searches in turn: with the band, or without. */
function world(answers: Answer[]) {
  const banded: boolean[] = [];
  const bodies: { filters: { priceRange: unknown } }[] = [];
  const set: string[] = [];
  const ctx = {
    userId: 7,
    config: {},
    rest: {
      getGeo: () => Promise.resolve({ id: 80, name: "Pattaya", bounds: [1, 2, 3, 4] }),
      setCurrencyPreference: (currency: string) => {
        set.push(currency);
        return Promise.resolve();
      },
      searchLodgings: (body: { filters: { priceRange: unknown } }) => {
        const answer = must(answers[banded.length]);
        banded.push(body.filters.priceRange !== null);
        bodies.push(body);
        if (answer instanceof Error) return Promise.reject(answer);
        if (answer !== "hangs") return Promise.resolve({ isComplete: true, offers: answer });
        return new Promise((_resolve, reject) => {
          must(requestSignal.getStore()).addEventListener("abort", () => {
            reject(new WanderlogError("stopped", "cancelled"));
          });
        });
      },
    },
  } as unknown as AppContext;
  return { ctx, banded, bodies, set };
}

const upstream = () => new WanderlogError("boom", "upstream_error");
const names = (found: { offers: { name: string }[] }) => found.offers.map((o) => o.name).sort();

describe("a price band Wanderlog may read in another currency", () => {
  const range: Partial<SearchHotelsArgs> = { price_range: [1000, 3000] };
  const all = [hotel("cheap", 40), hotel("mid", 1500), hotel("dear", 2000)];
  const find = (ctx: AppContext, extra: Partial<SearchHotelsArgs> = {}) =>
    findHotels(ctx, { ...stay, ...range, limit: 50, ...extra });

  it("is searched once where the reply keeps to it", async () => {
    const { ctx, banded } = world([[hotel("mid", 1500)]]);

    expect(names(await find(ctx))).toEqual(["mid"]);
    expect(banded).toEqual([true]);
  });

  it.each<[string, LodgingOffer[]]>([
    ["is empty", []],
    ["has nothing priced", [hotel("x", null)]],
    ["strays from it", [...many(9, 1500, "in"), hotel("out", 40)]],
  ])("is left out where the reply %s", async (_case, reply1) => {
    const { ctx, banded } = world([reply1, all]);

    const found = await find(ctx);

    expect(banded).toEqual([true, false]);
    expect(names(found)).toEqual(expect.arrayContaining(["dear", "mid"]));
    expect(found.offers.every((o) => o.name !== "cheap" && o.name !== "out")).toBe(true);
    expect(found.complete).toBe(true);
  });

  it("is the only thing the second search leaves out", async () => {
    const { ctx, bodies } = world([[], all]);

    await find(ctx);

    expect(bodies[1]).toEqual({
      ...bodies[0],
      filters: { ...bodies[0]?.filters, priceRange: null },
    });
  });

  it("is not said to have been sent where the currency search found nothing", async () => {
    const { ctx, banded } = world([[]]);

    const said = reply(await searchHotels(ctx, { ...stay, ...range, currency: "THB" })).text;

    expect(banded).toEqual([false]);
    expect(said).not.toContain("sent to Wanderlog");
  });

  it("is kept where only a few in a hundred stray", async () => {
    const { ctx, banded } = world([[...many(19, 1500, "in"), hotel("out", 40)]]);

    await find(ctx);

    expect(banded).toEqual([true]);
  });

  it("is not judged by offers with no price", async () => {
    const { ctx, banded } = world([[hotel("mid", 1500), hotel("x", null), hotel("y", null)]]);

    await find(ctx);

    expect(banded).toEqual([true]);
  });

  it("shows the price buckets and says it was sent when nothing matches", async () => {
    const { ctx } = world([[], [hotel("cheap", 40)]]);

    const { text: said } = reply(await searchHotels(ctx, { ...stay, ...range }));

    expect(said).toContain("price_range, in THB: 40 or more (1)");
    expect(said).toContain("price_range was also sent to Wanderlog");
  });

  it("does not say so where something matches, or there is no band", async () => {
    const matched = world([[hotel("mid", 1500)]]);
    const unbanded = world([[]]);

    const texts = [
      reply(await searchHotels(matched.ctx, { ...stay, ...range })).text,
      reply(await searchHotels(unbanded.ctx, stay)).text,
    ];

    for (const each of texts) expect(each).not.toContain("sent to Wanderlog");
  });

  it("keeps the banded reply, unfinished, where the second search fails", async () => {
    const { ctx } = world([[...many(1, 1500, "in"), hotel("out", 40)], upstream()]);

    const found = await find(ctx);

    expect(names(found)).toEqual(["in0"]);
    expect(found.complete).toBe(false);
  });

  it("does not pass over a failure that is not the search's", async () => {
    const { ctx } = world([[], new WanderlogError("no", "auth_expired")]);

    await expect(find(ctx)).rejects.toMatchObject({ code: "auth_expired" });
  });

  describe("after the search that told the currency", () => {
    const find2 = (ctx: AppContext) => find(ctx, { currency: "THB" });

    it("adds what that one found to the banded reply, without searching again", async () => {
      const { ctx, banded, set } = world([all, [hotel("mid", 1500), hotel("more", 2500)]]);

      const found = await find2(ctx);

      expect(names(found)).toEqual(["dear", "mid", "more"]);
      expect(found.found_results).toBe(4);
      expect(banded).toEqual([false, true]);
      expect(set).toEqual([]);
    });

    it.each<[string, Error]>([
      ["fails", upstream()],
      ["cannot be reached", new WanderlogNetworkError("down")],
    ])("gives that one, unfinished, where the banded one %s", async (_case, error) => {
      const { ctx } = world([all, error]);

      const found = await find2(ctx);

      expect(names(found)).toEqual(["dear", "mid"]);
      expect(found.complete).toBe(false);
    });

    it("passes on a failure that is not the search's", async () => {
      const { ctx } = world([all, new WanderlogError("no", "auth_expired")]);

      await expect(find2(ctx)).rejects.toMatchObject({ code: "auth_expired" });
    });

    it("has nothing to give where that one was in another currency", async () => {
      const { ctx, set } = world([[hotel("a", 10, "EUR"), hotel("b", 20, "EUR")], upstream()]);

      await expect(find2(ctx)).rejects.toMatchObject({ code: "upstream_error" });
      expect(set).toEqual(["THB", "EUR"]);
    });
  });

  describe("with time running out", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each<[string, Answer[], Partial<SearchHotelsArgs>]>([
      ["without the band", [[hotel("mid", 1500), hotel("out", 40)], "hangs"], {}],
      ["with it", [[hotel("mid", 1500), hotel("out", 40)], "hangs"], { currency: "THB" }],
    ])(
      "gives the first result, unfinished, when the search %s hangs",
      async (_c, answers, extra) => {
        const { ctx } = world(answers);

        const done = find(ctx, extra);
        await vi.advanceTimersByTimeAsync(40_000);

        const found = await done;
        expect(names(found)).toEqual(["mid"]);
        expect(found.complete).toBe(false);
      },
    );
  });
});

describe("add_place with only the text search to go by", () => {
  const add = async (query: string, at: { latitude?: number; longitude?: number }) => {
    const { ctx, submitted } = toolContext(lisbonTrip(), {
      geos: [LISBON],
      rest: {
        searchPlacesAutocomplete: () => Promise.resolve([]),
        searchPlacesByText: () =>
          Promise.resolve([{ placeId: "a", name: "Louvre", formattedAddress: "1 Ginza", ...at }]),
        getPlaceDetails: (): Promise<PlaceData> =>
          Promise.resolve(place("Louvre", { formatted_address: "2 Rua Nova" })),
        getPlacePhotos: () => Promise.resolve([]),
      },
    });
    return { ...reply(await addPlace(ctx, { trip_key: "T", place: query })), submitted };
  };

  it.each([
    ["in another city", { latitude: 35.67, longitude: 139.76 }],
    ["just too far", { latitude: 39.16, longitude: -9.1 }],
    ["nowhere known", {}],
    ["half placed", { latitude: 38.7 }],
  ])("writes nothing for a result %s, and lists it", async (_case, at) => {
    const result = await add("Louvre", at);

    expect(result.submitted).toEqual([]);
    expect(result.text).toContain("1. Louvre, 1 Ginza (place_id a)");
  });

  it("adds one near the trip and gives its address", async () => {
    // 50.2 km away: about 50
    const result = await add("Louvre", { latitude: 39.1515, longitude: -9.1 });

    expect(result.submitted).not.toEqual([]);
    expect(result.text).toContain("Added Louvre (2 Rua Nova) to ");
  });
});

describe("add_place with a result called exactly what was asked for, further down", () => {
  const add = async (query: string, results: string[]) => {
    const asked: string[] = [];
    const { ctx } = toolContext(lisbonTrip(), {
      geos: [LISBON],
      rest: {
        searchPlacesAutocomplete: () =>
          Promise.resolve(results.map((name) => ({ place_id: name, description: name }))),
        getPlaceDetails: (id: string): Promise<PlaceData> => {
          asked.push(id);
          return Promise.resolve(place(id));
        },
        getPlacePhotos: () => Promise.resolve([]),
      },
    });
    await addPlace(ctx, { trip_key: "T", place: query });
    return asked;
  };

  it.each([
    ["Sagrada Familia", ["Basílica de la Sagrada Família", "Sagrada Familia"]],
    ["pho", ["Pho 24", "Phở", "Pho"]],
  ])(
    "adds the first result for %s, an exact name only sparing the question",
    async (query, results) => {
      expect(await add(query, results)).toEqual([results[0]]);
    },
  );
});

describe("a reference with an article that only part of a name has", () => {
  const trip = (...names: string[]) =>
    ({
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            heading: "",
            date: null,
            blocks: names.map((name, id): Block => ({
              id,
              type: "place",
              place: place(name),
              text: text("\n"),
            })),
          },
        ],
      },
    }) as unknown as TripPlan;
  const meant = (ref: string, ...names: string[]) => {
    const found = resolvePlaceRef(trip(...names), ref);
    if (found.kind === "none") return [];
    const matches = found.kind === "unique" ? [found.match] : found.candidates;
    return matches.map((m) => (m.block as { place: PlaceData }).place.name);
  };

  it("asks where the name without it is another", () => {
    expect(meant("the Louvre", "Louvre Museum", "Hotel near the Louvre")).toEqual([
      "Louvre Museum",
      "Hotel near the Louvre",
    ]);
  });

  it("takes the one both ways agree on", () => {
    expect(meant("the Louvre", "Hotel near the Louvre")).toEqual(["Hotel near the Louvre"]);
  });

  it.each(["The Louvre", "Thé Louvre"])("takes a place called just that (%s)", (name) => {
    expect(meant("the Louvre", name, "Louvre Museum")).toEqual([name]);
  });
});

describe("writes queued on a trip that does not answer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const silent = (error: WanderlogError = new WanderlogError("no answer", "subscribe_timeout")) => {
    let tries = 0;
    const ctx = {
      pool: { get: () => ({}) },
      tripCache: {
        getEntry: () =>
          new Promise((_resolve, reject) => {
            tries++;
            setTimeout(() => {
              reject(error);
            }, 20_000);
          }),
      },
    } as unknown as AppContext;
    return { ctx, tries: () => tries };
  };
  const write = (ctx: AppContext, key: string) =>
    submitOp(ctx, key, () => undefined).then(
      () => "done",
      (err: unknown) => (err as WanderlogError).code,
    );

  it.each([
    new WanderlogError("no answer", "ws_timeout"),
    new WanderlogError("no answer", "subscribe_timeout"),
    new WanderlogSlowError("timed out"),
  ])("share one slow failure (%s)", async (error) => {
    const { ctx, tries } = silent(error);
    const key = `${error.code} ${error.name} ${error.message}`;
    const all = Promise.all([1, 2, 3, 4].map(() => write(ctx, key)));

    await vi.advanceTimersByTimeAsync(20_000);

    expect(await all).toEqual(Array(4).fill(error.code));
    expect(tries()).toBe(1);
  });

  it("try again for a call made after it", async () => {
    const { ctx, tries } = silent();
    const first = write(ctx, "later");
    await vi.advanceTimersByTimeAsync(20_000);
    await first;

    await vi.advanceTimersByTimeAsync(1);
    const next = write(ctx, "later");
    await vi.advanceTimersByTimeAsync(20_000);

    expect(await next).toBe("subscribe_timeout");
    expect(tries()).toBe(2);
  });

  it.each([
    new WanderlogError("gone", "not_found"),
    new WanderlogError("closed", "ws_closed"),
    new WanderlogNetworkError("reset"),
  ])("each try for themselves after a quick one (%s)", async (error) => {
    const { ctx, tries } = silent(error);
    const all = Promise.all([write(ctx, error.code), write(ctx, error.code)]);

    await vi.advanceTimersByTimeAsync(40_000);

    expect(await all).toEqual([error.code, error.code]);
    expect(tries()).toBe(2);
  });
});

describe("a write whose request was given up", () => {
  const stopped = () => {
    const call = new AbortController();
    call.abort();
    return call.signal;
  };

  it("sends nothing and says so", async () => {
    const { ctx, submitted, invalidated } = toolContext(lisbonTrip());

    const done = requestSignal.run(stopped(), () =>
      submitOp(ctx, "T", (_entry, submit) => submit([{ p: ["title"], od: "x", oi: "y" }])),
    );

    await expect(done).rejects.toMatchObject({
      code: "cancelled",
      message: "The request was cancelled before anything was sent, so nothing was changed.",
    });
    expect(submitted).toEqual([]);
    expect(invalidated).toEqual([]);
  });

  it("goes on with what follows a write already sent", async () => {
    const call = new AbortController();
    const { ctx, submitted, snapshot } = toolContext(lisbonTrip());
    const title = snapshot().title;

    await requestSignal.run(call.signal, () =>
      submitOp(ctx, "T", async (_entry, submit) => {
        await submit([{ p: ["title"], od: title, oi: "one" }]);
        call.abort();
        await submit([{ p: ["title"], od: "one", oi: "two" }]);
      }),
    );

    expect(submitted).toHaveLength(2);
  });

  it("sends nothing where it was given up while reconnecting", async () => {
    const call = new AbortController();
    const { ctx, submitted } = toolContext(lisbonTrip());
    const client = ctx.pool.get("T") as unknown as { isSubscribed: boolean };
    const refresh = vi.fn(() => {
      client.isSubscribed = true;
      call.abort();
      return Promise.resolve();
    });
    Object.assign(ctx.tripCache, { refresh });
    client.isSubscribed = false;

    const done = requestSignal.run(call.signal, () =>
      submitOp(ctx, "T", (_entry, submit) => submit([{ p: ["title"], od: "x", oi: "y" }])),
    );

    await expect(done).rejects.toMatchObject({ code: "cancelled" });
    expect(refresh).toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });
});
