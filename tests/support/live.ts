// The only way live tests may write to Wanderlog. It proves the account is the dedicated test
// account, and refuses to change or delete a trip this run did not create.
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../../src/config.ts";
import { createContext, type AppContext } from "../../src/context.ts";
import { WanderlogError, WanderlogNotFoundError } from "../../src/errors.ts";
import { createTrip } from "../../src/tools/create-trip.ts";
import type { RestClient } from "../../src/transport/rest.ts";
import type { TripPlan, TripPlanSummary, User } from "../../src/types.ts";
import { must } from "./must.ts";

export const TITLE_PREFIX = "MCP test - ";
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const BACKOFF_MS = [2_000, 5_000, 10_000];

export function newRunId(env: NodeJS.ProcessEnv = process.env): string {
  if (env["GITHUB_RUN_ID"]) return `${env["GITHUB_RUN_ID"]}.${env["GITHUB_RUN_ATTEMPT"] ?? "1"}`;
  return `local-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

function isTransient(err: unknown): boolean {
  if (!(err instanceof WanderlogError)) return false;
  return ["network", "upstream_error", "rate_limited"].includes(err.code);
}

/** Only for calls that are safe to repeat: reads and deletes. */
export async function withBackoff<T>(run: () => Promise<T>, delays = BACKOFF_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (!isTransient(err) || attempt >= delays.length) throw err;
      await sleep(delays[attempt]);
    }
  }
}

/** A line break inside the cookie would make fetch print it in its error (public logs). */
export function assertCookieShape(raw: string | undefined): void {
  if (!raw?.trim()) throw new Error("WANDERLOG_COOKIE is not set");
  if (/[^ -~]/.test(raw.trim())) {
    throw new Error("WANDERLOG_COOKIE contains a line break or other unprintable character");
  }
}

/** Never names the signed-in user: the logs are public and it may be a personal account. */
export async function assertTestAccount(
  rest: Pick<RestClient, "getUser">,
  expected: string | undefined,
): Promise<User> {
  if (!expected) {
    throw new Error("WANDERLOG_TEST_USERNAME is not set; refusing to write to an unknown account");
  }
  const user = await withBackoff(() => rest.getUser());
  if (user.username !== expected) {
    throw new Error(
      `The cookie does not belong to the test account "${expected}"; nothing was written`,
    );
  }
  return user;
}

type CleanupRest = Pick<RestClient, "listTrips" | "getTrip" | "deleteTrip">;
// Titles come from the service unchecked, so one may be missing whatever the types say
interface Titled {
  title?: string | null;
}
type Candidate = Titled & Pick<TripPlan, "userId" | "createdAt">;

const titled = (trip: Titled, prefix: string): boolean => trip.title?.startsWith(prefix) === true;

/** A leftover from an earlier run: ours, named by the helper, and provably over a day old. */
export function isStaleTestTrip(trip: Candidate, userId: number, now: number): boolean {
  if (trip.userId !== userId || !titled(trip, TITLE_PREFIX)) return false;
  // An unreadable date gives NaN, which compares false: keep the trip
  return now - Date.parse(trip.createdAt) > STALE_AFTER_MS;
}

const isRefusedDelete = (err: unknown): err is WanderlogError =>
  err instanceof WanderlogError && err.code === "refused";

/** Whether this call deleted the trip: false when it was not there. A refusal is thrown. */
async function deleteIfPresent(
  rest: Pick<RestClient, "deleteTrip">,
  key: string,
): Promise<boolean> {
  try {
    await withBackoff(() => rest.deleteTrip(key));
    return true;
  } catch (err) {
    if (err instanceof WanderlogNotFoundError) return false;
    throw err;
  }
}

/**
 * Tries every match, so that one refusal does not keep the others from being deleted. `tried`
 * holds every key a delete was sent for, whatever the answer: only the list says what it did.
 */
async function deleteMatching(
  rest: CleanupRest,
  titlePrefix: string,
  matches: (trip: TripPlan) => boolean,
): Promise<{ deleted: number; tried: string[]; refused: number; unreadable: number }> {
  let deleted = 0;
  let refused = 0;
  let unreadable = 0;
  const tried: string[] = [];
  for (const summary of await withBackoff(() => rest.listTrips())) {
    if (!titled(summary, titlePrefix)) continue;
    let trip: TripPlan;
    try {
      trip = await withBackoff(() => rest.getTrip(summary.key));
    } catch (err) {
      if (!(err instanceof WanderlogNotFoundError)) throw err;
      unreadable++;
      continue;
    }
    if (!matches(trip)) continue;
    tried.push(summary.key);
    try {
      if (await deleteIfPresent(rest, summary.key)) deleted++;
    } catch (err) {
      if (!isRefusedDelete(err)) throw err;
      refused++;
    }
  }
  return { deleted, tried, refused, unreadable };
}

interface Account {
  rest: Pick<RestClient, "getUser">;
  config: Config;
}

/** Our own trips. `listTrips` turns a missing list into an empty one, which proves nothing. */
async function requireOwnTrips(config: Config): Promise<TripPlanSummary[]> {
  const response = await fetch(`${config.baseUrl}/api/tripPlans/home`, {
    headers: { Cookie: config.cookieHeader, "User-Agent": config.userAgent },
  });
  // A parse error quotes the body, keys and all, so it is dropped
  const reply: unknown = response.ok ? await response.json().catch(() => ({})) : {};
  const body = reply as { ownTripPlans?: unknown };
  if (!Array.isArray(body.ownTripPlans)) {
    throw new Error(
      `Could not check for leftover trips: no trip list (HTTP ${String(response.status)})`,
    );
  }
  return body.ownTripPlans as TripPlanSummary[];
}

/** A delete can answer 200 and do nothing, so only the list says whether a trip is gone. */
async function assertGone(
  { rest, config }: Account,
  user: User,
  remains: (trip: TripPlanSummary) => boolean,
): Promise<void> {
  const left = (await withBackoff(() => requireOwnTrips(config))).filter(remains).length;
  // A session that died mid-run would be shown someone else's list, or nobody's
  await assertTestAccount(rest, user.username);
  if (left > 0) throw new Error(`Could not delete ${String(left)} throwaway trip(s): still listed`);
}

/**
 * Deletes the leftovers of earlier runs. A refusal does not stop this one: `assertGone` is for
 * after the tests, and fails if a trip a delete was sent for is still listed then. Logs counts
 * only, as a trip key is a secret.
 */
export async function removeStaleTrips(
  account: { rest: CleanupRest & Account["rest"]; config: Config },
  user: User,
  now = Date.now(),
): Promise<{ removed: number; assertGone: () => Promise<void> }> {
  const { deleted, tried, refused, unreadable } = await deleteMatching(
    account.rest,
    TITLE_PREFIX,
    (trip) => isStaleTestTrip(trip, user.id, now),
  );
  if (refused > 0) {
    console.warn(
      `Wanderlog refused to delete ${String(refused)} leftover test trip(s); checking again after the tests`,
    );
  }
  if (unreadable > 0) {
    console.warn(`${String(unreadable)} listed test trip(s) could not be read; not deleted`);
  }
  const keys = new Set(tried);
  return {
    removed: deleted,
    assertGone: () => assertGone(account, user, (trip) => keys.has(trip.key)),
  };
}

/** Catches a trip this run created whose key never reached the suite that made it. */
export async function removeRunTrips(
  account: { rest: CleanupRest & Account["rest"]; config: Config },
  user: User,
  runId: string,
): Promise<number> {
  const prefix = `${TITLE_PREFIX}${runId} `;
  // A refusal is left to the check below: only the list says whether the trip is still there
  const { deleted } = await deleteMatching(account.rest, prefix, (trip) => trip.userId === user.id);
  await assertGone(account, user, (trip) => titled(trip, prefix));
  return deleted;
}

/**
 * Makes `ctx` refuse writes outside the trips it creates, whatever tool or test asks. Returns
 * the keys of those trips that still exist.
 */
function guardContext(ctx: AppContext, created: Set<string>) {
  const owned = new Set<string>();
  const refuse = (what: string) =>
    new Error(`Live-test guard: refusing to ${what} a trip this run did not create`);
  const { rest, pool } = ctx;

  const create = rest.createTrip.bind(rest);
  rest.createTrip = async (args) => {
    if (!args.title?.startsWith(TITLE_PREFIX)) {
      throw new Error(`Live-test guard: trip titles must start with "${TITLE_PREFIX}"`);
    }
    const trip = await create(args);
    owned.add(trip.key);
    created.add(trip.key);
    return trip;
  };

  const remove = rest.deleteTrip.bind(rest);
  rest.deleteTrip = async (key) => {
    if (!owned.has(key)) throw refuse("delete");
    await remove(key);
    owned.delete(key);
  };

  const setCurrency = rest.setCurrencyPreference.bind(rest);
  /** The currencies the code under test set, while a test lets it. */
  let currencies: string[] | undefined;
  rest.setCurrencyPreference = (currency, timeLimitMs) => {
    if (!currencies) {
      return Promise.reject(new Error("Live-test guard: account settings are not to be changed"));
    }
    currencies.push(currency);
    return setCurrency(currency, timeLimitMs);
  };
  const lettingCurrencyChanges = async <T>(run: () => Promise<T>) => {
    const sent: string[] = [];
    currencies = sent;
    try {
      return { result: await run(), sent };
    } finally {
      currencies = undefined;
    }
  };

  const get = pool.get.bind(pool);
  const guarded = new WeakSet();
  pool.get = (key) => {
    const client = get(key);
    if (!guarded.has(client)) {
      guarded.add(client);
      const submit = client.submit.bind(client);
      client.submit = (...args) =>
        owned.has(key) ? submit(...args) : Promise.reject(refuse("edit"));
    }
    return client;
  };

  return { owned, setCurrency, lettingCurrencyChanges };
}

interface NewTrip {
  label: string;
  destination: string;
  start: string;
  end: string;
}

export interface LiveSession {
  ctx: AppContext;
  user: User;
  /** Creates an empty private throwaway trip and returns its key. */
  createTrip(trip: NewTrip, onResult?: (text: string) => void): Promise<string>;
  /**
   * The one account setting a test may change, on the proven test account and only by asking
   * here; code under test that tries through `ctx` is still refused.
   */
  setTestCurrency: (currency: string) => Promise<void>;
  /**
   * For the one test of a tool that sets the currency itself: its calls pass while `run` does,
   * and are listed in `sent`. That test puts the old currency back.
   */
  lettingCurrencyChanges: <T>(run: () => Promise<T>) => Promise<{ result: T; sent: string[] }>;
  /** For code that writes around `ctx`, such as a raw socket. */
  assertOwned(key: string): void;
  /** Deletes every trip this session created; throws if one could not be deleted. */
  close(): Promise<void>;
}

export async function openLiveSession(): Promise<LiveSession> {
  const { env } = process;
  assertCookieShape(env["WANDERLOG_COOKIE"]);
  const ctx = createContext();
  const created = new Set<string>();
  const { owned, setCurrency, lettingCurrencyChanges } = guardContext(ctx, created);
  const user = await assertTestAccount(ctx.rest, env["WANDERLOG_TEST_USERNAME"]);
  ctx.userId = user.id;
  const runId = env["WANDERLOG_TEST_RUN_ID"] ?? newRunId(env);
  const paceMs = Number(env["WANDERLOG_TEST_PACE_MS"] ?? 2_000);

  return {
    ctx,
    user,
    async createTrip({ label, destination, start, end }, onResult) {
      await sleep(paceMs);
      const result = await createTrip(ctx, {
        destination,
        start_date: start,
        end_date: end,
        title: `${TITLE_PREFIX}${runId} ${label}`,
        privacy: "private",
      });
      const text = must(result.content[0]).text;
      const key = /Key: (\w+)/.exec(text)?.[1];
      if (result.isError || !key || !owned.has(key)) throw new Error(`create_trip failed: ${text}`);
      onResult?.(text);
      return key;
    },
    setTestCurrency: setCurrency,
    lettingCurrencyChanges,
    assertOwned(key) {
      if (!owned.has(key)) {
        throw new Error("Live-test guard: refusing to touch a trip this run did not create");
      }
    },
    async close() {
      ctx.tripCache.clear();
      ctx.pool.closeAll();
      const failures: unknown[] = [];
      for (const key of [...owned]) {
        try {
          await deleteIfPresent(ctx.rest, key);
          owned.delete(key);
        } catch (err) {
          // As above: a refusal is judged by the trip list, checked below
          if (!isRefusedDelete(err)) failures.push(err);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "Could not delete throwaway trips");
      }
      await assertGone(ctx, user, (trip) => created.has(trip.key));
    },
  };
}
