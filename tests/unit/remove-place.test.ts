import { describe, expect, it, vi } from "vitest";
import type { Section, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { KEY, lisbonTrip, placeBlock, S } from "../support/trips.ts";
import {
  blockPath,
  failed,
  ok,
  sentOps,
  toolWorld,
  type ToolWorld,
} from "../support/tool-world.ts";

const remove = (w: ToolWorld, place_ref: string) =>
  w.call("wanderlog_remove_place", { trip_key: KEY, place_ref });
const removed = (what: string, from: string) =>
  ok(`Removed ${what} from ${from} in "Lisbon Getaway".`);

const section = (trip: TripPlan, index: number): Section => must(trip.itinerary.sections[index]);

/** A trip with `count` places called Kiosk on day 2. */
function kiosks(count: number): TripPlan {
  const trip = lisbonTrip();
  for (let i = 0; i < count; i++) section(trip, S.day2).blocks.push(placeBlock(900 + i, "Kiosk"));
  return trip;
}

const retry = (name: string) =>
  `Call this tool again with an ordinal to pick one, e.g. place_ref: "1st ${name}" or "last ${name}". You can also combine with a day filter, e.g. "2nd ${name} on day 2".`;

describe("removePlace", () => {
  it.each<[string, number, number, string, string]>([
    ["Belem Tower", S.day1, 0, "Belem Tower", "day 2026-05-03"],
    ["Aquarium", S.places, 1, "Aquarium", '"Places to visit"'],
    ["the hotel", S.hotels, 0, "Bairro Hotel", '"Hotels and lodging"'],
    ["the flight", S.flights, 0, "flight block", '"Flights"'],
  ])("removes %s and says where it was", async (ref, at, index, what, from) => {
    const w = await toolWorld();
    const block = must(section(w.before, at).blocks[index]);

    expect(await remove(w, ref)).toEqual(removed(what, from));
    expect(sentOps(w)).toEqual([[{ p: blockPath(at, index), ld: block }]]);
    w.expectTrip(w.before, (t) => void section(t, at).blocks.splice(index, 1));
  });

  it.each<[string, (s: Section) => void, string]>([
    ["a dated list by its heading", (s) => void (s.date = "2026-05-03"), '"Food"'],
    ["an undated day by its heading", (s) => void (s.mode = "dayPlan"), '"Food"'],
  ])("names %s", async (_what, change, from) => {
    const trip = lisbonTrip();
    section(trip, S.food).blocks.push(placeBlock(901, "Kiosk"));
    change(section(trip, S.food));
    const w = await toolWorld(trip);

    expect(await remove(w, "Kiosk")).toEqual(removed("Kiosk", from));
  });

  // BUG: formatLocation falls back to the section's internal type, so an untitled list is
  // reported as "normal" (or "section"), which no tool accepts as a section name
  it.fails.each<[string, (s: Section) => void]>([
    ["its internal type", () => undefined],
    ["a stand-in word", (s) => void Reflect.deleteProperty(s, "type")],
  ])("does not call an untitled list by %s", async (_what, change) => {
    const trip = lisbonTrip();
    section(trip, S.food).blocks.push(placeBlock(901, "Kiosk"));
    section(trip, S.food).heading = "";
    change(section(trip, S.food));
    const w = await toolWorld(trip);

    expect((await remove(w, "Kiosk")).text).not.toMatch(/from "(normal|section)"/);
  });

  it("says how to recover when nothing matches", async () => {
    const w = await toolWorld();
    const result = await remove(w, "Louvre");
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      "Place 'Louvre' not found\n\nTry a more specific name or use wanderlog_search_places",
    );
    expect(sentOps(w)).toEqual([]);
  });

  /** Two dated hotels, filed latest first. */
  const twoHotels = (dated = true) => {
    const trip = lisbonTrip();
    section(trip, S.hotels).blocks = [
      ["Late", "2026-05-05"],
      ["Early", "2026-05-03"],
    ].map(([name, checkIn], i) => ({
      ...placeBlock(900 + i, String(name)),
      hotel: {
        checkIn: dated ? String(checkIn) : null,
        checkOut: null,
        travelerNames: [],
        confirmationNumber: null,
      },
    }));
    return trip;
  };

  it("lists both hotels for 'the hotel', with ordinals that count by date", async () => {
    const w = await toolWorld(twoHotels());

    const result = await remove(w, "the hotel");

    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      '  1. Early (check-in 2026-05-03) — "Hotels and lodging" (1st)\n  2. Late (check-in 2026-05-05) — "Hotels and lodging" (2nd)',
    );
    expect(result.text).toContain('or the ordinal shown before "the hotel"');
    expect(sentOps(w)).toEqual([]);
  });

  it("offers no ordinal when the hotels cannot be ordered", async () => {
    const w = await toolWorld(twoHotels(false));

    const result = await remove(w, "the hotel");

    expect(result.text).not.toContain("(1st)");
    expect(result.text).not.toContain("ordinal");
    expect(result.text).toContain("full name");
    expect(sentOps(w)).toEqual([]);
  });

  it("numbers every candidate with the ordinal that picks it", async () => {
    const w = await toolWorld(kiosks(10));
    const lines = ["1st", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th", "9th", "10th"]
      .map((nth, i) => `  ${String(i + 1)}. Kiosk — day 2026-05-04 (${nth})`)
      .join("\n");

    expect(await remove(w, "Kiosk")).toEqual(
      failed(`"Kiosk" matches 10 places:\n${lines}\n\n${retry("Kiosk")}`),
    );
    expect(sentOps(w)).toEqual([]);
  });

  // BUG: resolvePlaceRef keeps ten candidates, and the reply counts those, not the matches
  it.fails("counts every match, not only the ones it lists", async () => {
    const w = await toolWorld(kiosks(12));
    expect((await remove(w, "Kiosk")).text).toContain('"Kiosk" matches 12 places');
  });

  it("does not report success if the block is still there", async () => {
    const w = await toolWorld();
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation(() => undefined);
    expect(await remove(w, "Castle")).toEqual(failed("Removed block is still present"));
  });

  it.each([{ trip_key: "" }, { place_ref: "" }])("refuses %j", async (args) => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_remove_place", {
      trip_key: KEY,
      place_ref: "Castle",
      ...args,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
