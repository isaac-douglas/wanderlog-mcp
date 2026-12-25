// What the add tools say when someone removes or moves things just as they add to them.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realSetTimeout, skipLagWaits, startWorld } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import { CATALOG, KEY, lisbonTrip, S } from "../../support/trips.ts";
import type { TripPlan } from "../../../src/types.ts";

beforeEach(skipLagWaits);

/** The waits before a throttled op log is asked for again, as well as the lag waits. */
function skipThrottleWaits(): void {
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (fn: () => void, ms?: number, ...args: []) =>
      realSetTimeout(fn, ms === 2_000 || ms === 4_000 ? 0 : ms, ...args),
  );
}

const trip_key = KEY;

async function world() {
  const w = await startWorld(lisbonTrip());
  w.fake.places = CATALOG;
  await w.call("wanderlog_get_trip", { trip_key });
  return w;
}
type W = Awaited<ReturnType<typeof world>>;

const sections = (trip: TripPlan) => trip.itinerary.sections;

/** Someone removes a section, told to nobody yet, just as our next op arrives. */
const removedAsWeWrite = (w: W, index: number, passing = 0) => {
  for (let i = 0; i < passing; i++) w.fake.beforeNextOp(() => undefined);
  w.fake.beforeNextOp(() => {
    const ld = sections(w.fake.trip(KEY))[index];
    w.fake.editAsOtherClient(KEY, [{ p: ["itinerary", "sections", index], ld }], 0);
  });
};

/** The newest block, which is in none of the fixture's sections. */
function newBlock(trip: TripPlan) {
  const known = new Set(sections(lisbonTrip()).flatMap((s) => s.blocks.map((b) => b.id)));
  for (const [s, section] of sections(trip).entries()) {
    const b = section.blocks.findIndex((block) => !known.has(block.id));
    if (b >= 0) return { block: section.blocks[b], p: ["itinerary", "sections", s, "blocks", b] };
  }
  throw new Error("no new block");
}

const moveNewBlock = (to: number) => (trip: TripPlan) => {
  const { block, p } = newBlock(trip);
  return [
    { p, ld: block },
    { p: ["itinerary", "sections", to, "blocks", 0], li: block },
  ];
};

const again = "\n\nCheck the trip with wanderlog_get_trip before adding it again.";
const gone = (where: string, what: string) => ({
  isError: true,
  text: `${where} was removed at the same moment, so ${what} was not added.${again}`,
});
const day2 = "day 2026-05-04";
const food = 'section "Food"';

const flight = {
  airline: "TP",
  flight_number: "202",
  depart_airport: "JFK",
  arrive_airport: "LIS",
  depart_date: "2026-05-02",
  depart_time: "20:00",
  arrive_date: "2026-05-03",
  arrive_time: "08:00",
};
const stay = { check_in: "2026-05-03", check_out: "2026-05-05" };
const train = {
  type: "train",
  carrier: "CP",
  from: "Santa Apolonia",
  to: "Campanha",
  depart_date: "2026-05-04",
  depart_time: "08:00",
  arrive_date: "2026-05-04",
  arrive_time: "11:00",
};
const car = {
  pickup_location: "Airport Rentals",
  dropoff_location: "Airport Rentals",
  pickup_date: "2026-05-03",
  pickup_time: "09:00",
  dropoff_date: "2026-05-05",
  dropoff_time: "18:00",
};
const expense = { amount: 5, currency: "eur", category: "food", description: "Pastry" };
const journal = { place: "Belem", time: "10:00" };

const listAdds = [
  ["wanderlog_add_note", { text: "x", day: "day 2" }, S.day2, day2, "the note"],
  ["wanderlog_add_checklist", { items: ["x"], section: "Food" }, S.food, food, "the checklist"],
  ["wanderlog_add_place", { place: "time out", day: "day 2" }, S.day2, day2, "Time Out Market"],
  [
    "wanderlog_add_hotel",
    { hotel: "Avenida", ...stay },
    S.hotels,
    'section "Hotels and lodging"',
    "Hotel Avenida",
  ],
  ["wanderlog_add_flight", flight, S.flights, 'section "Flights"', "the flight"],
] as const;

