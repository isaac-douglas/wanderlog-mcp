import { afterAll, beforeAll, expect, it } from "vitest";
import { addPlace } from "../../src/tools/add-place.ts";
import { getGuide } from "../../src/tools/get-guide.ts";
import { findGuides } from "../../src/tools/search-guides.ts";
import { findHotels, searchHotels } from "../../src/tools/search-hotels.ts";
import { searchPlaces } from "../../src/tools/search-places.ts";
import type { GuideSummary } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

/** Search complaints. Live data changes, so each reply is checked for its shape alone. */
let session: LiveSession | undefined;
let tripKey = "";

beforeAll(async () => {
  session = await openLiveSession();
  tripKey = await session.createTrip({
    label: "gap-search",
    destination: "Lisbon",
    start: "2099-03-01",
    end: "2099-03-02",
  });
});

afterAll(async () => {
  await session?.close();
});

const context = () => must(session).ctx;
const day = (ahead: number) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);

it.each(["coffee", "sushi restaurant"])(
  "finds places for %s",
  async (query) => {
    const result = await searchPlaces(context(), {
      trip_key: tripKey,
      query,
      response_format: "detailed",
    });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("place_id: ");
  },
  30_000,
);

it.each(["Belém Tower", "Oceanário de Lisboa"])(
  "adds by name what search_places finds: %s",
  async (name) => {
    const found = await searchPlaces(context(), { trip_key: tripKey, query: name });
    expect(must(found.content[0]).text).toMatch(/^1\. /);
    const added = await addPlace(context(), { trip_key: tripKey, place: name });
    expect(added.isError, must(added.content[0]).text).toBeFalsy();
  },
  60_000,
);

it("takes the destination named over a more popular one inside its name", async (test) => {
  const name = "North Las Vegas";
  const geos = await context().rest.geoAutocomplete(name);
  test.skip(!geos.some((geo) => geo.name === name), "Wanderlog has no geo of that exact name");

  const found = await findHotels(context(), {
    destination: name,
    check_in: day(30),
    check_out: day(32),
    limit: 1,
  });
  expect(found.geo.name).toBe(name);
}, 60_000);

it("lists a line and at most one link per offer, priced per night in whole cents", async () => {
  const reply = async (response_format: "concise" | "detailed") => {
    const result = await searchHotels(context(), {
      destination: "Bangkok",
      check_in: day(30),
      check_out: day(32),
      limit: 20,
      response_format,
    });
    expect(result.isError).toBeFalsy();
    return must(result.content[0]).text;
  };
  const concise = await reply("concise");
  const offers = concise.split("\n").filter((line) => /^\d+\. /.test(line));

  expect(offers.length).toBeGreaterThan(0);
  for (const line of offers) expect(line.match(/https?:\/\//g)?.length ?? 0).toBeLessThanOrEqual(1);
  expect(offers.some((line) => /[A-Z]{3} [\d.]+\/(night|month)/.test(line))).toBe(true);
  // Three or more decimals on a price, links aside
  expect(concise.replace(/https?:\/\/\S+/g, "")).not.toMatch(/[A-Z]{3} \d+\.\d{3}/);
  expect(concise.length).toBeLessThan((await reply("detailed")).length);
  // Two city searches, each of which may take its whole 40 s
}, 120_000);

it("heads a guide without dates with no missing value", async (test) => {
  for (const destination of ["New York City", "Bangkok"]) {
    const body = (await findGuides(context(), { destination })) as unknown as {
      guides?: GuideSummary[];
    };
    for (const { guide_key } of (body.guides ?? []).slice(0, 10)) {
      const reply = await getGuide(context(), { guide_key });
      const header = must(must(reply.content[0]).text.split("\n\n")[1]).split("\n")[0];
      // Dated guides give their range there
      if (must(header).includes("→")) continue;
      expect(header).not.toMatch(/\b(null|undefined|NaN)\b/);
      return;
    }
  }
  test.skip(true, "No guide without dates among those read");
}, 120_000);
