import { afterEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_WAIT_MS, trackWrite, writesSettled } from "../../src/lifecycle.ts";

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
