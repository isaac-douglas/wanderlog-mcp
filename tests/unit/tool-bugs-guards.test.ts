import { describe, expect, it } from "vitest";
import { createTrip } from "../../src/tools/create-trip.ts";
import type { PlaceBlock, TripPlan } from "../../src/types.ts";
import { startWorld, type World } from "../support/harness.ts";
import { must } from "../support/must.ts";
import { reply, toolContext } from "../support/tool-context.ts";
import { blocksOf, KEY, LISBON, lisbonTrip, S } from "../support/trips.ts";

/** The trip with the fields of one block replaced by whatever Wanderlog might hold. */
function withBlock(section: number, fields: object): TripPlan {
  const trip = lisbonTrip();
  Object.assign(must(blocksOf(trip, section)[0]), fields);
  return trip;
}

const firstPlace = (w: World): string =>
  (must(blocksOf(must(w.fake.trips.get(KEY)).doc, S.day1)[0]) as PlaceBlock).place.name;

describe("a stored time that cannot be compared", () => {
  it.each(["0800", "08:00:00", " 08:00"])("%j does not block a new start", async (endTime) => {
    const w = await startWorld(withBlock(S.day1, { startTime: undefined, endTime }));

    const result = await w.call("wanderlog_annotate_place", {
      trip_key: KEY,
      place: firstPlace(w),
      start_time: "10:00",
    });

    expect(result).toMatchObject({ isError: false });
  });

  it("does not check a stored backwards window when only a note is set", async () => {
    const w = await startWorld(withBlock(S.day1, { startTime: "12:00", endTime: "09:00" }));

    const result = await w.call("wanderlog_annotate_place", {
      trip_key: KEY,
      place: firstPlace(w),
      note: "Hi",
    });

    expect(result).toMatchObject({ isError: false });
  });
});

describe("a flight whose endpoints are only text", () => {
  it.each([
    { depart_date: "2026-05-03" },
    { depart_date: "2026-05-03", depart_time: "08:00" },
    { arrive_date: "2026-05-04" },
    { arrive_time: "09:00" },
  ])("can be given %j alone", async (change) => {
    const w = await startWorld(withBlock(S.flights, { depart: "EWR", arrive: "LIS" }));

    const result = await w.call("wanderlog_edit_flight", {
      trip_key: KEY,
      flight: "TP202",
      ...change,
    });

    expect(result).toMatchObject({ isError: false });
  });
});

describe("a flight too incomplete to order in time", () => {
  it.each([
    { depart: { date: "2026-02-30" }, arrive: { time: "99:99" } },
    { depart: { date: "2026-02-30" }, arrive: { date: "2026-05-04" } },
    { depart: { date: "2026-02-30" }, arrive: { date: "2026-05-04", time: "09:00" } },
    { depart: {}, arrive: { date: "2026-02-30", time: "09:00" } },
  ])("is not refused for a stored value it cannot compare: %j", async (stored) => {
    const w = await startWorld(withBlock(S.flights, stored));

    const result = await w.call("wanderlog_edit_flight", {
      trip_key: KEY,
      flight: "1st flight",
      confirmation_number: "ABC123",
    });

    expect(result).toMatchObject({ isError: false });
  });
});

describe("edit_flight with the values it already has", () => {
  it("sends nothing", async () => {
    const w = await startWorld(lisbonTrip());

    const result = await w.call("wanderlog_edit_flight", {
      trip_key: KEY,
      flight: "TP202",
      depart_date: "2026-05-03",
      arrive_time: "20:00",
    });

    expect(result.text).toContain("already has those values; nothing changed");
  });
});

describe("a trip with no journal yet", () => {
  it("is given one with the summary", async () => {
    const trip = lisbonTrip();
    delete trip.itinerary.journal;
    const w = await startWorld(trip);

    await w.call("wanderlog_edit_journal", { trip_key: KEY, new_summary: "Fine" });

    expect(w.fake.trips.get(KEY)?.doc.itinerary.journal).toStrictEqual({ summary: "Fine" });
  });
});

describe("a trip with no default list", () => {
  it("still calls another system section one", async () => {
    const trip = lisbonTrip();
    trip.itinerary.sections.splice(S.places, 1);
    const hotels = must(trip.itinerary.sections.find((s) => s.type === "hotels"));
    const w = await startWorld(trip);

    const result = await w.call("wanderlog_update_section", {
      trip_key: KEY,
      section: hotels.heading,
      heading: "Beds",
    });

    expect(result.text).toContain("is a system section and cannot be renamed");
  });
});

describe("create_trip with no key in the reply", () => {
  it("says how to find out whether the trip exists", async () => {
    const world = toolContext(lisbonTrip());
    world.ctx.rest.geoAutocomplete = () => Promise.resolve([LISBON as never]);
    world.ctx.rest.createTrip = () => Promise.resolve({ key: "", title: "" } as never);

    const result = await createTrip(world.ctx, {
      destination: "Lisbon",
      start_date: "2026-05-03",
      end_date: "2026-05-05",
    });

    expect(reply(result).text).toBe(
      "Wanderlog returned no key for the new trip, so it is not known whether the trip was created\n\nCheck wanderlog_list_trips before creating it again, so that it is not made twice.",
    );
  });
});