describe("a day or list removed just as something is added to it", () => {
  it.each(listAdds)("%s says it was not added", async (tool, args, index, where, what) => {
    const w = await world();
    removedAsWeWrite(w, index);
    expect(await w.call(tool, { trip_key, ...args })).toEqual(gone(where, what));
    await w.expectInSync(KEY);
  });

  it.each(listAdds)(
    "%s says so when it went just after",
    async (tool, args, index, where, what) => {
      const w = await world();
      w.fake.editAfterNextAck((trip) => [
        { p: ["itinerary", "sections", index], ld: sections(trip)[index] },
      ]);
      expect(await w.call(tool, { trip_key, ...args })).toEqual(gone(where, what));
    },
  );

  it.each([
    ["wanderlog_add_transit", train, 'section "Transit"', "the train leg"],
    ["wanderlog_add_car_rental", car, 'section "Rental cars"', "the rental car"],
  ])("%s says so of the section an earlier call made", async (tool, args, where, what) => {
    const w = await world();
    await w.call(tool, { trip_key, ...args });
    removedAsWeWrite(w, sections(w.fake.trip(KEY)).length - 1);
    expect(await w.call(tool, { trip_key, ...args })).toEqual(gone(where, what));
  });

  const checklist = { trip_key, existing: "Day one", items: ["Keys"] };

  it("says new checklist items were not added when their day goes", async () => {
    const w = await world();
    removedAsWeWrite(w, S.day1);
    expect(await w.call("wanderlog_add_checklist", checklist)).toEqual({
      isError: true,
      text: `day 2026-05-03 was removed at the same moment, so the new checklist items were not added.${again}`,
    });
  });

  // A throttled log leaves the ack to stand, so only the reply can notice the removal
  type Holds = Record<string, Record<string, unknown[]>>;
  const last = (holder: string, list: string) => (trip: TripPlan) => {
    const items = must((trip.itinerary as unknown as Holds)[holder]?.[list]);
    return { p: ["itinerary", holder, list, items.length - 1], ld: items.at(-1) };
  };
  const lastSection = (trip: TripPlan) => ({
    p: ["itinerary", "sections", sections(trip).length - 1],
    ld: sections(trip).at(-1),
  });

  it.each([
    ["wanderlog_add_expense", expense, last("budget", "expenses"), "the expense"],
    ["wanderlog_add_journal", journal, last("journal", "stops"), "the journal stop"],
    ["wanderlog_add_section", { heading: "Bars" }, lastSection, "the section"],
  ])("%s says so when it was removed unchecked", async (tool, args, removal, what) => {
    const w = await world();
    w.fake.rateLimitNextFetches(3);
    skipThrottleWaits();
    const apply = w.ctx.tripCache.applyLocalOp.bind(w.ctx.tripCache);
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementationOnce((key, ops, version) => {
      apply(key, ops, version);
      w.fake.editAsOtherClient(KEY, [removal(w.fake.trip(KEY))]);
    });
    expect(await w.call(tool, { trip_key, ...args })).toEqual({
      isError: true,
      text: `someone removed ${what} at the same moment, so it is not in the trip.${again}`,
    });
  });

  it.each([
    ["wanderlog_add_expense", expense],
    ["wanderlog_add_journal", journal],
    ["wanderlog_add_section", { heading: "Bars" }],
  ])("%s says nothing of it when nobody else writes", async (tool, args) => {
    const w = await world();
    expect((await w.call(tool, { trip_key, ...args })).isError).toBe(false);
  });

  // The write check cannot tell these from a write the service lost, and says so
  const unconfirmed = {
    isError: true,
    text: "Could not confirm that Wanderlog saved this change.\n\nLook at the trip with wanderlog_get_trip before trying again, so the change is not made twice.",
  };

  it("leaves it unconfirmed when only the new block is removed", async () => {
    const w = await world();
    w.fake.editAfterNextAck((trip) => {
      const { block, p } = newBlock(trip);
      return [{ p, ld: block }];
    });
    const reply = await w.call("wanderlog_add_note", { trip_key, text: "x", day: "day 2" });
    expect(reply).toEqual(unconfirmed);
  });

  it("says so when the new block is removed before its times can follow", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => undefined);
    w.fake.beforeNextOp(() => {
      const { block, p } = newBlock(w.fake.trip(KEY));
      w.fake.editAsOtherClient(KEY, [{ p, ld: block }], 0);
    });
    const reply = await w.call("wanderlog_add_place", {
      trip_key,
      place: "time out",
      day: "day 2",
      start_time: "12:00",
    });
    expect(reply).toEqual({
      isError: true,
      text: `someone removed Time Out Market at the same moment, so it is not in the trip.${again}`,
    });
  });

  it.each([
    ["wanderlog_add_note", { text: "x", day: "day 2" }, 'Added note "x" to day 2026-05-04'],
    [
      "wanderlog_add_place",
      { place: "time out", day: "day 2" },
      "Added Time Out Market to day 2026-05-04",
    ],
  ])("%s counts a moved block as added, and says where it is", async (tool, args, added) => {
    const w = await world();
    w.fake.editAfterNextAck(moveNewBlock(S.food));
    expect(await w.call(tool, { trip_key, ...args })).toEqual({
      isError: false,
      text: `${added} in "Lisbon Getaway". Someone moved it to ${food} at the same moment.`,
    });
  });
});

describe("one call adding a place to a day and to a list", () => {
  const args = { trip_key, place: "time out", day: "day 2", section: "Food" };
  const partly = (kept: string, lost: string) => ({
    isError: true,
    text: `Only part of the change was saved: Time Out Market was added to ${kept}, but ${lost} was removed at the same moment, so Time Out Market was not added.${again}`,
  });

  it.each([
    ["the day is removed during its own write", S.day2, 0, partly(food, day2)],
    ["the list is removed before its write", S.food, 0, partly(day2, food)],
    ["the list is removed during its own write", S.food, 1, partly(day2, food)],
    ["the day is removed during the list's write", S.day2, 1, partly(food, day2)],
  ])("says what survived when %s", async (_, index, passing, expected) => {
    const w = await world();
    removedAsWeWrite(w, index, passing);
    expect(await w.call("wanderlog_add_place", args)).toEqual(expected);
  });

  it("says so when both are gone", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => {
      for (const index of [S.day2, S.food]) {
        const ld = sections(w.fake.trip(KEY))[index];
        w.fake.editAsOtherClient(KEY, [{ p: ["itinerary", "sections", index], ld }], 0);
      }
    });
    expect(await w.call("wanderlog_add_place", args)).toEqual({
      isError: true,
      text: `${day2} was removed at the same moment, so Time Out Market was not added; and ${food} was removed at the same moment, so Time Out Market was not added.${again}`,
    });
  });

  it.each([
    ["a note", { note: "Go early" }],
    ["times", { start_time: "12:00" }],
  ])("goes on to the next place when the first is gone before %s can follow", async (_, extra) => {
    const w = await world();
    removedAsWeWrite(w, S.day2);
    expect(await w.call("wanderlog_add_place", { ...args, ...extra })).toEqual(partly(food, day2));
    await w.expectInSync(KEY);
  });
});
