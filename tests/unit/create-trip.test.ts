import { describe, expect, it } from "vitest";
import { createTrip } from "../../src/tools/create-trip.ts";
import { failure, reply, success, toolContext } from "../support/tool-context.ts";
import { lisbonTrip } from "../support/trips.ts";

const LISBON = { id: 55, name: "Lisbon", countryName: "Portugal", latitude: 0, longitude: 0 };

function setup(geos: object[] = [LISBON], key = "newkey") {
  const asked: string[] = [];
  const created: unknown[] = [];
  const { ctx } = toolContext(lisbonTrip(), {
    rest: {
      geoAutocomplete: (query: string) => {
        asked.push(query);
        return Promise.resolve(geos);
      },
      createTrip: (args: unknown) => {
        created.push(args);
        return Promise.resolve({ key, viewKey: "v", id: 1, title: "Trip to Lisbon" });
      },
    },
  });
  return { ctx, asked, created };
}

const DATES = { destination: "lisbon", start_date: "2026-05-03", end_date: "2026-05-05" };

const created = (where: string, rest = "(3 days). Key: newkey") =>
  [
    `Created "Trip to Lisbon" for ${where}. Dates: 2026-05-03 → 2026-05-05 ${rest}`,
    "",
    "Now build the itinerary. For each day, follow this pattern:",
    "  1. wanderlog_add_place — add 3-5 places (attractions, food, activities)",
    "  2. wanderlog_add_note — add a note after each place with transit directions, practical tips, or local advice",
    '  3. wanderlog_add_checklist — add a day-specific task list if useful (e.g. "bring cash", "book ahead")',
    "Also call wanderlog_add_hotel for accommodation, and wanderlog_add_checklist (no day) for a packing list.",
    "A great itinerary interleaves places and notes — don't add all places first and skip the notes.",
  ].join("\n");

describe("create_trip", () => {
  it("creates a private, untitled trip for the best match and says how to build it", async () => {
    const world = setup([LISBON, { ...LISBON, id: 56, name: "Other" }]);

    const result = await createTrip(world.ctx, DATES);

    expect(reply(result)).toEqual(success(created("Lisbon, Portugal")));
    expect(world.asked).toEqual(["lisbon"]);
    expect(world.created).toEqual([
      {
        geoIds: [55],
        startDate: "2026-05-03",
        endDate: "2026-05-05",
        title: null,
        privacy: "private",
      },
    ]);
  });

  it("passes on a title and privacy", async () => {
    const world = setup();

    await createTrip(world.ctx, { ...DATES, title: "Spring", privacy: "friends" });

    expect(world.created).toEqual([
      expect.objectContaining({ title: "Spring", privacy: "friends" }) as object,
    ]);
  });

  it.each([
    ["a state and country", { stateName: "Estremadura" }, "Lisbon, Estremadura, Portugal"],
    ["no country", { countryName: undefined }, "Lisbon"],
    ["a null country", { countryName: null }, "Lisbon"],
    ["a padded country", { countryName: "Portugal " }, "Lisbon, Portugal"],
    [
      "a comma in the name and no country",
      { name: "Washington, D.C.", countryName: null },
      "Washington, D.C.",
    ],
    ["an unspaced comma and no country", { name: "A,B", countryName: null }, "A,B"],
  ])("labels a place with %s", async (_case, change, label) => {
    const world = setup([{ ...LISBON, ...change }]);

    expect(reply(await createTrip(world.ctx, DATES))).toEqual(success(created(label)));
  });

  // Known bug (docs/findings.md): the missing country is printed
  it.fails("leaves a missing country out after a state", async () => {
    const world = setup([{ ...LISBON, stateName: "Estremadura", countryName: null }]);

    expect(reply(await createTrip(world.ctx, DATES))).toEqual(
      success(created("Lisbon, Estremadura")),
    );
  });

  // Known bug (docs/findings.md): reported as a trip created with "(0 days). Key: "
  it.fails("reports an error when Wanderlog returns no key", async () => {
    const world = setup([LISBON], "");

    expect(reply(await createTrip(world.ctx, DATES)).isError).toBe(true);
  });

  it("allows a one-day trip", async () => {
    const world = setup();

    const result = await createTrip(world.ctx, { ...DATES, end_date: "2026-05-03" });

    // "1 days" is a known cosmetic bug, so either wording will do
    expect(reply(result).text).toMatch(/2026-05-03 → 2026-05-03 \(1 days?\)/);
  });

  it("refuses an end before the start without searching", async () => {
    const world = setup();

    const result = await createTrip(world.ctx, { ...DATES, end_date: "2026-05-02" });

    expect(reply(result)).toEqual(
      failure("end_date (2026-05-02) is before start_date (2026-05-03)"),
    );
    expect(world.asked).toEqual([]);
  });

  it("refuses an unknown destination without creating anything", async () => {
    const world = setup([]);

    expect(reply(await createTrip(world.ctx, DATES))).toEqual(
      failure('No location found for "lisbon"\n\nTry a more specific or well-known place name.'),
    );
    expect(world.created).toEqual([]);
  });
});
