// Seeded random adds while a second client removes and moves days, lists, checklists and what was
// just added: whatever a reply says went in is there, where it says and with its note and time,
// and nothing is called added or missing that is not so. Run longer with RANDOM_RUNS, and replay
// one seed with RANDOM_SEED=<n> RANDOM_RUNS=1.
import { beforeEach, expect, it, vi } from "vitest";
import type { Component } from "../../support/json0-document.ts";
import { skipLagWaits, startWorld } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import { CATALOG, KEY, lisbonTrip, S } from "../../support/trips.ts";
import type { Block, Section, TripPlan } from "../../../src/types.ts";

const FIRST = Number(process.env["RANDOM_SEED"] ?? 1);
const RUNS = Number(process.env["RANDOM_RUNS"] ?? 40);

beforeEach(skipLagWaits);

/** mulberry32 */
function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return (n: number) => Math.floor(next() * n);
}

/** A list or day an add goes into. */
interface Home {
  is: (section: Section) => boolean;
}

// By id, as removals shift the indices
const id = (index: number) => must(lisbonTrip().itinerary.sections[index]).id;
const at = (index: number): Home => ({ is: (s) => s.id === id(index) });
const ofType = (type: string): Home => ({ is: (s) => s.type === type });
const ELSEWHERE = id(S.sights);
const ITEM = "Umbrella";

const booking = {
  depart_date: "2026-05-04",
  depart_time: "08:00",
  arrive_date: "2026-05-04",
  arrive_time: "11:00",
};
const rental = {
  pickup_location: "Airport Rentals",
  dropoff_location: "Airport Rentals",
  pickup_date: "2026-05-03",
  pickup_time: "09:00",
  dropoff_date: "2026-05-05",
  dropoff_time: "18:00",
};
const stay = { hotel: "Avenida", check_in: "2026-05-03", check_out: "2026-05-05" };
const timed = { note: "go", start_time: "12:00" };
const place = { place: "time out", day: "day 2" };

const ADDS: { tool: string; args: Record<string, unknown>; into: Home[] }[] = [
  { tool: "wanderlog_add_note", args: { text: "x", day: "day 2" }, into: [at(S.day2)] },
  { tool: "wanderlog_add_checklist", args: { items: ["x"], section: "Food" }, into: [at(S.food)] },
  {
    tool: "wanderlog_add_checklist",
    args: { items: [ITEM], existing: "Day one" },
    into: [at(S.day1)],
  },
  { tool: "wanderlog_add_place", args: { ...place, ...timed }, into: [at(S.day2)] },
  {
    tool: "wanderlog_add_place",
    args: { ...place, section: "Food", ...timed },
    into: [at(S.day2), at(S.food)],
  },
  { tool: "wanderlog_add_hotel", args: stay, into: [at(S.hotels)] },
  {
    tool: "wanderlog_add_transit",
    args: { type: "train", carrier: "CP", from: "Santa Apolonia", to: "Campanha", ...booking },
    into: [ofType("transit")],
  },
  { tool: "wanderlog_add_car_rental", args: rental, into: [ofType("rentalCars")] },
];

const known = new Set(lisbonTrip().itinerary.sections.flatMap((s) => s.blocks.map((b) => b.id)));

/** Where what an add made is now: its new blocks, or the checklist holding its new item. */
function ours(trip: TripPlan) {
  return trip.itinerary.sections.flatMap((section, s) =>
    section.blocks.flatMap((block: Block, b) =>
      !known.has(block.id) || JSON.stringify(block).includes(ITEM)
        ? [{ section, block, p: ["itinerary", "sections", s, "blocks", b] }]
        : [],
    ),
  );
}

const noted = (block: Block) =>
  JSON.stringify(block).includes('"go') &&
  (block as unknown as { startTime?: string }).startTime === "12:00";

async function run(seed: number) {
  const below = generator(seed);
  const w = await startWorld(lisbonTrip());
  w.fake.places = CATALOG;
  await w.call("wanderlog_get_trip", { trip_key: KEY });
  const add = must(ADDS[below(ADDS.length)]);
  const what = below(3);

  const disturb = (trip: TripPlan): Component[] => {
    const { sections } = trip.itinerary;
    if (what === 0) {
      const home = must(add.into[below(add.into.length)]);
      const index = sections.findIndex((s) => home.is(s));
      return index < 0 ? [] : [{ p: ["itinerary", "sections", index], ld: sections[index] }];
    }
    // The newest block, or the checklist the items go to, whether they are in it yet or not
    const found =
      add.args["existing"] === undefined
        ? ours(trip)[0]
        : sections.flatMap((section, s) =>
            section.blocks.flatMap((block, b) =>
              block.type === "checklist"
                ? [{ section, block, p: ["itinerary", "sections", s, "blocks", b] }]
                : [],
            ),
          )[0];
    if (!found || found.section.id === ELSEWHERE) return [];
    const out = { p: found.p, ld: found.block };
    if (what === 1) return [out];
    const to = sections.findIndex((s) => s.id === ELSEWHERE);
    return [out, { p: ["itinerary", "sections", to, "blocks", 0], li: found.block }];
  };

  // Some ops go by untouched first: a call with a note and times sends several
  for (let i = below(4); i > 0; i--) w.fake.beforeNextOp(() => undefined);
  if (below(2) === 0) w.fake.editAfterNextAck(disturb);
  else {
    const deliveries = below(2);
    w.fake.beforeNextOp(() => {
      const theirs = disturb(w.fake.trip(KEY));
      if (theirs.length > 0) w.fake.editAsOtherClient(KEY, theirs, deliveries);
    });
  }

  const reply = await w.call(add.tool, { trip_key: KEY, ...add.args });
  const found = ours(w.fake.trip(KEY));
  const told = `${add.tool} ${reply.text}`;
  const wanted = add.into.length;
  const astray = found.filter((one) => !add.into.some((home) => home.is(one.section)));
  const bare = add.args["note"] === undefined ? [] : found.filter((one) => !noted(one.block));
  expect(found.length, told).toBeLessThanOrEqual(wanted);

  if (!reply.isError) {
    expect(found.length, told).toBe(wanted);
    expect(bare, told).toEqual([]);
    expect(reply.text.includes("Someone moved"), told).toBe(astray.length > 0);
  } else if (!reply.text.includes("Could not confirm")) {
    // Every other error says what is not there, and it is not
    expect(reply.text, told).toMatch(/not added|not in the trip|not on the copy/);
    if (/not added|not in the trip/.test(reply.text)) {
      expect(found.length, told).toBeLessThan(wanted);
    }
    if (reply.text.includes("not on the copy")) {
      expect(bare.length, told).toBeGreaterThan(0);
    } else {
      expect(bare, told).toEqual([]);
    }
  }
  // An error may rightly have dropped the cached copy
  if (!reply.isError) await w.expectInSync(KEY);
  // A call may send fewer ops than were queued for
  (w.fake as unknown as { opFaults: unknown[] }).opFaults.length = 0;
  // Thousands of seeds would otherwise use up the machine's ports
  await w.close();
}

it(
  "says of an add only what is so, while another client removes and moves",
  async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
      try {
        await run(seed);
      } catch (cause) {
        throw new Error(`failed with RANDOM_SEED=${String(seed)}: ${String(cause)}`, { cause });
      }
    }
  },
  120_000 + RUNS * 100,
);
