import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.ts";
import { ShareDBClient, ShareDBPool } from "../../src/transport/sharedb.ts";
import { until } from "../support/harness.ts";
import { FakeWanderlog, SESSION_SECRET, type FetchMode } from "../support/fake-wanderlog.ts";
import { must } from "../support/must.ts";
import { KEY, lisbonTrip } from "../support/trips.ts";

let fake: FakeWanderlog;
let pool: ShareDBPool;

beforeEach(async () => {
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

async function subscribed(): Promise<ShareDBClient> {
  const client = pool.get(KEY);
  await client.subscribe();
  return client;
}

const rename = (to: string) => [{ p: ["title"], od: fake.trip(KEY).title, oi: to }];

/** Fires the client's fetch timeout at once. */
function expireFetches(): void {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (fn: () => void, ms?: number, ...args: []) => real(fn, ms === 3_000 ? 20 : ms, ...args),
  );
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
      { v: 1, src: mine.src, seq: 1 },
      { v: 2, src: "other-client", seq: 1 },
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

  it("stops asking after three fetches in a row go unanswered, for every trip of the pool", async () => {
    const client = await subscribed();
    fake.fetchMode = "error";
    for (let i = 0; i < 4; i++) await expect(client.fetchLog(1)).resolves.toBeUndefined();
    expect(fake.fetchCount).toBe(3);

    pool.evict(KEY);
    fake.fetchMode = "answer";
    await expect((await subscribed()).fetchLog(1)).resolves.toBeUndefined();
    expect(fake.fetchCount).toBe(3);
  });

  it("forgets earlier failures once a fetch is answered", async () => {
    const client = await subscribed();
    for (const mode of ["error", "error", "answer", "error", "error"] as const) {
      fake.fetchMode = mode;
      await client.fetchLog(1);
    }
    fake.fetchMode = "answer";

    await expect(client.fetchLog(1)).resolves.toEqual([]);
  });

  it("does not ask before subscribing", async () => {
    await expect(pool.get(KEY).fetchLog(1)).resolves.toBeUndefined();
    expect(fake.fetchCount).toBe(0);
  });

  it("gives nothing when the request cannot be sent", async () => {
    const client = await subscribed();
    const internals = client as unknown as { send: () => void };
    vi.spyOn(internals, "send").mockImplementation(() => {
      throw new Error("closed");
    });

    // Settled before a ping can make its way there and back, so without waiting out the timeout
    const first = Promise.race([client.fetchLog(1), fake.flush().then(() => "still waiting")]);

    await expect(first).resolves.toBeUndefined();
  });

  it("ignores an answer that comes after we gave up on it", async () => {
    const client = await subscribed();
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(
      (fn: () => void, ms?: number, ...args: []) => {
        if (ms !== 3_000) return real(fn, ms, ...args);
        // Before the request has even gone out
        queueMicrotask(fn);
        return real(() => undefined, 0);
      },
    );

    await expect(client.fetchLog(1)).resolves.toBeUndefined();
    await until(() => fake.fetchCount === 1);
    await fake.flush();

    await client.submit(rename("Still fine"));
    expect(fake.trip(KEY).title).toBe("Still fine");
  });

  it("stops asking after three, for a client on its own as well", async () => {
    const config = (pool as unknown as { config: Config }).config;
    const client = new ShareDBClient(config, KEY);
    await client.subscribe();
    fake.fetchMode = "error";

    for (let i = 0; i < 4; i++) await client.fetchLog(1);
    client.close();

    expect(fake.fetchCount).toBe(3);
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
