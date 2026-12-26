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
        held.text = { ops: [{ insert: `x ${must(held.text.ops[0]).insert}` }] };
        return [{ p: [...path, i, "text"], t: "rich-text", o: [{ insert: "x " }] }];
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

// A model of one rule, matching by text: a note is meant when the reference starts with "note:" or
// no place anywhere has the name, not even partly; otherwise only places count, those called just
// that before longer names, on the day named. A destination only narrows them: "1st" and "2nd" must
// then pick the same there as over the trip, and "last" is the last there.
// A name starting with an ordinal is that name where a place has it, and otherwise counts. Words
// that a note says whole, where a place only has their end, are neither. An order, a day or both
// with nothing named is nothing.
type Named = Block & { place?: { name: string }; text?: { ops: { insert: string }[] } };

interface Filed {
  block: Block;
  section: number;
}

const FILLER = "(?:one|item|place|thing|stop|entry)";
const ORDER = "(?:first|second|last|1st)";
/** An order, a word for an item, a day or several of these, with nothing named. */
const NOTHING_NAMED = new RegExp(
  `^(?:note: )?(?:(?:(?:the )?(?:${ORDER}(?: ${FILLER})?|${FILLER}))(?: on .+)?|on .+)$`,
);

function meant(all: Filed[], ref: string) {
  if (NOTHING_NAMED.test(ref)) return { pool: [], nth: 0 };
  const [, note, digit, last, name = "", day] =
    /^(note: )?(?:(\d)(?:st|nd|rd|th) |(last) )?(.+?)(?: on day (\d))?$/.exec(ref) ?? [];
  const nameOf = ({ block }: Filed) => (block as Named).place?.name ?? "";
  const textOf = ({ block }: Filed) =>
    block.type === "note" ? ((block as Named).text?.ops[0]?.insert ?? "") : "";
  const onDay = (each: Filed) => day === undefined || each.section === [S.day1, S.day2][+day - 1];
  const named = (part: string) => all.filter((each) => nameOf(each).includes(part));
  const saying = (part: string) => all.filter((each) => textOf(each).includes(part));
  if (name.endsWith("Second Cup")) {
    const spelt = note === undefined ? named("Second Cup") : [];
    if (spelt.length > 0) return { pool: spelt.filter(onDay), nth: 0 };
    return { pool: note === undefined ? named("Cup").filter(onDay) : [], nth: 2 };
  }
  if (name.endsWith("first night")) {
    const words = saying("first night").filter(onDay);
    const places = named("Night Market");
    if (note !== undefined || places.length === 0) return { pool: words, nth: 0 };
    return { pool: words.length > 0 ? [] : places.filter(onDay), nth: 1 };
  }
  const partly = named(name);
  const exactly = partly.filter((each) => nameOf(each) === name);
  let pool = exactly.length > 0 ? exactly : partly;
  if (note !== undefined || partly.length === 0) {
    pool = saying(name);
  }
  return { pool: pool.filter(onDay), nth: last === undefined ? Number(digit ?? 0) : -1 };
}

/** As `meant`, within one day: places only, counted there, though days and names are the trip's. */
function reordered(all: Filed[], ref: string, section: number): Filed | undefined {
  if (NOTHING_NAMED.test(ref) || ref.startsWith("note: ")) return undefined;
  const [, digit, last, name = "", day] =
    /^(?:(\d)(?:st|nd|rd|th) |(last) )?(?:the )?(.+?)(?: on day (\d))?$/.exec(ref) ?? [];
  if (day !== undefined && section !== [S.day1, S.day2][+day - 1]) return undefined;
  const nameOf = ({ block }: Filed) => (block as Named).place?.name ?? "";
  const here = all.filter((each) => each.section === section);
  const named = (part: string) => here.filter((each) => nameOf(each).includes(part));
  if (name === "Second Cup") {
    const spelt = all.some((each) => nameOf(each) === name);
    return spelt ? count(named(name), 0) : count(named("Cup"), 2);
  }
  if (name === "first night") return count(named("Night Market"), 1);
  const exactly = named(name).filter((each) => nameOf(each) === name);
  const pool = exactly.length > 0 ? exactly : named(name);
  return count(pool, last === undefined ? Number(digit ?? 0) : -1);
}

