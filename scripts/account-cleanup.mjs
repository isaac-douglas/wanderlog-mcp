// One-off: removes the live-test account from a trip it does not own. A dry run unless
// APPLY=true. The logs are public: print only fixed labels, booleans, counts and HTTP statuses,
// never anything read from a response or an error.
//
// Leaving a trip is the same request an owner sends to trash it (the web app's "Leave this trip"),
// and the server tells them apart by who is signed in. So the checks that the account does not own
// the trip are what keeps it from being trashed: never weaken them.
//
// After that request nothing may read the trip by its key. A signed-in read of an edit key appears
// to add a reader who is not a member back to the trip, and to answer from before doing so, so a
// check that reads the trip undoes the removal and reports it done. Only the account's own lists
// can be checked from here: look at the trip and its members from outside.
//
// Exit codes:
//   0  dry run passed, or after the removal request both reads of the account's lists lack the trip
//   1  aborted before the removal request
//   3  inconclusive after the removal request (trip still listed, or a read failed): check by hand

import { setTimeout as sleep } from "node:timers/promises";

const BASE_URL = "https://wanderlog.com";
const TEST_USERNAME = "mcptest20261222";
const LISTS = ["ownTripPlans", "friendsPrivateSharedTripPlans", "friendsTripPlans"];
// At most 8 + MAX_TRIP_READS requests and one wait, so 185 s: well inside the workflow's job timeout, which
// must never end a run between the removal and its check
const MAX_TRIP_READS = 10;
const TIMEOUT_MS = 10_000;
// Between the two reads of the lists after the removal, in case the first one lags
const WAIT_MS = 5_000;
const NOT_SENT = 1;
const INCONCLUSIVE = 3;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const TRIP_PATH = /^\/api\/tripPlans\/[A-Za-z0-9_-]+$/;
let removalAttempted = false;

// Everything read from a response stays unknown until the code has checked it
/** @typedef {{ id?: unknown, key?: unknown, keyType?: unknown, user?: { id?: unknown } | null }} Entry */
/** @typedef {Entry & { id: number, key: string }} Listed */
/** @typedef {{ id?: unknown, userId?: unknown, editors?: unknown, contributors?: unknown }} Trip */
/**
 * @typedef {{ success?: unknown, tripPlan?: Trip | null,
 *   user?: { id?: unknown, username?: unknown } | null, [list: string]: unknown }} Body
 */
/** @typedef {{ status: number, body: Body | null }} Reply */
/** @typedef {ReturnType<typeof client>} Api */
/** @typedef {(line: string) => void} Log */

/** Its message is printed, so it must be a fixed label and at most an HTTP status. */
class Abort extends Error {}

/**
 * Same forms as `normalizeCookie` in src/config.ts.
 * @param {string | undefined} raw
 */
function cookieHeader(raw) {
  const cookie = (raw ?? "").trim();
  if (!cookie) throw new Abort("the cookie is not set");
  // fetch would quote a header it rejects in its error
  if (Array.from(cookie).some((c) => c < " " || c > "~")) {
    throw new Abort("the cookie has an unprintable character");
  }
  if (cookie.includes("connect.sid=")) return cookie;
  if (cookie.startsWith("s%3A") || cookie.startsWith("s:")) return `connect.sid=${cookie}`;
  throw new Abort("the cookie is not a connect.sid cookie");
}

/**
 * Exported for tests, as are `baseUrl` and `timeoutMs`: the CLI fixes both.
 * @param {{ cookie: string | undefined, baseUrl?: string | undefined,
 *   timeoutMs?: number | undefined }} options
 */
export function client({ cookie, baseUrl = BASE_URL, timeoutMs = TIMEOUT_MS }) {
  const headers = {
    Accept: "application/json, text/plain, */*",
    Cookie: cookieHeader(cookie),
    Origin: baseUrl,
    Referer: `${baseUrl}/`,
    "User-Agent": USER_AGENT,
  };

  /**
   * `status` is 0 when no response arrived; `body` is null when it was not JSON.
   * @param {"GET" | "DELETE"} method
   * @param {string} path
   * @returns {Promise<Reply>}
   */
  async function send(method, path) {
    let status = 0;
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      return { status, body: /** @type {Body | null} */ (await response.json()) };
    } catch {
      return { status, body: null };
    }
  }

  return {
    get(/** @type {string} */ path) {
      // See the header: reading the trip after the removal request would undo it
      if (removalAttempted && path !== "/api/user" && path !== "/api/tripPlans/home") {
        throw new Abort("refusing to read a trip after the removal request");
      }
      return send("GET", path);
    },
    /**
     * The only write. For the owner this same request trashes the trip.
     * @param {{ userId: number, ownerId: number, key: string }} facts
     */
    // Not async: a refusal throws before the caller can count the request as sent
    leave({ userId, ownerId, key }) {
      const path = `/api/tripPlans/${key}`;
      if (!Number.isInteger(userId) || !Number.isInteger(ownerId) || ownerId === userId) {
        throw new Abort("refusing to remove a trip the account may own");
      }
      if (!TRIP_PATH.test(path)) throw new Abort("refusing an unexpected request");
      if (removalAttempted) throw new Abort("refusing a second removal request");
      removalAttempted = true;
      return send("DELETE", path);
    },
  };
}

