import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TripCache } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { WanderlogError } from "../../src/errors.ts";
import type { Json0Op } from "../../src/ot/apply.ts";
import { submitOp } from "../../src/tools/shared.ts";
import type { RestClient } from "../../src/transport/rest.ts";
import type { ShareDBPool } from "../../src/transport/sharedb.ts";
import { must } from "../support/must.ts";
import { settlesAtOnce } from "../support/settles-at-once.ts";

class FakeShareDBClient extends EventEmitter {
  public isSubscribed = false;
  public subscribeCalled = 0;
  public submitCalled = 0;
  public closeCalled = 0;
  public closeDuringSubscribe = false;
  public needsRefetch = false;

  constructor(
    public version: number,
    private readonly title: string,
  ) {
    super();
  }

  get latestVersion() {
    return this.version;
  }

  subscribe() {
    this.subscribeCalled++;
    this.isSubscribed = true;
    if (this.closeDuringSubscribe) this.isSubscribed = false;
    return Promise.resolve({
      title: this.title,
      itinerary: { sections: [] },
    });
  }

  submit(): Promise<void> {
    if (!this.isSubscribed) return Promise.reject(new Error("not subscribed"));
    this.submitCalled++;
    this.version++;
    return Promise.resolve();
  }

  disconnect(code = 1000): void {
    this.isSubscribed = false;
    this.emit("closed", code);
  }

  close(): void {
    this.closeCalled++;
    this.isSubscribed = false;
  }
}

class FakeShareDBPool {
  public readonly created = new Map<string, FakeShareDBClient[]>();
  private readonly clients = new Map<string, FakeShareDBClient>();

  get(tripKey: string): FakeShareDBClient {
    let client = this.clients.get(tripKey);
    if (!client) {
      const tripClients = this.created.get(tripKey) ?? [];
      const sequence = tripClients.length + 1;
      client = new FakeShareDBClient(sequence * 10, `${tripKey} snapshot ${String(sequence)}`);
      tripClients.push(client);
      this.created.set(tripKey, tripClients);
      this.clients.set(tripKey, client);
    }
    return client;
  }

  evict(tripKey: string, expectedClient?: unknown): boolean {
    const client = this.clients.get(tripKey);
    if (!client || (expectedClient && client !== expectedClient)) return false;
    this.clients.delete(tripKey);
    client.close();
    return true;
  }

  has(tripKey: string): boolean {
    return this.clients.has(tripKey);
  }
}

function makeCache(): {
  cache: TripCache;
  pool: FakeShareDBPool;
  getTripCalls: () => number;
} {
  let getTripCalls = 0;
  const rest = {
    getTripWithResources: () => {
      getTripCalls++;
      return Promise.resolve({ geos: [] });
    },
  } as unknown as RestClient;
  const pool = new FakeShareDBPool();
  return {
    cache: new TripCache(rest, pool as unknown as ShareDBPool),
    pool,
    getTripCalls: () => getTripCalls,
  };
}

