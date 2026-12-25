// Seeded random adds while a second client removes days and lists and moves what was just added:
// whatever a reply says went in is there, and where it says, and nothing is called added that is
// not. Run longer with RANDOM_RUNS, and replay one seed with RANDOM_SEED=<n> RANDOM_RUNS=1.
import { beforeEach, expect, it, vi } from "vitest";
import { skipLagWaits, startWorld } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import { CATALOG, KEY, lisbonTrip, S } from "../../support/trips.ts";
import type { Block, TripPlan } from "../../../src/types.ts";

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

// By id, as removals shift the indices
const id = (index: number) => must(lisbonTrip().itinerary.sections[index]).id;
const DAY = { id: id(S.day2), name: "day 2026-05-04" };
const FOOD = { id: id(S.food), name: 'section "Food"' };
const HOTELS = { id: id(S.hotels), name: 'section "Hotels and lodging"' };
const ELSEWHERE = { id: id(S.sights), name: "" };

const ADDS = [
  { tool: "wanderlog_add_note", args: { text: "x", day: "day 2" }, into: [DAY] },
  { tool: "wanderlog_add_checklist", args: { items: ["x"], section: "Food" }, into: [FOOD] },
  { tool: "wanderlog_add_place", args: { place: "time out", day: "day 2" }, into: [DAY] },
  {
    tool: "wanderlog_add_place",
    args: { place: "time out", day: "day 2", section: "Food", note: "go", start_time: "12:00" },
    into: [DAY, FOOD],
  },
  {
    tool: "wanderlog_add_hotel",
    args: { hotel: "Avenida", check_in: "2026-05-03", check_out: "2026-05-05" },
    into: [HOTELS],
  },
];

const known = new Set(lisbonTrip().itinerary.sections.flatMap((s) => s.blocks.map((b) => b.id)));
const newIn = (trip: TripPlan, section: number): Block[] =>
  trip.itinerary.sections.find((s) => s.id === section)?.blocks.filter((b) => !known.has(b.id)) ??
  [];

async function run(seed: number) {
  const below = generator(seed);
  const w = await startWorld(lisbonTrip());
  w.fake.places = CATALOG;
  await w.call("wanderlog_get_trip", { trip_key: KEY });
  const add = must(ADDS[below(ADDS.length)]);

  const disturb = (): void => {
    const trip = w.fake.trip(KEY);
    const { sections } = trip.itinerary;
    const index = sections.findIndex((s) => s.id === must(add.into[below(add.into.length)]).id);
    if (index >= 0) {
      const p = ["itinerary", "sections", index];
      w.fake.editAsOtherClient(KEY, [{ p, ld: sections[index] }], below(2));
    }
  };
  const move = (trip: TripPlan) => {
    for (const target of add.into) {
      const [block] = newIn(trip, target.id);
      const from = trip.itinerary.sections.findIndex((s) => s.id === target.id);
      if (!block) continue;
      const at = must(trip.itinerary.sections[from]).blocks.indexOf(block);
      const to = trip.itinerary.sections.findIndex((s) => s.id === ELSEWHERE.id);
      return [
        { p: ["itinerary", "sections", from, "blocks", at], ld: block },
        { p: ["itinerary", "sections", to, "blocks", 0], li: block },
      ];
    }
    return [];
  };

  // Some ops go by untouched first: a call with a note and times sends several
  for (let i = below(4); i > 0; i--) w.fake.beforeNextOp(() => undefined);
  const when = below(3);
  if (when === 0) w.fake.beforeNextOp(disturb);
  else if (when === 1) w.fake.editAfterNextAck(move);
  else {
    w.fake.beforeNextOp(() => undefined);
    w.fake.beforeNextOp(disturb);
  }

  const reply = await w.call(add.tool, { trip_key: KEY, ...add.args });
  const trip = w.fake.trip(KEY);
  const told = `${add.tool} ${reply.text}`;
  const moved = newIn(trip, ELSEWHERE.id).length;

  if (reply.isError) {
    // Every error here is one of the two that say which place lost it
    expect(reply.text, told).toContain("was removed at the same moment");
    for (const target of add.into) {
      const lost = reply.text.includes(`${target.name} was removed`);
      const there = newIn(trip, target.id).length;
      if (lost) expect(there, told).toBe(0);
      else expect(there + moved, told).toBeGreaterThan(0);
    }
  } else {
    const here = add.into.reduce((n, target) => n + newIn(trip, target.id).length, 0);
    expect(here + moved, told).toBe(add.into.length);
    expect(reply.text.includes("Someone moved it"), told).toBe(moved > 0);
  }
  await w.expectInSync(KEY);
  // A call may send fewer ops than were queued for
  (w.fake as unknown as { opFaults: unknown[] }).opFaults.length = 0;
}

it(
  "never says added of what is not there, while another client removes and moves",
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
