import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchGuides } from "../../src/tools/search-guides.ts";
import { getGuide } from "../../src/tools/get-guide.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";
import type { GuideSummary } from "../../src/types.ts";

interface GuidesReply {
  kind: string;
  guides: GuideSummary[];
}

// Read-only, so it needs no trip
describe("wanderlog_search_guides + get_guide (integration)", () => {
  let session: LiveSession | undefined;

  beforeAll(async () => {
    session = await openLiveSession();
  });

  afterAll(async () => {
    await session?.close();
  });

  it("lists guides for New York City and reads the first one", async () => {
    const { ctx } = must(session);
    const search = await searchGuides(ctx, { destination: "New York City" });
    expect(search.isError).toBeUndefined();
    const body = JSON.parse(must(search.content[0]).text) as GuidesReply;
    expect(body.kind).toBe("guides");
    expect(body.guides.length).toBeGreaterThan(0);

    const firstKey = must(body.guides[0]).guide_key;
    expect(typeof firstKey).toBe("string");
    expect(firstKey.length).toBeGreaterThan(0);

    const guide = await getGuide(ctx, { guide_key: firstKey });
    expect(guide.isError).toBeUndefined();
    expect(must(guide.content[0]).text.length).toBeGreaterThan(50);
  }, 30_000);
});