describe("TripCache subscription lifecycle", () => {
  it("unregisters client listeners and evicts the client on invalidate", async () => {
    const { cache, pool } = makeCache();

    await cache.get("tripA");
    const client = must(must(pool.created.get("tripA"))[0]);
    expect(client.listenerCount("remoteOp")).toBe(1);
    expect(client.listenerCount("closed")).toBe(1);

    cache.invalidate("tripA");

    expect(client.listenerCount("remoteOp")).toBe(0);
    expect(client.listenerCount("closed")).toBe(0);
    expect(client.closeCalled).toBe(1);
    expect(pool.has("tripA")).toBe(false);
  });

  it("does not evict a replacement client when invalidating an absent entry", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const firstClient = must(must(pool.created.get("tripA"))[0]);
    firstClient.disconnect();
    const replacementClient = pool.get("tripA");

    cache.invalidate("tripA");

    expect(pool.has("tripA")).toBe(true);
    expect(replacementClient.closeCalled).toBe(0);
  });

  it("treats repeated invalidation as a no-op", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const client = must(must(pool.created.get("tripA"))[0]);

    cache.invalidate("tripA");
    cache.invalidate("tripA");

    expect(client.closeCalled).toBe(1);
    expect(pool.has("tripA")).toBe(false);
  });

  it("recovers from a normal close with a fresh client and snapshot", async () => {
    const { cache, pool, getTripCalls } = makeCache();
    await cache.getEntry("tripA");
    const firstClient = must(must(pool.created.get("tripA"))[0]);

    firstClient.disconnect(1000);

    expect(firstClient.listenerCount("remoteOp")).toBe(0);
    expect(firstClient.listenerCount("closed")).toBe(0);
    expect(pool.has("tripA")).toBe(false);

    const second = await cache.getEntry("tripA");
    const secondClient = must(must(pool.created.get("tripA"))[1]);
    expect(second.snapshot.title).toBe("tripA snapshot 2");
    expect(second.version).toBe(20);
    expect(secondClient).not.toBe(firstClient);
    expect(secondClient.subscribeCalled).toBe(1);
    expect(getTripCalls()).toBe(2);
  });

  it("uses the same lazy recovery path after an abnormal close", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const firstClient = must(must(pool.created.get("tripA"))[0]);

    firstClient.disconnect(1006);

    expect(pool.has("tripA")).toBe(false);
    expect(firstClient.closeCalled).toBe(1);
    const trip = await cache.get("tripA");
    expect(trip.title).toBe("tripA snapshot 2");
  });

  it("recovers the next mutation after a close races an earlier submit", async () => {
    const { cache, pool } = makeCache();
    const ctx = {
      pool: pool as unknown as ShareDBPool,
      tripCache: cache,
    } as AppContext;
    await expect(
      submitOp(ctx, "tripA", (entry, submit) => {
        const ops: Json0Op[] = [
          {
            p: ["title"],
            od: entry.snapshot.title,
            oi: "interrupted mutation",
          },
        ];
        (entry.client as unknown as FakeShareDBClient).disconnect(1000);
        return submit(ops);
      }),
      // The title it would replace reads differently on the new connection, so it is not sent
    ).rejects.toMatchObject({ code: "not_saved" });

    await submitOp(ctx, "tripA", (entry, submit) =>
      submit([
        {
          p: ["title"],
          od: entry.snapshot.title,
          oi: "recovered mutation",
        },
      ]),
    );

    const freshClient = must(must(pool.created.get("tripA"))[1]);
    expect(freshClient.submitCalled).toBe(1);
    expect((await cache.get("tripA")).title).toBe("recovered mutation");
  });

  // Its client has a gap, which only the write itself may act on
  it("leaves a write under way its client, and replaces it for the next reader", async () => {
    const { cache, pool } = makeCache();
    const ctx = { pool: pool as unknown as ShareDBPool, tripCache: cache } as AppContext;

    await submitOp(ctx, "tripA", async (entry) => {
      (entry.client as unknown as FakeShareDBClient).needsRefetch = true;
      expect((await cache.get("tripA")).title).toBe("tripA snapshot 1");
    });

    expect((await cache.get("tripA")).title).toBe("tripA snapshot 2");
    expect(pool.created.get("tripA")).toHaveLength(2);
  });

  it("tells whoever still holds a dropped entry that it is out of date", async () => {
    const { cache } = makeCache();
    const entry = await cache.getEntry("tripA");

    cache.invalidate("tripA");

    expect(entry.outOfDate).toBe(true);
  });

  it("replaces an unsubscribed entry even when no close event was observed", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const firstClient = must(must(pool.created.get("tripA"))[0]);
    firstClient.isSubscribed = false;

    const trip = await cache.get("tripA");

    expect(trip.title).toBe("tripA snapshot 2");
    expect(firstClient.closeCalled).toBe(1);
    expect(pool.created.get("tripA")).toHaveLength(2);
  });

  it("does not publish a snapshot if the subscription closes before caching", async () => {
    const { cache, pool } = makeCache();
    const client = pool.get("tripA");
    client.closeDuringSubscribe = true;

    await expect(cache.get("tripA")).rejects.toMatchObject({ code: "ws_closed" });
    expect(client.listenerCount("remoteOp")).toBe(0);
    expect(client.listenerCount("closed")).toBe(0);
    expect(client.closeCalled).toBe(1);
    expect(pool.has("tripA")).toBe(false);
  });

  it("handles repeated subscribe and invalidate cycles without leaking listeners", async () => {
    const { cache, pool } = makeCache();

    for (let i = 0; i < 5; i++) {
      await cache.get("tripA");
      const client = must(must(pool.created.get("tripA"))[i]);
      expect(client.listenerCount("remoteOp")).toBe(1);
      expect(client.listenerCount("closed")).toBe(1);
      cache.invalidate("tripA");
      expect(client.listenerCount("remoteOp")).toBe(0);
      expect(client.listenerCount("closed")).toBe(0);
    }
  });

  it("unregisters listeners and evicts every cached client on clear", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    await cache.get("tripB");
    const clientA = must(must(pool.created.get("tripA"))[0]);
    const clientB = must(must(pool.created.get("tripB"))[0]);

    cache.clear();

    for (const client of [clientA, clientB]) {
      expect(client.listenerCount("remoteOp")).toBe(0);
      expect(client.listenerCount("closed")).toBe(0);
      expect(client.closeCalled).toBe(1);
    }
    expect(pool.has("tripA")).toBe(false);
    expect(pool.has("tripB")).toBe(false);
  });
});