const succeeded = (/** @type {Reply} */ { status, body }) =>
  status >= 200 && status < 300 && body?.success === true;

/**
 * @param {Reply} response
 * @param {string} what
 */
function demand(response, what) {
  if (!succeeded(response)) throw new Abort(`${what} failed (HTTP ${String(response.status)})`);
  return /** @type {Body} */ (response.body);
}

/** @param {Api} api */
async function readUser(api) {
  const { user } = demand(await api.get("/api/user"), "reading the signed-in user");
  if (user?.username !== TEST_USERNAME || !Number.isInteger(user.id)) {
    throw new Abort("the signed-in user is not the test account");
  }
  return /** @type {number} */ (user.id);
}

/** @param {Api} api */
async function readLists(api) {
  const body = demand(await api.get("/api/tripPlans/home"), "reading the trip lists");
  const lists = LISTS.map((name) => {
    const value = body[name];
    if (!Array.isArray(value)) throw new Abort("a trip list is missing");
    const trips = /** @type {(Entry | null)[]} */ (value);
    if (!trips.every((t) => typeof t?.key === "string" && /^[A-Za-z0-9_-]+$/.test(t.key))) {
      throw new Abort("a listed trip has no usable key");
    }
    if (!trips.every((t) => Number.isInteger(t?.id))) throw new Abort("a listed trip has no id");
    return /** @type {Listed[]} */ (trips);
  });
  return lists.flat();
}

// No registerView: looking must not change anything
const readTrip = (/** @type {Api} */ api, /** @type {string} */ key) =>
  api.get(`/api/tripPlans/${key}?clientSchemaVersion=2`);

/** @param {unknown} [members] */
function memberIds(members = []) {
  const list = /** @type {({ id?: unknown } | null)[]} */ (members);
  if (!Array.isArray(members) || !list.every((m) => Number.isInteger(m?.id))) {
    throw new Abort("a trip has an unexpected member list");
  }
  return list.map((m) => /** @type {number} */ (m?.id));
}

/**
 * @param {Trip | null | undefined} value
 * @param {number} userId
 */
function membership(value, userId) {
  if (!Number.isInteger(value?.userId)) throw new Abort("a trip has no owner");
  const trip = /** @type {Trip} */ (value);
  const editors = memberIds(trip.editors);
  const contributors = memberIds(trip.contributors);
  return {
    ownerId: /** @type {number} */ (trip.userId),
    member: editors.includes(userId) || contributors.includes(userId),
    editor: editors.includes(userId),
    ownerIsEditor: editors.includes(/** @type {number} */ (trip.userId)),
    otherIds: [...new Set([...editors, ...contributors].filter((id) => id !== userId))],
  };
}

/**
 * @param {Api} api
 * @param {number} userId
 * @param {Log} log
 */
async function findTrip(api, userId, log) {
  const all = await readLists(api);
  // By id: one trip can be listed under more than one key
  const trips = /** @type {Map<number, string>} */ (new Map());
  for (const t of all) {
    if (t.user?.id === userId) continue;
    if (!trips.has(t.id) || t.keyType === "edit") trips.set(t.id, t.key);
  }
  log(`listed trips to check: ${String(trips.size)}`);
  if (trips.size > MAX_TRIP_READS) throw new Abort("too many trips to check");

  const matches = [];
  for (const [id, key] of trips) {
    const { tripPlan } = demand(await readTrip(api, key), "reading a listed trip");
    const found = membership(tripPlan, userId);
    if (tripPlan?.id !== id) throw new Abort("a trip does not have its listed id");
    if (found.ownerId !== userId && found.member) matches.push({ id, key });
  }
  log(`trips owned by others that the account is a member of: ${String(matches.length)}`);
  const [match] = matches;
  if (matches.length !== 1 || !match) throw new Abort("expected exactly one such trip");

  const { id, key } = match;
  const isMatch = (/** @type {Listed} */ t) => t.id === id || t.key === key;
  // Which list holds it says nothing about ownership: `ownTripPlans` also holds trips the account
  // only edits (seen in a dry run), and the web app decides for each card from the trip's owner
  return { id, key, listedOwners: all.filter(isMatch).map((t) => t.user?.id) };
}

