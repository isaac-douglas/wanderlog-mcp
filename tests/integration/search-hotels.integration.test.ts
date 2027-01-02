import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { foldText } from "../../src/resolvers/geo.ts";
import { findHotels, type SearchHotelsArgs } from "../../src/tools/search-hotels.ts";
import type { HotelSearchResult } from "../../src/types.ts";
import { openLiveSession, withBackoff, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

// Read-only, so it needs no trip
describe("wanderlog_search_hotels (integration)", () => {
  let session: LiveSession | undefined;

  beforeAll(async () => {
    session = await openLiveSession();
  });

  afterAll(async () => {
    await session?.close();
  });

  it("returns offers for Bangkok with valid shape", async () => {
    const { ctx } = must(session);
    // Use ~30 days out to avoid date-too-soon edge cases
    const start = new Date(Date.now() + 30 * 86400e3);
    const end = new Date(Date.now() + 32 * 86400e3);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);

    const parsed = await findHotels(ctx, {
      destination: "Bangkok",
      check_in: fmt(start),
      check_out: fmt(end),
      limit: 5,
    });
    expect(parsed.geo.name).toMatch(/bangkok/i);
    expect(parsed.offers.length).toBeGreaterThan(0);
    expect(parsed.offers.length).toBeLessThanOrEqual(5);

    const first = must(parsed.offers[0]);
    expect(typeof first.name).toBe("string");
    expect(typeof first.url).toBe("string");
    expect(typeof first.price_min).toBe("number");
    expect(typeof first.price_max).toBe("number");
    expect(Array.isArray(first.deals)).toBe(true);
    expect(first.deals.length).toBeGreaterThan(0);

    expect(parsed.available_filters).toBeDefined();
    expect(typeof parsed.total_results).toBe("number");
  }, 60_000);
});

// Also read-only. Live data changes between searches, so each reply is checked against itself
describe("wanderlog_search_hotels filters and order (integration)", () => {
  let session: LiveSession | undefined;

  beforeAll(async () => {
    session = await openLiveSession();
  });

  afterAll(async () => {
    await session?.close();
  });

  const day = (ahead: number) =>
    new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
  const search = (args: Partial<SearchHotelsArgs> = {}) =>
    findHotels(must(session).ctx, {
      destination: "Bangkok",
      check_in: day(30),
      check_out: day(32),
      limit: 20,
      ...args,
    });
  const pricesIn = (found: HotelSearchResult) =>
    found.offers.flatMap((offer) =>
      offer.price_min !== null && offer.currency === found.currency ? [offer.price_min] : [],
    );

  it.each([
    ["price_low_to_high", 1],
    ["price_high_to_low", -1],
  ] as const)(
    "orders %s",
    async (sort_by, direction) => {
      const prices = pricesIn(await search({ sort_by }));

      expect(prices.length).toBeGreaterThan(1);
      expect(prices).toEqual([...prices].sort((a, b) => (a - b) * direction));
    },
    60_000,
  );

  it("finds offers in a price band taken from its own results, and only those", async () => {
    const seen = pricesIn(await search()).sort((a, b) => a - b);
    const low = must(seen[0]);
    const high = must(seen[Math.floor(seen.length / 2)]);
    // Wider than what was seen, as prices move
    const band: [number, number] = [Math.floor(low / 2), Math.ceil(high * 2)];

    const found = await search({ price_range: band });

    expect(found.offers.length).toBeGreaterThan(0);
    for (const price of pricesIn(found)) {
      expect(price).toBeGreaterThanOrEqual(band[0]);
      expect(price).toBeLessThanOrEqual(band[1]);
    }
  }, 60_000);

  it("keeps only properties whose name holds the one asked for", async () => {
    const first = must((await search()).offers[0]);
    const word = must(/\p{L}{4,}/u.exec(first.name))[0];

    const found = await search({ property_name: word });

    expect(found.offers.length).toBeGreaterThan(0);
    for (const offer of found.offers) {
      expect(foldText(offer.name)).toContain(foldText(word));
    }
  }, 60_000);

  it("states a scale that each score fits, and links with the site in front", async () => {
    const found = await search();

    for (const offer of found.offers) {
      if (offer.rating_scale !== null) {
        expect([5, 10]).toContain(offer.rating_scale);
        expect(offer.rating).toBeLessThanOrEqual(offer.rating_scale);
      }
      for (const deal of offer.deals) expect(deal.url).toMatch(/^https?:\/\//);
    }
    // At least one, or the scales the server knows are not the ones sent
    expect(found.offers.some((offer) => offer.score !== null)).toBe(true);
  }, 60_000);
});

// It switches the test account's currency preference, so it runs only with the probe
describe.runIf(process.env["WANDERLOG_PROBE"] === "1")(
  "wanderlog_search_hotels in another currency (integration)",
  () => {
    let session: LiveSession | undefined;
    /** The currency seen first: set back here too, as a test that times out skips `finally`. */
    let first: string | undefined;

    beforeAll(async () => {
      session = await openLiveSession();
    });

    afterAll(async () => {
      try {
        const saved = first;
        if (saved !== undefined) await withBackoff(() => must(session).setTestCurrency(saved));
      } finally {
        await session?.close();
      }
    });

    it("sets the saved currency back, and changes nothing to show it", async () => {
      const { ctx, lettingCurrencyChanges, setTestCurrency } = must(session);
      const day = (ahead: number) =>
        new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
      /** The currencies of the prices, and the preference calls the tool made for them. */
      const search = async (currency?: string) => {
        let leftChanged = false;
        const { result, sent } = await lettingCurrencyChanges(() =>
          findHotels(
            ctx,
            {
              destination: "Bangkok",
              check_in: day(30),
              check_out: day(32),
              limit: 5,
              currency,
            },
            () => {
              leftChanged = true;
            },
          ),
        );
        const codes = result.offers.flatMap((offer) => offer.deals.map((deal) => deal.currency));
        return { shown: [...new Set(codes)].join("+"), sent, leftChanged };
      };

      const saved = (await search()).shown;
      // With no single currency there would be nothing to set back
      expect(saved).toMatch(/^[A-Z]{3}$/);
      first = saved;
      const other = saved === "EUR" ? "GBP" : "EUR";
      try {
        expect(await search(saved)).toEqual({ shown: saved, sent: [], leftChanged: false });
        expect(await search(other)).toEqual({
          shown: other,
          sent: [other, saved],
          leftChanged: false,
        });
        expect(await search()).toEqual({ shown: saved, sent: [], leftChanged: false });
      } finally {
        await withBackoff(() => setTestCurrency(saved));
      }
    }, 240_000);
  },
);
