import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheEntry } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { TripPlan } from "../../src/types.ts";
import { submitOp as realSubmitOp } from "../../src/tools/shared.ts";
import { settlesAtOnce } from "../support/settles-at-once.ts";

type Snapshot = TripPlan & { counter: number };

interface FakeClient {
  isSubscribed: boolean;
  version: number;
  submit(ops: Json0Op[]): Promise<void>;
}

function makeEntry(client: FakeClient): CacheEntry {
  return {
    snapshot: { counter: 0 } as Snapshot,
    version: 0,
    geos: [],
    client: client as unknown as CacheEntry["client"],
    remoteOpListener: () => undefined,
    closedListener: () => undefined,
  };
}

function makeFakeContext(
  options: {
    submitDelay?: number;
    failOn?: (callIndex: number) => boolean;
    failApply?: boolean;
  } = {},
) {
  const entries = new Map<string, CacheEntry>();
  const clients = new Map<string, FakeClient>();
  const activeByTrip = new Map<string, number>();
  let activeTotal = 0;
  let maxActiveTotal = 0;
  let maxActiveSameTrip = 0;
  let callIndex = 0;
  let invalidateCount = 0;
  let applyLocalOpCount = 0;
  let getEntryCount = 0;

  const getClient = (tripKey: string): FakeClient => {
    let client = clients.get(tripKey);
    if (!client) {
      client = {
        isSubscribed: true,
        version: 0,
        async submit() {
          const thisCall = callIndex++;
          const activeForTrip = (activeByTrip.get(tripKey) ?? 0) + 1;
          activeByTrip.set(tripKey, activeForTrip);
          activeTotal++;
          maxActiveSameTrip = Math.max(maxActiveSameTrip, activeForTrip);
          maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
          await new Promise((resolve) => setTimeout(resolve, options.submitDelay ?? 5));
          activeByTrip.set(tripKey, activeForTrip - 1);
          activeTotal--;
          if (options.failOn?.(thisCall)) {
            throw new Error(`simulated failure on call ${String(thisCall)}`);
          }
          this.version++;
        },
      };
      clients.set(tripKey, client);
    }
    return client;
  };

  const getEntry = (tripKey: string): CacheEntry => {
    getEntryCount++;
    let entry = entries.get(tripKey);
    if (!entry) {
      entry = makeEntry(getClient(tripKey));
      entries.set(tripKey, entry);
    }
    return entry;
  };

  const ctx = {
    pool: {
      get: (tripKey: string) => getClient(tripKey),
    },
    tripCache: {
      getEntry: (tripKey: string) => Promise.resolve(getEntry(tripKey)),
      applyLocalOp: (tripKey: string, ops: Json0Op[], version: number) => {
        applyLocalOpCount++;
        if (options.failApply) throw new Error("simulated apply failure");
        const entry = getEntry(tripKey);
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: (tripKey: string) => {
        invalidateCount++;
        entries.delete(tripKey);
        const client = clients.get(tripKey);
        if (client) client.isSubscribed = false;
        clients.delete(tripKey);
      },
    },
  } as unknown as AppContext;

  return {
    ctx,
    entry: (tripKey = "tripA") => getEntry(tripKey),
    counts: () => ({
      applyLocalOpCount,
      getEntryCount,
      invalidateCount,
      maxActiveSameTrip,
      maxActiveTotal,
    }),
  };
}

const increment = async (_entry: CacheEntry, submit: (ops: Json0Op[]) => Promise<void>) =>
  submit([{ p: ["counter"], na: 1 }]);

// Runs past every fake submit and stops short of the first rate-limit retry, so a mutant that
// retries or hangs fails at once, not at the test timeout
async function submitOp<T>(...args: Parameters<typeof realSubmitOp<T>>): Promise<T> {
  const result = realSubmitOp(...args);
  result.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(100);
  return settlesAtOnce(result);
}

describe("submitOp per-trip mutation transaction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("serializes same-trip mutations", async () => {
    const fake = makeFakeContext({ submitDelay: 15 });
    await Promise.all(Array.from({ length: 5 }, () => submitOp(fake.ctx, "tripA", increment)));
    expect(fake.counts().maxActiveSameTrip).toBe(1);
    expect((fake.entry().snapshot as Snapshot).counter).toBe(5);
  });

  it("runs different-trip mutations in parallel", async () => {
    const fake = makeFakeContext({ submitDelay: 20 });
    await Promise.all([
      submitOp(fake.ctx, "tripA", increment),
      submitOp(fake.ctx, "tripB", increment),
      submitOp(fake.ctx, "tripC", increment),
    ]);
    expect(fake.counts().maxActiveTotal).toBe(3);
  });

  it("recovers the queue after a failed submit", async () => {
    const fake = makeFakeContext({ failOn: (index) => index === 0 });
    const results = await Promise.allSettled([
      submitOp(fake.ctx, "tripA", increment),
      submitOp(fake.ctx, "tripA", increment),
      submitOp(fake.ctx, "tripA", increment),
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  });

  it("gives queued callbacks the snapshot updated by prior mutations", async () => {
    const fake = makeFakeContext({ submitDelay: 15 });
    const seen: number[] = [];
    const mutation = (entry: CacheEntry, submit: (ops: Json0Op[]) => Promise<void>) => {
      seen.push((entry.snapshot as Snapshot).counter);
      return submit([{ p: ["counter"], na: 1 }]);
    };
    await Promise.all([
      submitOp(fake.ctx, "tripA", mutation),
      submitOp(fake.ctx, "tripA", mutation),
    ]);
    expect(seen).toEqual([0, 1]);
  });

  it("applies successful batches to the stable cache entry", async () => {
    const fake = makeFakeContext();
    const entry = fake.entry();
    await submitOp(fake.ctx, "tripA", increment);
    expect(fake.entry()).toBe(entry);
    expect((entry.snapshot as Snapshot).counter).toBe(1);
    expect(fake.counts()).toMatchObject({
      applyLocalOpCount: 1,
      invalidateCount: 0,
    });
  });

  it("invalidates on submit or local-apply failure", async () => {
    const submitFailure = makeFakeContext({ failOn: () => true });
    await expect(submitOp(submitFailure.ctx, "tripA", increment)).rejects.toThrow(
      "simulated failure",
    );
    expect(submitFailure.counts().invalidateCount).toBe(1);

    const applyFailure = makeFakeContext({ failApply: true });
    await expect(submitOp(applyFailure.ctx, "tripA", increment)).rejects.toThrow(
      "simulated apply failure",
    );
    expect(applyFailure.counts().invalidateCount).toBe(1);
  });

  // This stand-in cannot read a trip again, so nothing can be sent over a new connection
  it("invalidates when the subscription closes before submit", async () => {
    const fake = makeFakeContext();
    await expect(
      submitOp(fake.ctx, "tripA", (entry, submit) => {
        (entry.client as unknown as FakeClient).isSubscribed = false;
        return submit([{ p: ["counter"], na: 1 }]);
      }),
    ).rejects.toMatchObject({ code: "not_saved", message: "Wanderlog did not save this change." });
    expect(fake.counts()).toMatchObject({ invalidateCount: 1, applyLocalOpCount: 0 });
  });

  // A tool's own check of the result failing says the cached copy is not to be trusted
  it("invalidates when the callback throws after a successful submit", async () => {
    const fake = makeFakeContext();
    await expect(
      submitOp(fake.ctx, "tripA", async (entry, submit) => {
        await increment(entry, submit);
        throw new Error("check failed");
      }),
    ).rejects.toThrow("check failed");
    expect(fake.counts()).toMatchObject({ applyLocalOpCount: 1, invalidateCount: 1 });
  });

  it("does not invalidate on callback validation errors", async () => {
    const fake = makeFakeContext();
    await expect(
      submitOp(fake.ctx, "tripA", () => {
        throw new Error("validation failed");
      }),
    ).rejects.toThrow("validation failed");
    expect(fake.counts().invalidateCount).toBe(0);
    await expect(submitOp(fake.ctx, "tripA", increment)).resolves.toBeUndefined();
  });

  it("hands back what the callback returns", async () => {
    const fake = makeFakeContext();
    await expect(submitOp(fake.ctx, "tripA", () => "done")).resolves.toBe("done");
  });
});