function count(pool: Filed[], nth: number): Filed | undefined {
  if (nth === 0) return pool.length === 1 ? pool[0] : undefined;
  return nth < 0 ? pool.at(-1) : pool[nth - 1];
}

/** The item `ref` picks in the list or day at `section`, and what would be listed there. */
function pick(all: Filed[], ref: string, section?: number) {
  const { pool, nth } = meant(all, ref);
  const inside = pool.filter((each) => section === undefined || each.section === section);
  const here = count(inside, nth);
  const agrees = section === undefined || nth <= 0 || count(pool, nth) === here;
  return { found: agrees ? here : undefined, inside };
}

function mixed(below: (n: number) => number): TripPlan {
  const trip = lisbonTrip();
  const scatter = (count: number, make: (id: number) => Block, from: number) => {
    for (let id = from; id < from + count; id++) {
      const { section } = must(PLACES[below(PLACES.length)]);
      const list = must(trip.itinerary.sections[section]).blocks;
      list.splice(below(list.length + 1), 0, make(id));
    }
  };
  scatter(below(4), (id) => placeBlock(id, "Starbucks"), 500);
  scatter(below(3), (id) => placeBlock(id, "Starbucks Reserve"), 600);
  scatter(below(4), (id) => noteBlock(id, `see Starbucks q${String(id)}q\n`), 1000);
  scatter(below(3), (id) => placeBlock(id, "Second Cup"), 700);
  scatter(below(2), (id) => placeBlock(id, "Milestone Stopover"), 750);
  scatter(below(3), (id) => placeBlock(id, "Cup Bar"), 800);
  scatter(below(3), (id) => placeBlock(id, "Night Market"), 900);
  scatter(below(3), (id) => noteBlock(id, `our first night q${String(id)}q\n`), 1100);
  return trip;
}

/** A reference as someone might type it, ordinals and days included. */
function typed(below: (n: number) => number): string {
  const note = below(6) === 0 ? "note: " : "";
  const ordinal = ["", "", "1st ", "2nd ", "3rd ", "last "][below(6)] ?? "";
  const name = ["Starbucks", "Starbucks", "Starbucks Reserve"][below(3)] ?? "";
  const day = ["", "", " on day 1", " on day 2"][below(4)] ?? "";
  // An order, a word for an item, a day or several of these, with nothing named
  if (below(8) === 0) {
    const order = ["", "first", "the last", "second", "1st"][below(5)] ?? "";
    const filler = ["", "", "one", "item", "place", "thing", "stop", "entry"][below(8)] ?? "";
    const what = `${order} ${filler}`.trim();
    const on = [" on day 1", " on day 2", " on May 4", " on 2026-05-03", ""];
    const when = on[below(what ? on.length : on.length - 1)] ?? "";
    return `${note}${`${what}${when}`.trim()}`;
  }
  // Names that bring their own ordinal
  if (below(4) === 0) {
    const article = below(3) === 0 ? "the " : "";
    return `${note}${article}${below(2) === 0 ? "Second Cup" : "first night"}${day}`;
  }
  return `${note}${ordinal}${name}${day}`;
}

