import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchGuides } from "../../src/tools/search-guides.ts";
import { getGuide } from "../../src/tools/get-guide.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";

// Read-only, so it needs no trip
describe("wanderlog_search_guides + get_guide (integration)", () => {
  let session: LiveSession;

  beforeAll(async () => {
    session = await openLiveSession();
  });

  afterAll(async () => {
    await session?.close();
  });

  it("lists guides for New York City and reads the first one", async () => {
    const { ctx } = session;
    const search = await searchGuides(ctx, { destination: "New York City" });
    expect(search.isError).toBeUndefined();
    const body = JSON.parse(search.content[0]!.text);
    expect(body.kind).toBe("guides");
    expect(body.guides.length).toBeGreaterThan(0);

    const firstKey = body.guides[0].guide_key;
    expect(typeof firstKey).toBe("string");
    expect(firstKey.length).toBeGreaterThan(0);

    const guide = await getGuide(ctx, { guide_key: firstKey });
    expect(guide.isError).toBeUndefined();
    expect(guide.content[0]!.text.length).toBeGreaterThan(50);
  }, 30_000);
});
