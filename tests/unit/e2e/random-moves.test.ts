// Random moves while another client inserts, removes, reorders and edits around them. Nothing may
// be lost, doubled or changed except by the other client. Run longer with RANDOM_RUNS, and replay
// one seed with RANDOM_SEED=<n> RANDOM_RUNS=1.
import { expect, it, vi } from "vitest";
import type { Block, TripPlan } from "../../../src/types.ts";
import { startWorld, type World } from "../../support/harness.ts";
import type { Component } from "../../support/json0-document.ts";
import { must } from "../../support/must.ts";
import { KEY, lisbonTrip, noteBlock, placeBlock, S } from "../../support/trips.ts";

const FIRST = Number(process.env["RANDOM_SEED"] ?? 1);
const RUNS = Number(process.env["RANDOM_RUNS"] ?? 40);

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

const PLACES = [
  { section: S.notes, to: { target_section: "Notes" } },
  { section: S.food, to: { target_section: "Food" } },
  { section: S.sights, to: { target_section: "Sights" } },
  { section: S.day1, to: { target_day: "day 1" } },
  { section: S.day2, to: { target_day: "day 2" } },
];

/** Notes are found by their text, so each gets a word of its own. */
const note = (id: number) => noteBlock(id, `q${String(id)}q\n`);

function seeded(below: (n: number) => number): TripPlan {
  const trip = lisbonTrip();
  for (let id = 1000; id < 1008; id++) {
    const { section } = must(PLACES[below(PLACES.length)]);
    must(trip.itinerary.sections[section]).blocks.push(note(id));
  }
  // The same name in several lists and days: an ordinal must count in the destination alone
  for (let id = 500; id < 508; id++) {
    const { section } = must(PLACES[1 + below(PLACES.length - 1)]);
    must(trip.itinerary.sections[section]).blocks.push(placeBlock(id, "Starbucks"));
  }
  return trip;
}

const blocks = (trip: TripPlan): Block[] => trip.itinerary.sections.flatMap((s) => s.blocks);
const byId = (all: Block[]) => [...all].sort((a, b) => a.id - b.id);

async function run(w: World, seed: number): Promise<number> {
  const below = generator(seed);
  w.fake.addTrip(seeded(below));
  const doc = () => must(w.fake.trips.get(KEY)).doc;
  const expected = new Map(blocks(doc()).map((block) => [block.id, structuredClone(block)]));
  let fresh = 2000;
  let moves = 0;

  for (let round = 0; round < 6; round++) {
    const notes = blocks(doc()).filter((block) => block.id >= 1000);
    const moved = must(notes[below(notes.length)]).id;
    const to = must(PLACES[below(PLACES.length)]);

    const others = (): Component[] => {
      const { section } = must(PLACES[below(PLACES.length)]);
      const list = must(doc().itinerary.sections[section]).blocks;
      const path = ["itinerary", "sections", section, "blocks"];
      const i = below(list.length);
      const block = list[i];
      const kind = block ? below(4) : 0;
      if (kind === 1 && block && block.id !== moved && block.id >= 1000) {
        expected.delete(block.id);
        return [{ p: [...path, i], ld: block }];
      }
      if (kind === 2) return [{ p: [...path, i], lm: below(list.length) }];
      if (kind === 3 && block?.type === "note" && block.id !== moved) {
        const held = must(expected.get(block.id)) as { text: { ops: { insert: string }[] } };
        held.text = { ops: [{ insert: `x${must(held.text.ops[0]).insert}` }] };
        return [{ p: [...path, i, "text"], t: "rich-text", o: [{ insert: "x" }] }];
      }
      const li = note(fresh++);
      expected.set(li.id, li);
      return [{ p: [...path, below(list.length + 1)], li }];
    };

    // Sometimes beside the n-th Starbucks of the destination, with nobody else editing
    const there = must(doc().itinerary.sections[to.section]).blocks;
    const cafes = there.filter((block) => block.id >= 500 && block.id < 508);
    const nth = below(cafes.length + 1);
    const anchor = cafes[nth];
    const side = below(2) === 0 ? "before" : "after";
    const alone = anchor !== undefined && below(2) === 0;
    if (!alone) {
      w.fake.beforeNextOp(() => {
        w.fake.editAsOtherClient(KEY, others());
      });
    }
    const result = await w.call("wanderlog_move_block", {
      trip_key: KEY,
      block: `q${String(moved)}q`,
      ...to.to,
      ...(alone
        ? { [side]: `${String(nth + 1)}th Starbucks` }
        : below(2) === 0
          ? {}
          : { position: 1 + below(3) }),
    });
    await w.fake.flush();
    // A position past the end, or one where it already is, sends nothing
    w.fake.clearFaults();

    // Across lists the block is either there or the call failed for a reason given beforehand
    if (result.isError) expect(result.text).toContain("is outside");
    if (alone) expect(result.isError, result.text).toBe(false);
    if (!result.isError) {
      moves++;
      const order = must(doc().itinerary.sections[to.section]).blocks.map((block) => block.id);
      expect(order, result.text).toContain(moved);
      if (alone) {
        const gap = order.indexOf(anchor.id) - order.indexOf(moved);
        expect(gap, result.text).toBe(side === "before" ? 1 : -1);
      }
    }
    expect(byId(blocks(doc())), result.text).toEqual(byId([...expected.values()]));
  }
  return moves;
}

it("moves items without losing, doubling or changing any, while others edit", async () => {
  const w = await startWorld();
  w.expectAnyProblem();
  // The same key starts again at version 1 each run, which the cache waits out as a lagging read
  const real = globalThis.setTimeout;
  const patient = (fn: () => void, ms?: number, ...args: unknown[]) =>
    real(fn, ms === 250 || ms === 750 ? 0 : ms, ...(args as []));
  vi.spyOn(globalThis, "setTimeout").mockImplementation(patient);
  let moves = 0;
  for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
    try {
      moves += await run(w, seed);
    } catch (cause) {
      throw new Error(`failed with RANDOM_SEED=${String(seed)}: ${String(cause)}`, { cause });
    }
    w.ctx.tripCache.clear();
    w.ctx.pool.closeAll();
  }
  // Most moves must go through, or this checks nothing
  expect(moves).toBeGreaterThan(RUNS * 3);
}, 120_000);