it("puts things beside the item the one rule means, or nowhere", async () => {
  const w = await startWorld();
  w.expectAnyProblem();
  const real = globalThis.setTimeout;
  const patient = (fn: () => void, ms?: number, ...args: unknown[]) =>
    real(fn, ms === 250 || ms === 750 ? 0 : ms, ...(args as []));
  vi.spyOn(globalThis, "setTimeout").mockImplementation(patient);
  const tally = { placed: 0, refused: 0, retried: 0, moved: 0, reordered: 0 };

  for (let seed = FIRST; seed < FIRST + RUNS * 12; seed++) {
    const below = generator(seed);
    w.fake.addTrip(mixed(below));
    const doc = () => must(w.fake.trips.get(KEY)).doc;
    const filed = () =>
      doc().itinerary.sections.flatMap((s, section) =>
        s.blocks.map((block) => ({ block, section })),
      );
    const list = (section: number) => must(doc().itinerary.sections[section]).blocks;
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await w.call(tool, { trip_key: KEY, ...args });
      await w.fake.flush();
      return result;
    };
    const ref = typed(below);
    const side = below(2) === 0 ? "before" : "after";
    const why = () => `RANDOM_SEED=${String(seed)} ${side} ${ref}`;

    // Into a list or day
    const to = must(PLACES[below(PLACES.length)]);
    const where =
      "target_day" in to.to ? { day: to.to.target_day } : { section: to.to.target_section };
    const expected = pick(filed(), ref, to.section);
    const before = new Set(list(to.section).map((b) => b.id));
    const add = (position: string) =>
      call("wanderlog_add_note", { text: "new", ...where, position });

    let result = await add(`${side} ${ref}`);
    expect(!result.isError, `${why()}: ${result.text}`).toBe(expected.found !== undefined);
    let anchor = expected.found?.block;
    if (result.isError) tally.refused++;
    // Each offer must reach the very item on whose line it stands
    const offers = [...result.text.matchAll(/^ {2}(\d+)\. .*\[use "([^"]+)"\]/gm)];
    const offer = offers[below(Math.max(offers.length, 1))];
    if (result.isError && offer) {
      anchor = expected.inside[Number(offer[1]) - 1]?.block;
      result = await add(`${side} ${String(offer[2])}`);
      expect(result.isError, `${why()} then ${String(offer[2])}: ${result.text}`).toBe(false);
      tally.retried++;
    }
    if (!result.isError) {
      tally.placed++;
      const order = list(to.section);
      const at = order.findIndex((b) => !before.has(b.id));
      expect(order[side === "before" ? at + 1 : at - 1]?.id, why()).toBe(must(anchor).id);
    }

    // Without a destination both references count over the whole trip
    const moving = typed(below);
    const all = filed();
    const source = pick(all, moving).found;
    const target = pick(all, ref).found;
    const moves =
      source !== undefined &&
      target !== undefined &&
      source.block !== target.block &&
      source.section === target.section;
    const moved = await call("wanderlog_move_block", { block: moving, [side]: ref });
    expect(!moved.isError, `${why()} moving ${moving}: ${moved.text}`).toBe(moves);
    if (moves) {
      tally.moved++;
      const ids = list(target.section).map((b) => b.id);
      expect(ids.indexOf(target.block.id) - ids.indexOf(source.block.id), why()).toBe(
        side === "before" ? 1 : -1,
      );
    }
    // Within a day, what the reference picks becomes its first place
    const day = below(2) === 0 ? S.day1 : S.day2;
    const picked = reordered(filed(), moving, day)?.block;
    const done = await call("wanderlog_reorder_places", {
      place_ref: moving,
      day: day === S.day1 ? "day 1" : "day 2",
      position: 1,
    });
    expect(!done.isError, `${why()} reordering ${moving}: ${done.text}`).toBe(picked !== undefined);
    if (picked) {
      tally.reordered++;
      expect(list(day).find((b) => b.type === "place")?.id, why()).toBe(picked.id);
    }
    w.ctx.tripCache.clear();
    w.ctx.pool.closeAll();
  }
  // Each way out must be taken, or this checks little
  // One seed replayed takes few of them
  for (const [outcome, times] of RUNS < 40 ? [] : Object.entries(tally)) {
    expect(times, outcome).toBeGreaterThan(RUNS / 40);
  }
}, 240_000);
