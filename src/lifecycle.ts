// What shutting down has to wait for: tool calls that may be changing a trip.

/** Longer than a save usually takes; a client that is closing will not wait much more. */
export const SHUTDOWN_WAIT_MS = 10_000;

const writes = new Set<Promise<unknown>>();

/** Counts a call that may change something, until it settles. */
export function trackWrite<T>(work: Promise<T>): Promise<T> {
  const settled: Promise<unknown> = work
    .catch(() => undefined)
    .finally(() => writes.delete(settled));
  writes.add(settled);
  return work;
}

/** Resolves once no write is in flight, or false after `timeoutMs`. */
export async function writesSettled(timeoutMs = SHUTDOWN_WAIT_MS): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
  });
  const drained = async () => {
    // One may start while another is awaited
    while (writes.size > 0) await Promise.all(writes);
    return true;
  };
  try {
    return await Promise.race([drained(), late]);
  } finally {
    clearTimeout(timer);
  }
}
