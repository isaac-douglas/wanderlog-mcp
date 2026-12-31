import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchPlaces } from "../../src/tools/search-places.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

describe("wanderlog_search_places (integration)", () => {
  let session: LiveSession | undefined;
  let tripKey: string;

  beforeAll(async () => {
    session = await openLiveSession();
    tripKey = await session.createTrip({
      label: "places",
      destination: "Lisbon",
      start: "2099-10-01",
      end: "2099-10-02",
    });
  });

  afterAll(async () => {
    await session?.close();
  });

  // A kind of place, which name completion alone finds nothing for
  it("finds places for a generic word", async () => {
    const result = await searchPlaces(must(session).ctx, {
      trip_key: tripKey,
      query: "restaurant",
      response_format: "detailed",
    });

    expect(result.isError).toBeUndefined();
    const text = must(result.content[0]).text;
    expect(text).toMatch(/^1\. /);
    expect(text).toContain("place_id: ");
  }, 30_000);
});