describe("TripCache.read", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeSlowCache(subscribe: () => Promise<unknown>) {
    const restTrip = { title: "rest snapshot", itinerary: { sections: [] } };
    const rest = {
      getTripWithResources: () => Promise.resolve({ geos: [] }),
      getTrip: () => Promise.resolve(restTrip),
    } as unknown as RestClient;
    const pool = new FakeShareDBPool();
    pool.get("tripA").subscribe = subscribe as never;
    return { cache: new TripCache(rest, pool as unknown as ShareDBPool), restTrip };
  }

  it("serves a warm entry from the cache without touching REST", async () => {
    const { cache, getTripCalls } = makeCache();
    await cache.get("tripA");
    const before = getTripCalls();

    const trip = await cache.read("tripA");

    expect(trip.title).toBe("tripA snapshot 1");
    expect(getTripCalls()).toBe(before);
  });

  it("falls back to REST when the cold subscribe outlasts the timeout", async () => {
    const { cache, restTrip } = makeSlowCache(() => new Promise(() => undefined));

    const reading = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(10);

    await expect(settlesAtOnce(reading)).resolves.toBe(restTrip);
  });

  it("waits 5 seconds for the subscribe when no timeout is given", async () => {
    const { cache, restTrip } = makeSlowCache(() => new Promise(() => undefined));
    let settled = false;

    const reading = cache.read("tripA").finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(settlesAtOnce(reading)).resolves.toBe(restTrip);
  });

  it("logs a failure that has no code as unknown", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let fail!: (err: Error) => void;
    const { cache } = makeSlowCache(() => new Promise((_resolve, reject) => (fail = reject)));

    const reading = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(10);
    await settlesAtOnce(reading);
    fail(new Error("SECRETKEY"));

    await vi.waitFor(() => {
      expect(log.mock.calls).toEqual([
        ["[wanderdog] background subscribe for a trip failed (unknown)"],
      ]);
    });
    log.mockRestore();
  });

  it("propagates a subscribe failure that beats the timeout", async () => {
    const { cache } = makeSlowCache(() => {
      return Promise.reject(new Error("auth expired"));
    });

    await expect(settlesAtOnce(cache.read("tripA", 1000))).rejects.toThrow("auth expired");
  });

  it("logs, rather than leaks, a subscribe that fails after the REST fallback", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let fail!: (err: Error) => void;
    const { cache, restTrip } = makeSlowCache(
      () => new Promise((_resolve, reject) => (fail = reject)),
    );

    const reading = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(settlesAtOnce(reading)).resolves.toBe(restTrip);
    fail(new WanderlogError("Trip SECRETKEY subscription closed", "ws_closed"));

    await vi.waitFor(() => {
      expect(log.mock.calls).toEqual([
        ["[wanderdog] background subscribe for a trip failed (ws_closed)"],
      ]);
    });
    log.mockRestore();
  });
});

describe("TripCache reads", () => {
  it("shares one subscription between concurrent first reads", async () => {
    const { cache, pool, getTripCalls } = makeCache();

    const [a, b] = await Promise.all([cache.get("tripA"), cache.get("tripA")]);

    expect(a).toBe(b);
    expect(getTripCalls()).toBe(1);
    expect(pool.created.get("tripA")).toHaveLength(1);
  });
});