/**
 * Run last before the write, on fresh reads: everything that shows the account is not the owner.
 * @param {Api} api
 * @param {number} firstUserId
 * @param {Awaited<ReturnType<typeof findTrip>>} match
 * @param {Log} log
 */
async function confirmNotOwner(api, firstUserId, match, log) {
  const userId = await readUser(api);
  const { tripPlan } = demand(await readTrip(api, match.key), "reading the trip again");
  const found = membership(tripPlan, userId);
  const notOwner = found.ownerId !== userId;
  const others = found.otherIds.length > 0;
  const namesAnother = match.listedOwners.every((id) => Number.isInteger(id) && id !== userId);
  log(`account is not the owner: ${String(notOwner)}`);
  log(`listing entry names another owner: ${String(namesAnother)}`);
  log(`owner is listed as a member: ${String(found.ownerIsEditor)}`);
  log(`other members present: ${String(others)}`);

  if (userId !== firstUserId) throw new Abort("the signed-in user changed");
  if (tripPlan?.id !== match.id) throw new Abort("a trip does not have its listed id");
  if (!notOwner) throw new Abort("the account owns the trip");
  if (!match.listedOwners.every((id) => id === found.ownerId)) {
    throw new Abort("the trip lists do not agree on the owner");
  }
  if (!found.ownerIsEditor) throw new Abort("the trip's owner is not among its editors");
  if (!found.editor) throw new Abort("the account is not among the trip's editors");
  if (!others) throw new Abort("the trip shows no other members");
  log(`other members: ${String(found.otherIds.length)}`);
  return { ...found, ...match, userId };
}

/**
 * The response to the DELETE is not proof either way. Never reads the trip itself: see the header.
 * @param {Api} api
 * @param {Awaited<ReturnType<typeof confirmNotOwner>>} before
 * @param {number} waitMs
 * @param {Log} log
 */
async function verify(api, before, waitMs, log) {
  const isListed = async () =>
    (await readLists(api)).some((t) => t.id === before.id || t.key === before.key);
  const first = await isListed();
  await sleep(waitMs);
  const second = await isListed();
  // A session that died could be shown empty lists, which looks like success
  await readUser(api);
  log(`trip still listed, first read: ${String(first)}`);
  log(`trip still listed, second read: ${String(second)}`);
  return !first && !second;
}

/**
 * Returns the exit code.
 * @param {{ cookie: string | undefined, apply?: boolean, baseUrl?: string | undefined,
 *   timeoutMs?: number | undefined, waitMs?: number, log?: Log }} options
 */
export async function run({
  cookie,
  apply = false,
  baseUrl,
  timeoutMs,
  waitMs = WAIT_MS,
  log = console.log,
}) {
  let sent = false;
  try {
    const api = client({ cookie, baseUrl, timeoutMs });
    log(`mode: ${apply ? "apply" : "dry run"}`);
    const userId = await readUser(api);
    log("test account verified: true");
    const match = await findTrip(api, userId, log);
    const verified = await confirmNotOwner(api, userId, match, log);
    if (!apply) {
      log("dry run complete, nothing changed");
      return 0;
    }

    const pending = api.leave(verified);
    sent = true;
    const response = await pending;
    log(`removal request: HTTP ${String(response.status)}, success ${String(succeeded(response))}`);

    const gone = await verify(api, verified, waitMs, log);
    log(`account no longer lists the trip: ${String(gone)}`);
    log("check the trip and its members from outside");
    return gone ? 0 : INCONCLUSIVE;
  } catch (err) {
    log(`aborted: ${err instanceof Abort ? err.message : "unexpected error"}`);
    log(`removal request sent: ${String(sent)}`);
    return sent ? INCONCLUSIVE : NOT_SENT;
  }
}

if (process.argv[1] === import.meta.filename) {
  const crash = () => {
    console.log("aborted: uncaught error");
    // The removal request may already be on its way
    process.exit(INCONCLUSIVE);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  process.exitCode = await run({
    cookie: process.env["WANDERLOG_COOKIE"],
    apply: process.env["APPLY"] === "true",
  });
}
