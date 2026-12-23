import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isBusy,
  READ_WAIT_MS,
  readsSettled,
  SHUTDOWN_WAIT_MS,
  trackCall,
  trackRead,
  trackWrite,
  writesSettled,
} from "../../src/lifecycle.ts";

function pending() {
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Whether it has resolved by now, and with what. */
function watch(promise: Promise<boolean>): () => Promise<boolean | "waiting"> {
  let outcome: boolean | "waiting" = "waiting";
  void promise.then((value) => (outcome = value));
  return async () => {
    await vi.advanceTimersByTimeAsync(0);
    return outcome;
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("writesSettled", () => {
  it("resolves at once when nothing is being written", async () => {
    vi.useFakeTimers();

    await expect(watch(writesSettled())()).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for every write, one begun while waiting and one that fails included", async () => {
    vi.useFakeTimers();
    const first = pending();
    const second = pending();
    const tracked = trackWrite(first.promise);
    const settled = watch(writesSettled());

    const failing = trackWrite(second.promise);
    first.resolve("done");
    await expect(tracked).resolves.toBe("done");
    await expect(settled()).resolves.toBe("waiting");

    second.reject(new Error("refused"));
    await expect(failing).rejects.toThrow("refused");
    await expect(settled()).resolves.toBe(true);
  });

  it("gives up after the time limit", async () => {
    vi.useFakeTimers();
    const stuck = pending();
    void trackWrite(stuck.promise);
    const settled = watch(writesSettled());

    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAIT_MS - 1);
    await expect(settled()).resolves.toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    await expect(settled()).resolves.toBe(false);
    stuck.resolve("late");
  });

  it("is given ten seconds", () => {
    expect(SHUTDOWN_WAIT_MS).toBe(10_000);
  });
});

describe("readsSettled", () => {
  it("waits two seconds for reads, apart from the writes", async () => {
    vi.useFakeTimers();
    const read = pending();
    void trackRead(read.promise);
    const reads = watch(readsSettled());

    await expect(watch(writesSettled())()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(READ_WAIT_MS - 1);
    await expect(reads()).resolves.toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);

    await expect(reads()).resolves.toBe(false);
    expect(READ_WAIT_MS).toBe(2_000);
    read.resolve("late");
  });
});

describe("isBusy", () => {
  it("holds while any of an owner's calls runs", async () => {
    const owner = {};
    const first = pending();
    const second = pending();
    expect(isBusy(owner)).toBe(false);

    const tracked = trackCall(owner, first.promise);
    const failing = trackCall(owner, second.promise);
    expect(isBusy({})).toBe(false);
    first.resolve("done");
    await tracked;
    expect(isBusy(owner)).toBe(true);

    second.reject(new Error("refused"));
    await expect(failing).rejects.toThrow("refused");
    expect(isBusy(owner)).toBe(false);
  });
});
