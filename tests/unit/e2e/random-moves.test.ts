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
    // Counted within the day, which only a day's name in the reference says
    const day = "target_day" in to.to ? to.to.target_day : undefined;
    const alone = anchor !== undefined && day !== undefined && below(2) === 0;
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
        ? { [side]: `${String(nth + 1)}th Starbucks on ${day}` }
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

// A plain model of how "before Starbucks" picks its item, checked against the tools: an exact
// place elsewhere beats a mention in the destination, and both counts of a call must agree.
const nameOf = (block: Block): string =>
  block.type === "place" ? (block as Named).place.name : "";
type Named = Block & { place: { name: string } };

/** The exact places called Starbucks, else the longer names, else the notes that say it. */
function named(list: Block[]): Block[] {
  const exact = list.filter((b) => nameOf(b) === "Starbucks");
  if (exact.length > 0) return exact;
  const partial = list.filter((b) => nameOf(b).startsWith("Starbucks "));
  return partial.length > 0 ? partial : list.filter((b) => b.type === "note" && b.id >= 1000);
}

/** The block an ordinal (0 for none, -1 for last) picks, if it picks one. */
function counted(list: Block[], nth: number): Block | undefined {
  const found = named(list);
  if (nth === 0) return found.length === 1 ? found[0] : undefined;
  return nth < 0 ? found.at(-1) : found[nth - 1];
}

const written = (nth: number) => {
  if (nth === 0) return "Starbucks";
  return nth < 0 ? "last Starbucks" : `${["1st", "2nd", "3rd"][nth - 1] ?? "4th"} Starbucks`;
};

function mixed(below: (n: number) => number): TripPlan {
  const trip = lisbonTrip();
  const scatter = (count: number, make: (id: number) => Block, from: number) => {
    for (let id = from; id < from + count; id++) {
      const { section } = must(PLACES[below(PLACES.length)]);
      const list = must(trip.itinerary.sections[section]).blocks;
      list.splice(below(list.length + 1), 0, make(id));
    }
  };
  scatter(below(5), (id) => placeBlock(id, "Starbucks"), 500);
  scatter(below(3), (id) => placeBlock(id, "Starbucks Reserve"), 600);
  scatter(below(4), (id) => noteBlock(id, `see Starbucks q${String(id)}q\n`), 1000);
  return trip;
}

it("puts things beside the item both ways of counting mean, or nowhere", async () => {
  const w = await startWorld();
  w.expectAnyProblem();
  const real = globalThis.setTimeout;
  const patient = (fn: () => void, ms?: number, ...args: unknown[]) =>
    real(fn, ms === 250 || ms === 750 ? 0 : ms, ...(args as []));
  vi.spyOn(globalThis, "setTimeout").mockImplementation(patient);
  const tally = { placed: 0, refused: 0, retried: 0, moved: 0 };

  for (let seed = FIRST; seed < FIRST + RUNS * 3; seed++) {
    const below = generator(seed);
    w.fake.addTrip(mixed(below));
    const doc = () => must(w.fake.trips.get(KEY)).doc;
    const list = (section: number) => must(doc().itinerary.sections[section]).blocks;
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await w.call(tool, { trip_key: KEY, ...args });
      await w.fake.flush();
      return result;
    };
    const nth = below(5) - 1;
    const side = below(2) === 0 ? "before" : "after";
    const why = () => `RANDOM_SEED=${String(seed)} ${side} ${written(nth)}`;

    // Into a list or day
    const to = must(PLACES[below(PLACES.length)]);
    const where =
      "target_day" in to.to ? { day: to.to.target_day } : { section: to.to.target_section };
    const here = counted(list(to.section), nth);
    const whole = counted(blocks(doc()), nth);
    const exactThere = blocks(doc()).some((b) => nameOf(b) === "Starbucks");
    const exactHere = list(to.section).some((b) => nameOf(b) === "Starbucks");
    const agrees = nth === 0 || whole === undefined || whole === here;
    const expected = here !== undefined && (exactHere || !exactThere) && agrees;
    const before = new Set(list(to.section).map((b) => b.id));
    const add = (position: string) =>
      call("wanderlog_add_note", { text: "new", ...where, position });

    let result = await add(`${side} ${written(nth)}`);
    expect(!result.isError, `${why()}: ${result.text}`).toBe(expected);
    let anchor = here;
    const offer = /\[use "([^"]+)"\]/.exec(result.text)?.[1];
    if (result.isError) tally.refused++;
    if (result.isError && offer !== undefined) {
      result = await add(`${side} ${offer}`);
      expect(result.isError, `${why()} then ${offer}: ${result.text}`).toBe(false);
      anchor = undefined;
      tally.retried++;
    }
    if (!result.isError) {
      tally.placed++;
      const order = list(to.section);
      const at = order.findIndex((b) => !before.has(b.id));
      const beside = order[side === "before" ? at + 1 : at - 1];
      if (anchor) expect(beside?.id, why()).toBe(anchor.id);
      else expect(beside, why()).toBeDefined();
    }

    // Without a destination both references count over the whole trip
    const all = blocks(doc());
    const from = below(5) - 1;
    const source = counted(all, from);
    const target = counted(all, nth);
    const sectionOf = (block: Block) =>
      doc().itinerary.sections.findIndex((s) => s.blocks.some((b) => b.id === block.id));
    const moves =
      source !== undefined &&
      target !== undefined &&
      source !== target &&
      sectionOf(source) === sectionOf(target);
    const moved = await call("wanderlog_move_block", {
      block: written(from),
      [side]: written(nth),
    });
    expect(!moved.isError, `${why()} moving ${written(from)}: ${moved.text}`).toBe(moves);
    if (moves) {
      tally.moved++;
      const ids = list(sectionOf(target)).map((b) => b.id);
      expect(ids.indexOf(target.id) - ids.indexOf(source.id), why()).toBe(
        side === "before" ? 1 : -1,
      );
    }
    w.ctx.tripCache.clear();
    w.ctx.pool.closeAll();
  }
  // Each way out must be taken, or this checks little
  for (const [outcome, times] of Object.entries(tally)) {
    expect(times, outcome).toBeGreaterThan(RUNS / 10);
  }
}, 120_000);
