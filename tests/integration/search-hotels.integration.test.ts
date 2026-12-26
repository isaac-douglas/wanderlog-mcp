import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findHotels } from "../../src/tools/search-hotels.ts";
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
  }, 30_000);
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
    }, 180_000);
  },
);
