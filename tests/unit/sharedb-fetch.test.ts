import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.ts";
import { askForLogsAgain, type ShareDBClient, ShareDBPool } from "../../src/transport/sharedb.ts";
import { FakeWanderlog, SESSION_SECRET, type FetchMode } from "../support/fake-wanderlog.ts";
import { must } from "../support/must.ts";
import { until } from "../support/harness.ts";
import { KEY, lisbonTrip } from "../support/trips.ts";

let fake: FakeWanderlog;
let pool: ShareDBPool;

beforeEach(async () => {
  askForLogsAgain();
  fake = await FakeWanderlog.start();
  fake.addTrip(lisbonTrip());
  pool = new ShareDBPool({
    cookieHeader: `connect.sid=${SESSION_SECRET}`,
    baseUrl: fake.baseUrl,
    wsBaseUrl: fake.wsBaseUrl,
    userAgent: "test",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  pool.closeAll();
  await fake.close();
  expect(fake.problems).toEqual([]);
});

const config = () => (pool as unknown as { config: Config }).config;

async function subscribed(): Promise<ShareDBClient> {
  const client = pool.get(KEY);
  await client.subscribe();
  return client;
}

const rename = (to: string) => [{ p: ["title"], od: fake.trip(KEY).title, oi: to }];

/** Fires the client's fetch timeout at once, until the returned function is called. */
function expireFetches(): () => void {
  const real = globalThis.setTimeout;
  const spy = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((fn: () => void, ms?: number, ...args: []) =>
      real(fn, ms === 3_000 ? 20 : ms, ...args),
    );
  return () => {
    spy.mockRestore();
  };
}

describe("ShareDBClient.fetchLog", () => {
  it("lists who committed each version since the one asked for, ourselves included", async () => {
    const client = await subscribed();
    await client.submit(rename("Mine"));
    fake.editAsOtherClient(KEY, rename("Theirs"));

    const log = await client.fetchLog(1);

    const mine = must(client.lastSent);
    expect(mine).toMatchObject({ v: 1, seq: 1 });
    expect(log).toEqual([
      { v: 1, src: mine.src, seq: 1, op: expect.any(Array) as unknown },
      { v: 2, src: "other-client", seq: 1, op: expect.any(Array) as unknown },
    ]);
    await expect(client.fetchLog(3)).resolves.toEqual([]);
  });

  it.each<FetchMode>(["silent", "error", "bare", "close", "snapshot"])(
    "gives nothing when the server's answer is %s",
    async (mode) => {
      expireFetches();
      const client = await subscribed();
      fake.fetchMode = mode;

      await expect(client.fetchLog(1)).resolves.toBeUndefined();
    },
  );

  it("writes as before after a refused fetch", async () => {
    const client = await subscribed();
    fake.fetchMode = "error";
    await client.fetchLog(1);

    await client.submit(rename("Still fine"));

    expect(fake.trip(KEY).title).toBe("Still fine");
  });

  it("is not asked, by any pool, for a while after one refusal", async () => {
    const client = await subscribed();
    fake.fetchMode = "error";
    await expect(client.fetchLog(1)).resolves.toBeUndefined();

    fake.fetchMode = "answer";
    await expect(client.fetchLog(1)).resolves.toBeUndefined();
    const other = new ShareDBPool(config());
    const elsewhere = other.get(KEY);
    await elsewhere.subscribe();
    await expect(elsewhere.fetchLog(1)).resolves.toBeUndefined();
    other.closeAll();

    expect(fake.fetchCount).toBe(1);
  });

  /**
   * Stops the clock the pause is measured by, and lets `ms` pass on it. With real time added,
   * no test could ask at the very moment the pause ends.
   */
  function clock(): (ms: number) => void {
    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    return (ms) => {
      now += ms;
    };
  }

  it.each<FetchMode>(["silent", "error", "bare", "snapshot"])(
    "is asked again 5 minutes after an answer of %s, and not before",
    async (mode) => {
      const restore = expireFetches();
      const pass = clock();
      fake.fetchMode = mode;
      await (await subscribed()).fetchLog(1);
      // A busy machine can be slower than the shortened timeout to answer
      restore();
      fake.fetchMode = "answer";
      pool.evict(KEY);
      const client = await subscribed();

      pass(299_000);
      await expect(client.fetchLog(1)).resolves.toBeUndefined();
      pass(1_000);
      await expect(client.fetchLog(1)).resolves.toEqual([]);
      expect(fake.fetchCount).toBe(2);
    },
  );

  // A timer left behind would drop the socket 3 seconds after a fetch that was answered
  it("stops waiting once it has its answer", async () => {
    const client = await subscribed();
    await client.submit(rename("Mine"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(client.fetchLog(1)).resolves.toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves out an op from before the version asked for, though it comes while waiting", async () => {
    const client = await subscribed();
    await client.submit(rename("Mine"));
    const release = fake.holdNextFetch();
    const fetching = client.fetchLog(2);
    const internals = client as unknown as { ws: { emit: (e: string, d: Buffer) => void } };

    const late = { a: "op", v: 0, src: "other-client", seq: 1, op: [] };
    internals.ws.emit("message", Buffer.from(JSON.stringify(late)));
    release();

    await expect(fetching).resolves.toEqual([]);
  });

  // So that an answer that comes after all cannot pass for the next one
  it("drops the socket whose answer it stopped waiting for", async () => {
    const restore = expireFetches();
    const pass = clock();
    const client = await subscribed();
    await client.submit(rename("Mine"));
    const release = fake.holdNextFetch();

    await expect(client.fetchLog(1)).resolves.toBeUndefined();
    expect(client.isSubscribed).toBe(false);

    restore();
    pass(300_000);
    pool.evict(KEY);
    const next = (await subscribed()).fetchLog(1);
    release();
    await expect(next).resolves.toHaveLength(1);
  });

  // A refusal that names nothing ends the wait, though the answer asked for may still come
  it("drops the socket when something else ends the wait for its answer", async () => {
    const pass = clock();
    const client = await subscribed();
    await client.submit(rename("Mine"));
    const release = fake.holdNextFetch();
    const first = client.fetchLog(1);
    await until(() => fake.fetchCount === 1);
    const internals = client as unknown as { ws: { emit: (e: string, d: Buffer) => void } };

    internals.ws.emit("message", Buffer.from('{"code":4002,"message":"Nope"}'));

    await expect(first).resolves.toBeUndefined();
    expect(client.isSubscribed).toBe(false);
    pass(300_000);
    pool.evict(KEY);
    const next = (await subscribed()).fetchLog(1);
    release();
    await expect(next).resolves.toHaveLength(1);
  });

  it.each<[string, (client: ShareDBClient) => void]>([
    [
      "we close the connection",
      (client) => {
        client.close();
      },
    ],
    [
      "we replace the socket",
      (client) => {
        (client as unknown as { retireSocket: () => void }).retireSocket();
      },
    ],
    [
      "the server throttles us",
      (client) => {
        const internals = client as unknown as { ws: { emit: (e: string, d: Buffer) => void } };
        internals.ws.emit("message", Buffer.from('{"code":4001,"message":"Too many requests"}'));
      },
    ],
    [
      "the connection is lost",
      () => {
        fake.dropConnections();
      },
    ],
  ])("is asked again when %s before the answer", async (why, interrupt) => {
    const client = await subscribed();
    const release = fake.holdNextFetch();
    const first = client.fetchLog(1);

    interrupt(client);
    await expect(first).resolves.toBe(why === "the server throttles us" ? "throttled" : undefined);
    release();

    pool.evict(KEY);
    await expect((await subscribed()).fetchLog(1)).resolves.toEqual([]);
  });

  it("does not ask before subscribing", async () => {
    await expect(pool.get(KEY).fetchLog(1)).resolves.toBeUndefined();
    expect(fake.fetchCount).toBe(0);
  });

  it("gives nothing when the request cannot be sent", async () => {
    const client = await subscribed();
    const internals = client as unknown as { send: () => void };
    vi.spyOn(internals, "send").mockImplementationOnce(() => {
      throw new Error("closed");
    });

    // Settled before a ping can make its way there and back, so without waiting out the timeout
    const first = Promise.race([client.fetchLog(1), fake.flush().then(() => "still waiting")]);

    await expect(first).resolves.toBeUndefined();
    // Nothing was asked, so nothing went unanswered
    await expect(client.fetchLog(1)).resolves.toEqual([]);
  });

  it("takes no notice of an answer nobody is waiting for", async () => {
    const client = await subscribed();
    const internals = client as unknown as { ws: { emit: (e: string, d: Buffer) => void } };

    internals.ws.emit("message", Buffer.from('{"a":"f","c":"TripPlans"}'));

    await expect(client.fetchLog(1)).resolves.toEqual([]);
  });

  it("says that an op went unanswered", async () => {
    const client = await subscribed();
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(
      (fn: () => void, ms?: number, ...args: []) => real(fn, ms === 10_000 ? 20 : ms, ...args),
    );
    fake.ignoreNextOp({ applied: false });

    await expect(client.submit(rename("Lost"))).rejects.toThrow("Submit op timeout");
  });

  it("is not dropped for being behind while it waits for an answer", async () => {
    const client = await subscribed();
    client.on("remoteOp", () => undefined);
    fake.editAsOtherClient(KEY, rename("Unheard"));
    await fake.flush();
    const behind = client as unknown as { diverged: boolean };
    behind.diverged = true;

    const fetching = client.fetchLog(1);

    expect(client.needsRefetch).toBe(false);
    await fetching;
    expect(client.needsRefetch).toBe(true);
  });
});

describe("ShareDBClient resending an op", () => {
  it("keeps the first identity, so that a ShareDB server does not commit it twice", async () => {
    fake.deduplicates = true;
    const first = await subscribed();
    const ops = rename("Once");
    await first.submit(ops);
    const sent = must(first.lastSent);
    pool.evict(KEY);

    const second = await subscribed();
    await second.submit(ops, sent.v, sent);

    expect(second.lastSent).toEqual(sent);
    expect(fake.version(KEY)).toBe(2);
  });
});