describe("TripCache edits made elsewhere", () => {
  it("applies another client's edit to that trip only, without refetching", async () => {
    const { cache, pool, getTripCalls } = makeCache();
    await cache.get("tripA");
    await cache.get("tripB");
    const clientB = must(must(pool.created.get("tripB"))[0]);

    clientB.emit(
      "remoteOp",
      [{ p: ["title"], od: "tripB snapshot 1", oi: "Edited in the browser" }],
      15,
    );

    const [a, b] = [await cache.getEntry("tripA"), await cache.getEntry("tripB")];
    expect(b.snapshot.title).toBe("Edited in the browser");
    expect(b.version).toBe(15);
    expect(a.snapshot.title).toBe("tripA snapshot 1");
    expect(a.version).toBe(10);
    expect(getTripCalls()).toBe(2);
  });

  it("drops a trip whose cached copy can no longer take the edit, then refetches it", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const client = must(must(pool.created.get("tripA"))[0]);

    client.emit("remoteOp", [{ p: ["itinerary", "sections", 3, "blocks", 0], li: {} }], 11);

    expect(client.closeCalled).toBe(1);
    expect(pool.has("tripA")).toBe(false);
    expect((await cache.get("tripA")).title).toBe("tripA snapshot 2");
  });
});

describe("TripCache.applyLocalOp", () => {
  it("applies our own acknowledged op and adopts the new version", async () => {
    const { cache } = makeCache();
    await cache.get("tripA");

    cache.applyLocalOp("tripA", [{ p: ["title"], od: "tripA snapshot 1", oi: "Renamed" }], 17);

    const entry = await cache.getEntry("tripA");
    expect(entry.snapshot.title).toBe("Renamed");
    expect(entry.version).toBe(17);
  });

  it("ignores an op for a trip that isn't cached", () => {
    const { cache } = makeCache();
    expect(() => {
      cache.applyLocalOp("tripA", [{ p: ["title"], oi: "x" }], 1);
    }).not.toThrow();
  });
});

describe("TripCache work that arrives late", () => {
  it("ignores events still in flight from a client it has dropped", async () => {
    const { cache, pool } = makeCache();
    const first = await cache.getEntry("tripA");
    cache.invalidate("tripA");
    // Nothing is cached now, so neither handler has anything to act on
    expect(() => {
      first.closedListener(1000);
    }).not.toThrow();
    const second = await cache.getEntry("tripA");

    first.remoteOpListener([{ p: ["title"], od: "tripA snapshot 2", oi: "Stale" }], 99);
    first.closedListener(1000);

    expect(await cache.getEntry("tripA")).toBe(second);
    expect([second.snapshot.title, second.version]).toEqual(["tripA snapshot 2", 20]);
    expect(must(must(pool.created.get("tripA"))[1]).closeCalled).toBe(0);
  });

  it("forgets an invalidated trip, so a late acknowledgement changes nothing", async () => {
    const { cache } = makeCache();
    const entry = await cache.getEntry("tripA");
    cache.invalidate("tripA");

    cache.applyLocalOp("tripA", [{ p: ["title"], od: "tripA snapshot 1", oi: "Late" }], 17);

    expect([entry.snapshot.title, entry.version]).toEqual(["tripA snapshot 1", 10]);
  });

  it("names the trip when its subscription closes before it can be cached", async () => {
    const { cache, pool } = makeCache();
    pool.get("tripA").closeDuringSubscribe = true;

    await expect(cache.get("tripA")).rejects.toThrow(
      "Trip tripA subscription closed before it could be cached",
    );
  });

  it("returns the live snapshot, leaving no timer, when a cold subscribe is quick", async () => {
    vi.useFakeTimers();
    try {
      const { cache } = makeCache();

      await expect(cache.read("tripA")).resolves.toMatchObject({ title: "tripA snapshot 1" });
      // Only the wait after which the unused trip is let go
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TripCache.applyLocalOp", () => {
  // Another edit arrived right behind our ack, so ours is no longer the next one
  it("leaves a copy that is already at the new version, and marks it out of date", async () => {
    const { cache } = makeCache();
    const entry = await cache.getEntry("tripA");
    const before = entry.snapshot;

    cache.applyLocalOp("tripA", [{ p: ["title"], od: before.title, oi: "Ours" }], entry.version);

    expect(entry.outOfDate).toBe(true);
    expect(entry.snapshot).toBe(before);
  });
});
