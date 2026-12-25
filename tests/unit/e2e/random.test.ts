// Random writes, reads and faults against the fake. After every acknowledged write the cached
// trip must be the server's at that version, and once things are quiet, the server's trip.
// Run longer with RANDOM_RUNS, and replay one seed with RANDOM_SEED=<n> RANDOM_RUNS=1.
import { setImmediate as tick } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { WanderlogError } from "../../../src/errors.ts";
import { submitOp } from "../../../src/tools/shared.ts";
import type { TripPlan } from "../../../src/types.ts";
import { startWorld, until, type World } from "../../support/harness.ts";
import type { Component } from "../../support/json0-document.ts";
import { must } from "../../support/must.ts";
import { KEY, lisbonTrip, noteBlock, S } from "../../support/trips.ts";

const FIRST = Number(process.env["RANDOM_SEED"] ?? 1);
const RUNS = Number(process.env["RANDOM_RUNS"] ?? 30);

/** Ways a write can fail under these faults; anything else is a bug. */
const EXPECTED = new Set([
  "not_saved",
  "not_subscribed",
  "version_ahead",
  "rate_limited",
  "reread_failed",
  "unconfirmed",
  "ws_closed",
  "ws_not_open",
  "ws_op_rejected",
]);

/** mulberry32 */
function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, chance: (p: number) => next() < p };
}

// The server moves placeCount by itself; the cache does not follow
const comparable = (trip: TripPlan) => ({ ...trip, placeCount: 0 });

async function run(w: World, seed: number): Promise<number> {
  const { below, chance } = generator(seed);
  let id = 1_000;
  let acked = 0;

  const randomOps = (trip: TripPlan): Component[] => {
    const s = [S.day2, S.food, S.places][below(3)] ?? S.food;
    const blocks = must(trip.itinerary.sections[s]).blocks;
    const list = ["itinerary", "sections", s, "blocks"];
    const i = below(blocks.length);
    const block = blocks[i];
    const insert = () => {
      const li = noteBlock(id, `n${String(id++)}\n`);
      return [{ p: [...list, below(blocks.length + 1)], li }];
    };
    if (!block) return insert();
    switch (below(6)) {
      case 0:
        return [{ p: [...list, i], ld: block }];
      case 1: {
        // Never onto itself: such a move changes nothing, sent or not
        const to = (i + 1 + below(blocks.length - 1)) % blocks.length;
        return blocks.length > 1 ? [{ p: [...list, i], lm: to }] : insert();
      }
      case 2: {
        const old = (block as { startTime?: unknown }).startTime;
        const change = { p: [...list, i, "startTime"], oi: String(id++) };
        return [old === undefined ? change : { ...change, od: old }];
      }
      case 3:
        return "text" in block
          ? [{ p: [...list, i, "text"], t: "rich-text", o: [{ insert: "x" }] }]
          : insert();
      default:
        return insert();
    }
  };
  const otherOps = () => randomOps(w.fake.trip(KEY));
  // Sometimes never delivered, sometimes delivered twice
  const lost = { frames: false };
  const otherEdits = () => {
    const deliveries = chance(0.05) ? 0 : chance(0.15) ? 2 : 1;
    lost.frames ||= deliveries === 0;
    w.fake.editAsOtherClient(KEY, otherOps(), deliveries);
  };

  // An insert at the head applies whenever it is delivered
  const anytime = (): Component[] => [
    { p: ["itinerary", "sections", S.sights, "blocks", 0], li: noteBlock(id++, "later\n") },
  ];

  const inject = () => {
    switch (below(12)) {
      case 0:
        w.fake.beforeNextOp(otherEdits);
        break;
      case 1:
        w.fake.editBeforeNextAck(anytime());
        break;
      case 2:
        w.fake.editAfterNextAck(anytime());
        break;
      case 3:
        w.fake.editBehindNextSubscribe(anytime());
        break;
      case 4:
        w.fake.rateLimitNextOps(1 + below(2));
        break;
      case 5:
        w.fake.dropOnNextOp({ applied: chance(0.5) });
        break;
      case 7:
        w.fake.staleNextSnapshots(1 + below(3), 1 + below(3));
        w.fake.staleNextRestReads(1, 1 + below(3));
        break;
      case 6:
        w.fake.refuseNextOpsAsAhead(1 + below(2), { applied: chance(0.3) });
        break;
    }
  };

  const write = () =>
    submitOp(w.ctx, KEY, async (entry, submit) => {
      for (let batches = below(3); batches >= 0; batches--) {
        inject();
        const before = entry.version;
        await submit(randomOps(entry.snapshot));
        acked++;
        // Our write is in the entry the caller holds, not only in the cache's own
        expect(entry.version).toBeGreaterThan(before);
        expect(comparable(entry.snapshot)).toEqual(comparable(w.fake.tripAt(KEY, entry.version)));
      }
    });

  const meanwhile = async () => {
    for (let edits = below(4); edits >= 0; edits--) {
      await tick();
      if (chance(0.1)) w.fake.dropConnections();
      else otherEdits();
      await w.ctx.tripCache.get(KEY);
    }
  };

  const tolerate = (job: Promise<unknown>) =>
    job.catch((err: unknown) => {
      if (!(err instanceof WanderlogError) || !EXPECTED.has(err.code)) throw err;
    });

  const inSync = async () => {
    // A cut connection the client has yet to notice would leave it nothing to hear
    await until(() => w.fake.connectionCount > 0 || !w.ctx.pool.has(KEY));
    await w.fake.flush();
    expect(comparable(await w.ctx.tripCache.get(KEY))).toEqual(comparable(w.fake.trip(KEY)));
  };

  const staleBefore = w.fake.staleServed;
  // Meets the very first subscribe
  if (chance(0.3)) w.fake.editBehindNextSubscribe(anytime());
  await w.ctx.tripCache.get(KEY);
  await inSync();
  w.fake.clearFaults();

  for (let round = 0; round < 4; round++) {
    const jobs = [write()];
    if (chance(0.4)) jobs.push(write());
    if (chance(0.5)) jobs.push(meanwhile());
    await Promise.all(jobs.map(tolerate));
  }

  w.fake.clearFaults();
  // A stale copy nobody could have known to be stale stays until the next edit shows it up
  if (!lost.frames && w.fake.staleServed === staleBefore) await inSync();
  // A last edit, delivered, shows up any that was not
  await w.ctx.tripCache.get(KEY);
  await w.remoteEdit(KEY, otherOps());
  await inSync();
  return acked;
}

it(
  "keeps the cached trip the server's through random writes and faults",
  async () => {
    const w = await startWorld();
    w.expectAnyProblem();
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) =>
      real(fn, [250, 750, 2_000, 4_000, 8_000].includes(must(ms)) ? 0 : ms),
    );
    let acked = 0;
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
      w.fake.addTrip(lisbonTrip());
      try {
        acked += await run(w, seed);
      } catch (cause) {
        throw new Error(`failed with RANDOM_SEED=${String(seed)}: ${String(cause)}`, { cause });
      }
      w.ctx.tripCache.clear();
      w.ctx.pool.closeAll();
      await until(() => w.fake.connectionCount === 0);
    }
    // The faults must leave most writes going through, or this checks nothing
    expect(acked).toBeGreaterThan(RUNS * 3);
  },
  120_000 + RUNS * 100,
);
