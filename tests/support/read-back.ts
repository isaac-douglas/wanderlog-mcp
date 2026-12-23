// Wanderlog's REST read has been seen to lag behind an acknowledged write (live run
// 51416324310), so live checks read again for a few seconds. A write that never lands still
// fails, and the printed count says how often and how far the read was behind.
import { expect } from "vitest";

const DELAYS_MS = [250, 500, 1_000, 2_000];

/** Reads until `check` passes on what was read, then returns it. */
export async function readBack<T>(read: () => Promise<T>, check: (value: T) => void): Promise<T> {
  const started = performance.now();
  for (let tries = 1; ; tries++) {
    const value = await read();
    let failure: Error | undefined;
    try {
      check(value);
    } catch (err) {
      failure = err as Error;
    }
    const delay = DELAYS_MS[tries - 1];
    if (failure === undefined || delay === undefined) {
      const took = `${String(Math.round(performance.now() - started))} ms`;
      const outcome = failure === undefined ? "ok" : "never matched";
      // Test names are public already; nothing that was read goes into this line
      console.log(
        `read-back ${outcome}: ${String(tries)} tries, ${took} [${String(expect.getState().currentTestName)}]`,
      );
      if (failure !== undefined) throw failure;
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
