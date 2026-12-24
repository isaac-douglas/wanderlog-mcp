// The tool calls in flight: what shutting down waits for, and what keeps a session open.

/** Longer than a save usually takes; a client that is closing will not wait much more. */
export const SHUTDOWN_WAIT_MS = 10_000;
/** Time to send the replies to reads a client asked for before it closed stdin. */
export const READ_WAIT_MS = 2_000;

const writes = new Set<Promise<unknown>>();
const reads = new Set<Promise<unknown>>();
const owners = new WeakMap<object, { running: number }>();

function track<T>(set: Set<Promise<unknown>>, work: Promise<T>): Promise<T> {
  const settled: Promise<unknown> = work.catch(() => undefined).finally(() => set.delete(settled));
  set.add(settled);
  return work;
}

/** Counts a call that may change something, until it settles. */
export const trackWrite = <T>(work: Promise<T>): Promise<T> => track(writes, work);
/** Counts a call that only reads, until it settles. */
export const trackRead = <T>(work: Promise<T>): Promise<T> => track(reads, work);

/** Marks `owner` busy until the call settles. */
export function trackCall<T>(owner: object, work: Promise<T>): Promise<T> {
  const calls = owners.get(owner) ?? { running: 0 };
  owners.set(owner, calls);
  calls.running++;
  return work.finally(() => calls.running--);
}

export const isBusy = (owner: object): boolean => (owners.get(owner)?.running ?? 0) > 0;

/** Resolves once none is left in flight, or false after `timeoutMs`. */
async function drained(set: Set<Promise<unknown>>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
  });
  const emptied = async () => {
    // One may start while another is awaited
    while (set.size > 0) await Promise.all(set);
    return true;
  };
  try {
    return await Promise.race([emptied(), late]);
  } finally {
    clearTimeout(timer);
  }
}

export const writesSettled = (): Promise<boolean> => drained(writes, SHUTDOWN_WAIT_MS);
export const readsSettled = (): Promise<boolean> => drained(reads, READ_WAIT_MS);
