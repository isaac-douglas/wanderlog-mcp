import { setTimeout as realSleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createContext, type AppContext } from "../../src/context.ts";
import { ShareDBClient } from "../../src/transport/sharedb.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { blackholeProxy } from "../support/blackhole-proxy.ts";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.ts";

const PING = 30_000;
const IDLE = 10 * 60_000;
const KEY = queenstownTrip.key;

let fake: FakeWanderlog;
let proxy: Awaited<ReturnType<typeof blackholeProxy>>;
let ctx: AppContext;
let clients: ShareDBClient[];

beforeEach(async () => {
  fake = await FakeWanderlog.start();
  fake.addTrip(queenstownTrip);
  proxy = await blackholeProxy(fake.baseUrl);
  // The sockets keep their own timers: only ours are faked
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  ctx = createContext({
    cookieHeader: `connect.sid=${SESSION_SECRET}`,
    baseUrl: fake.baseUrl,
    wsBaseUrl: proxy.wsBaseUrl,
    userAgent: "silent-socket-test",
  });
  clients = [];
});

afterEach(async () => {
  for (const client of clients) client.close();
  ctx.tripCache.clear();
  ctx.pool.closeAll();
  proxy.close();
  await fake.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Time for what is on the sockets to arrive. */
const arrive = () => realSleep(30);

async function pings(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await vi.advanceTimersByTimeAsync(PING);
    await arrive();
  }
}

async function subscribed(): Promise<ShareDBClient> {
  const client = new ShareDBClient(ctx.config, KEY);
  clients.push(client);
  await client.subscribe();
  return client;
}

const rename = (title: string) => {
  fake.editAsOtherClient(KEY, [{ p: ["title"], od: fake.trip(KEY).title, oi: title }]);
};

describe("a connection that dies silently", () => {
  it("is found by the second ping, and the trip is then read afresh", async () => {
    await ctx.tripCache.get(KEY);
    await pings(1);
    proxy.blackhole();
    rename("Renamed by another");

    await pings(1);
    expect((await ctx.tripCache.read(KEY)).title).toBe(queenstownTrip.title);
    await pings(1);

    expect(ctx.pool.has(KEY)).toBe(false);
    expect((await ctx.tripCache.read(KEY)).title).toBe("Renamed by another");
  });

  it("is kept while it answers pings, or sends anything at all", async () => {
    const terminate = vi.spyOn(WebSocket.prototype, "terminate");
    await subscribed();
    await pings(25);
    expect(fake.pings).toBe(25);

    fake.answersPings = false;
    for (let i = 0; i < 3; i++) {
      rename(`Title ${String(i)}`);
      await arrive();
      await pings(1);
    }

    expect(terminate).not.toHaveBeenCalled();
    await pings(1);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it("is given ten minutes by a server never seen to answer a ping", async () => {
    fake.answersPings = false;
    const terminate = vi.spyOn(WebSocket.prototype, "terminate");
    // As a new process starts: an earlier test has seen pongs
    vi.resetModules();
    const fresh = await import("../../src/transport/sharedb.ts");
    const client = new fresh.ShareDBClient(ctx.config, KEY);
    clients.push(client);
    await client.subscribe();

    await pings(20);
    expect(terminate).not.toHaveBeenCalled();
    expect(client.isSubscribed).toBe(true);
    await pings(1);

    expect(terminate).toHaveBeenCalledOnce();
    expect(fake.pings).toBe(20);
  });

  it("is not cut under a write that waits for its answer", async () => {
    const terminate = vi.spyOn(WebSocket.prototype, "terminate");
    const client = await subscribed();
    await pings(1);
    proxy.blackhole();
    await pings(1);
    // Due in a second, sooner than the write's own time limit
    await vi.advanceTimersByTimeAsync(PING - 1_000);
    const sent = client
      .submit([{ p: ["title"], od: queenstownTrip.title, oi: "Mine" }])
      .catch((err: unknown) => (err as { code: string }).code);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(9_000);
    await expect(sent).resolves.toBe("submit_timeout");
    await pings(1);
    // Twice where the reconnect has replaced the socket by now
    expect(terminate).toHaveBeenCalled();
  });

  it("is not cut while a fetch or a subscribe waits", async () => {
    const terminate = vi.spyOn(WebSocket.prototype, "terminate");
    const fetching = await subscribed();
    const subscribing = new ShareDBClient(ctx.config, KEY);
    clients.push(subscribing);
    await subscribing.connect();
    await pings(1);
    fake.answersPings = false;
    await pings(1);
    proxy.blackhole();
    // Due in a second, sooner than either time limit
    await vi.advanceTimersByTimeAsync(PING - 1_000);
    const fetched = fetching.fetchLog(1);
    const subscribe = subscribing.subscribe().catch((err: unknown) => (err as Error).message);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(9_000);
    await expect(fetched).resolves.toBeUndefined();
    await expect(subscribe).resolves.toBe("Subscribe timeout");
  });

  it.each(["closed", "dropped"])("leaves no timer behind once %s", async (end) => {
    // Not the timeouts: closing a socket and reconnecting set their own
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const client = await subscribed();
    expect(vi.getTimerCount()).toBe(1);

    if (end === "closed") client.close();
    else {
      client.removeAllListeners();
      proxy.close();
      await vi.waitFor(() => {
        expect(client.isSubscribed).toBe(false);
      });
    }

    expect(vi.getTimerCount()).toBe(0);
  });

  it("has a heartbeat that does not hold the process open", async () => {
    const unref = vi.fn();
    const interval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation((...args) => {
      const timer = interval(...args);
      timer.unref = unref.mockReturnValue(timer);
      return timer;
    });

    await subscribed();

    expect(unref).toHaveBeenCalledOnce();
  });
});

describe("a trip nothing asks for", () => {
  // No pings here: minutes pass with nothing read off the socket
  beforeEach(() => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  it("is let go after ten minutes", async () => {
    const entry = await ctx.tripCache.getEntry(KEY);

    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(entry.outOfDate).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(entry.outOfDate).toBe(true);
    expect(ctx.pool.has(KEY)).toBe(false);
    await vi.waitFor(() => {
      expect(fake.connectionCount).toBe(0);
    });
  });

  it.each([
    ["a read of the cache", () => ctx.tripCache.read(KEY)],
    ["a use of its entry", () => ctx.tripCache.getEntry(KEY)],
  ])("is counted from %s", async (_case, use) => {
    await ctx.tripCache.get(KEY);
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    await use();

    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(ctx.pool.has(KEY)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.pool.has(KEY)).toBe(false);
  });

  it("is held while a write is under way", async () => {
    const entry = await ctx.tripCache.getEntry(KEY);
    entry.writing = true;

    await vi.advanceTimersByTimeAsync(3 * IDLE);
    expect(ctx.pool.has(KEY)).toBe(true);
    entry.writing = false;
    await vi.advanceTimersByTimeAsync(IDLE);

    expect(ctx.pool.has(KEY)).toBe(false);
  });

  it("is served from the cache without the wait a cold read has", async () => {
    await ctx.tripCache.get(KEY);
    const timeout = vi.spyOn(globalThis, "setTimeout");

    await ctx.tripCache.read(KEY);

    expect(timeout.mock.calls.map((call) => call[1])).toEqual([IDLE]);
  });

  it("leaves no wait behind once dropped for another reason", async () => {
    const entry = await ctx.tripCache.getEntry(KEY);
    const clear = vi.spyOn(globalThis, "clearTimeout");

    ctx.tripCache.invalidate(KEY);

    expect(clear).toHaveBeenCalledWith(entry.idleTimer);
  });

  it("is still held for its write after being read afresh under it", async () => {
    const entry = await ctx.tripCache.getEntry(KEY);
    entry.writing = true;
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const set = vi.spyOn(globalThis, "setTimeout");

    await ctx.tripCache.refresh(KEY, entry);
    // Each wait that was set but the last has been called off
    const waits = set.mock.results.filter((_, i) => set.mock.calls[i]?.[1] === IDLE);
    for (const wait of waits.slice(0, -1)) expect(clear).toHaveBeenCalledWith(wait.value);
    await vi.advanceTimersByTimeAsync(3 * IDLE);

    expect(ctx.pool.has(KEY)).toBe(true);
    expect(entry.outOfDate).toBe(false);
    entry.writing = false;
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(ctx.pool.has(KEY)).toBe(false);
  });

  it("waits on a timer that does not hold the process open", async () => {
    const unref = vi.fn();
    const timeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) => {
      const timer = timeout(fn, ms);
      if (ms === IDLE) timer.unref = unref;
      return timer;
    });

    await ctx.tripCache.get(KEY);

    expect(unref).toHaveBeenCalled();
  });
});
