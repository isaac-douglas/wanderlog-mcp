import { setTimeout as realSleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContext, type AppContext } from "../../src/context.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.ts";
import { settlesAtOnce } from "../support/settles-at-once.ts";

const KEY = queenstownTrip.key;
const TIME_LIMIT = 10_000;

let fake: FakeWanderlog;
let ctx: AppContext;

beforeEach(async () => {
  fake = await FakeWanderlog.start();
  fake.addTrip(queenstownTrip);
  // The sockets keep their own timers: only ours are faked
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  ctx = createContext({
    cookieHeader: `connect.sid=${SESSION_SECRET}`,
    baseUrl: fake.baseUrl,
    wsBaseUrl: fake.wsBaseUrl,
    userAgent: "subscribe-retry-test",
  });
  ctx.userId = 1;
});

afterEach(async () => {
  ctx.tripCache.clear();
  ctx.pool.closeAll();
  await fake.close();
  vi.useRealTimers();
});

/** Lets the time limit of each of the next `count` unanswered frames run out. */
async function runOut(count: number): Promise<void> {
  for (let i = 1; i <= count; i++) {
    while (fake.unanswered < i) await realSleep(5);
    await vi.advanceTimersByTimeAsync(TIME_LIMIT);
  }
}

const add = () => addNote(ctx, { trip_key: KEY, text: "Once only", day: "day 1" });
const notes = () => JSON.stringify(fake.trip(KEY)).split("Once only").length - 1;

describe.each(["hs", "s"] as const)("a socket that leaves %s unanswered", (frame) => {
  it("is replaced once, and the write then goes out once", async () => {
    fake.leaveUnanswered(frame, 1);
    const written = add();
    await runOut(1);

    expect((await written).isError).toBeUndefined();
    expect(fake.ops).toHaveLength(1);
    expect(notes()).toBe(1);
  });

  it("fails the write after the second, with nothing sent", async () => {
    fake.leaveUnanswered(frame, 3);
    const written = add();
    await runOut(2);

    expect((await written).isError).toBe(true);
    expect(fake.unanswered).toBe(2);
    expect(fake.ops).toHaveLength(0);
  });

  it("is replaced once for a read that needs it", async () => {
    fake.leaveUnanswered(frame, 1);
    const read = ctx.tripCache.get(KEY);
    await runOut(1);

    await expect(read).resolves.toMatchObject({ key: KEY });
  });
});

describe("after an op has been sent", () => {
  it("does not send it again when no answer comes", async () => {
    await ctx.tripCache.get(KEY);
    fake.ignoreNextOp({ applied: true });
    const written = add();
    while (fake.ops.length < 1) await realSleep(5);
    await vi.advanceTimersByTimeAsync(TIME_LIMIT);
    await written;

    expect(fake.ops).toHaveLength(1);
    expect(notes()).toBe(1);
  });

  // The write's own check reads again twice itself
  it("leaves a fresh read for that check to one try each time", async () => {
    const entry = await ctx.tripCache.getEntry(KEY);
    fake.leaveUnanswered("s", 1);
    const refreshed = expect(ctx.tripCache.refresh(KEY, entry)).rejects.toMatchObject({
      code: "subscribe_timeout",
    });
    await runOut(1);

    await settlesAtOnce(refreshed);
    expect(fake.unanswered).toBe(1);
  });
});
