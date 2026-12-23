import { vi } from "vitest";

/**
 * For a promise that should settle without fake time passing. A bare `await` on one that a mutant
 * leaves pending lasts until the test times out, which under Stryker is most of the run.
 */
export async function settlesAtOnce<T>(promise: Promise<T>): Promise<T> {
  const state = { pending: true };
  const mark = () => (state.pending = false);
  promise.then(mark, mark);
  await vi.advanceTimersByTimeAsync(0);
  if (state.pending) throw new Error("promise still pending");
  return promise;
}
