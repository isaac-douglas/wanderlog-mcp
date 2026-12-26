// Our client, cache and write check against the real ShareDB server, not our imitation of it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TripCache } from "../../../src/cache/trip-cache.ts";
import { createContext, type AppContext } from "../../../src/context.ts";
import { WanderlogError } from "../../../src/errors.ts";
import type { Json0Op } from "../../../src/ot/apply.ts";
import { submitOp } from "../../../src/tools/shared.ts";
import { realSetTimeout, startWorld, until } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import { startRealShareDb, type RealShareDb } from "../../support/real-sharedb.ts";
import { blocksOf, KEY, lisbonTrip, noteBlock, S } from "../../support/trips.ts";

/** The waits before a retry or another look. */
const WAITS = [250, 750, 2_000, 4_000, 8_000];

let server: RealShareDb;
let ctx: AppContext;
/** Runs once, during the next wait before a retry. */
let meanwhile: (() => Promise<unknown>) | undefined;

beforeEach(async () => {
  const world = await startWorld(lisbonTrip());
  server = await startRealShareDb(lisbonTrip());
  vi.stubEnv("WANDERLOG_COOKIE", "s%3Athis-server-checks-no-cookie");
  vi.stubEnv("WANDERLOG_BASE_URL", world.fake.baseUrl);
  vi.stubEnv("WANDERLOG_WS_BASE_URL", server.wsBaseUrl);
  // REST still comes from the fake, which knows its own cookie
  ctx = { ...createContext(), rest: world.ctx.rest };
  ctx.tripCache = new TripCache(world.ctx.rest, ctx.pool);
  meanwhile = undefined;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (fn: () => void, ms?: number, ...args: []) => {
      if (!WAITS.includes(ms ?? 0)) return realSetTimeout(fn, ms, ...args);
      const run = meanwhile;
      meanwhile = undefined;
      if (!run) return realSetTimeout(fn, 0);
      void run().then(fn);
      return realSetTimeout(() => undefined, 0);
    },
  );
});

afterEach(() => {
  ctx.tripCache.clear();
  ctx.pool.closeAll();
  server.close();
  vi.unstubAllEnvs();
});

const at = (section: number, index: number) => ["itinerary", "sections", section, "blocks", index];
const insert = (index: number, id: number): Json0Op[] => [
  { p: at(S.day2, index), li: noteBlock(id, `${String(id)}\n`) },
];

const write = (ops: Json0Op[]) =>
  submitOp(ctx, KEY, (_entry, submit) => submit(ops)).then(
    () => "saved",
    (err: unknown) => {
      if (!(err instanceof WanderlogError)) throw err;
      return err.code;
    },
  );

const storedIds = async () =>
  blocksOf((await server.snapshot()).data, S.day2).map((block) => block.id);
const count = async (id: number) => (await storedIds()).filter((stored) => stored === id).length;

/** Waits for the edits on their way to us, then compares the cached trip with the server's. */
async function expectInSync() {
  const { v, data } = await server.snapshot();
  await ctx.tripCache.get(KEY);
  await until(() => {
    const client = ctx.pool.get(KEY);
    return !client.isSubscribed || client.latestVersion >= v;
  });
  expect(await ctx.tripCache.get(KEY)).toEqual(data);
}

describe("against the real ShareDB server", () => {
  beforeEach(async () => {
    await ctx.tripCache.get(KEY);
  });

  it("is told who committed each version when it fetches the log", async () => {
    expect(await write(insert(0, 5555))).toBe("saved");
    const client = ctx.pool.get(KEY);
    const sent = must(client.lastSent);

    const log = await client.fetchLog(sent.v);

    expect(log).toEqual([{ v: sent.v, src: sent.src, seq: sent.seq, op: insert(0, 5555) }]);
  });

  type Case = [string, () => void, (() => Promise<unknown>)?];
  const otherEdit = () => server.edit(insert(0, 77));
  it.each<Case>([
    [
      "an applied edit is refused as from the future",
      () => {
        server.refuseNextAppliedOp();
      },
    ],
    [
      "and another editor writes during the wait",
      () => {
        server.refuseNextAppliedOp();
      },
      otherEdit,
    ],
    [
      "and the connection drops during the wait",
      () => {
        server.refuseNextAppliedOp();
      },
      async () => {
        server.dropConnections();
        await until(() => !ctx.pool.has(KEY));
      },
    ],
    [
      "it is rate limited",
      () => {
        server.rateLimit({ applied: false });
      },
      otherEdit,
    ],
    [
      "it is rate limited but applied",
      () => {
        server.rateLimit({ applied: true });
      },
      otherEdit,
    ],
  ])("stores a write once when %s", async (_case, arrange, during) => {
    arrange();
    meanwhile = during;

    expect(await write(insert(0, 5555))).toBe("saved");

    expect(await count(5555)).toBe(1);
    await expectInSync();
  });

  it("keeps every saved write stored once through random faults and edits", async () => {
    // mulberry32: the same seed gives the same run
    let state = 1;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const below = (n: number) => Math.floor(random() * n);
    const length = async () => (await storedIds()).length;
    let id = 1_000;
    const edit = async () => {
      const blocks = await length();
      await server.edit(
        blocks > 1 && random() < 0.3
          ? [{ p: at(S.day2, below(blocks)), lm: below(blocks) }]
          : insert(below(blocks + 1), id++),
      );
    };

    const saved: number[] = [];
    const failed: number[] = [];
    for (let i = 0; i < 300; i++) {
      server.clearFaults();
      const fault = below(5);
      if (fault === 0) server.refuseNextAppliedOp();
      if (fault === 1) server.rateLimit({ applied: random() < 0.5 });
      meanwhile = random() < 0.6 ? edit : undefined;
      const background = random() < 0.4 ? edit() : undefined;
      const ours = id++;
      const outcome = await write(insert(below((await length()) + 1), ours));
      (outcome === "saved" ? saved : failed).push(ours);
      await background;
    }

    const stored = await storedIds();
    const times = (wanted: number) => stored.filter((other) => other === wanted).length;
    expect(saved.filter((ours) => times(ours) !== 1)).toEqual([]);
    expect(failed.filter((ours) => times(ours) > 1)).toEqual([]);
    // The faults must leave most writes going through, or this checks little
    expect(saved.length).toBeGreaterThan(250);
    await expectInSync();
  }, 60_000);
});
