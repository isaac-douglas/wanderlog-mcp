// One-off: removes the live-test account from a trip it does not own. A dry run unless
// APPLY=true. The logs are public: print only fixed labels, booleans, counts and HTTP statuses,
// never anything read from a response or an error.
//
// Leaving a trip is the same request an owner sends to trash it (the web app's "Leave this trip"),
// and the server tells them apart by who is signed in. So the checks that the account does not own
// the trip are what keeps it from being trashed: never weaken them.
//
// Exit codes:
//   0  dry run passed, or removal verified: not listed, not a member, owner and members unchanged
//   1  aborted before the removal request, or the reads show it failed, changed other members, or
//      left the trip marked deleted
//   2  the account lost access, so whether the trip and its other members are intact is unknown
//      (a deleted trip looks the same): ask the owner
//   3  inconclusive after the removal request: check by hand before running again

const BASE_URL = "https://wanderlog.com";
const TEST_USERNAME = "mcptest20261222";
const LISTS = ["ownTripPlans", "friendsPrivateSharedTripPlans", "friendsTripPlans"];
// At most 8 + MAX_TRIP_READS requests, so 180 s: well inside the workflow's job timeout, which
// must never end a run between the removal and its check
const MAX_TRIP_READS = 10;
const TIMEOUT_MS = 10_000;
const NOT_VERIFIED = 1;
const ACCESS_LOST = 2;
const INCONCLUSIVE = 3;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const TRIP_PATH = /^\/api\/tripPlans\/[A-Za-z0-9_-]+$/;
let removalAttempted = false;

// Everything read from a response stays unknown until the code has checked it
/** @typedef {{ id?: unknown, key?: unknown, keyType?: unknown, user?: { id?: unknown } | null }} Entry */
/** @typedef {Entry & { id: number, key: string }} Listed */
/** @typedef {{ id?: unknown, userId?: unknown, editors?: unknown, contributors?: unknown, deletedAt?: unknown }} Trip */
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
    get: (/** @type {string} */ path) => send("GET", path),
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
  const others = (/** @type {number[]} */ ids) =>
    [...new Set(ids.filter((id) => id !== userId))].sort();
  return {
    ownerId: /** @type {number} */ (trip.userId),
    member: editors.includes(userId) || contributors.includes(userId),
    editor: editors.includes(userId),
    ownerIsEditor: editors.includes(/** @type {number} */ (trip.userId)),
    hasEditors: trip.editors !== undefined,
    hasContributors: trip.contributors !== undefined,
    otherIds: others([...editors, ...contributors]),
    others: JSON.stringify([others(editors), others(contributors)]),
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
 * Only fresh reads say what happened: the response to the DELETE is not proof either way.
 * @param {Api} api
 * @param {Awaited<ReturnType<typeof confirmNotOwner>>} before
 * @param {Log} log
 */
async function verify(api, before, log) {
  const { userId } = before;
  const listed = (await readLists(api)).some((t) => t.id === before.id || t.key === before.key);
  const response = await readTrip(api, before.key);
  // A session that died would show empty lists and refuse the trip, which looks like success
  await readUser(api);
  log(`trip still listed: ${String(listed)}`);
  const unknown = (/** @type {number} */ code) => {
    log("trip and other members intact: unknown");
    return code;
  };

  if (succeeded(response)) {
    const { tripPlan } = /** @type {Body} */ (response.body);
    const after = membership(tripPlan, userId);
    if (tripPlan?.id !== before.id) throw new Abort("a trip does not have its listed id");
    log("trip still readable: true");
    const trashed = Boolean(tripPlan.deletedAt);
    log(`trip marked deleted: ${String(trashed)}`);
    if (trashed) return NOT_VERIFIED;
    log(`account still a member: ${String(after.member)}`);
    if (after.member) return NOT_VERIFIED;
    const missing =
      (before.hasEditors && !after.hasEditors) ||
      (before.hasContributors && !after.hasContributors);
    log(`member lists missing: ${String(missing)}`);
    if (missing) return unknown(INCONCLUSIVE);
    const unchanged = after.ownerId === before.ownerId && after.others === before.others;
    log(`owner and other members unchanged: ${String(unchanged)}`);
    if (!unchanged) return NOT_VERIFIED;
    return listed ? INCONCLUSIVE : 0;
  }

  const { status, body } = response;
  const refused = status === 403 || status === 404 || (status === 200 && body?.success === false);
  if (!refused) throw new Abort(`reading the trip afterwards failed (HTTP ${String(status)})`);
  log("trip still readable: false");
  if (listed) return unknown(INCONCLUSIVE);
  log("account lost access: true");
  return unknown(ACCESS_LOST);
}

/**
 * Returns the exit code.
 * @param {{ cookie: string | undefined, apply?: boolean, baseUrl?: string | undefined,
 *   timeoutMs?: number | undefined, log?: Log }} options
 */
export async function run({ cookie, apply = false, baseUrl, timeoutMs, log = console.log }) {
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

    const code = await verify(api, verified, log);
    log(`removal verified: ${String(code === 0)}`);
    return code;
  } catch (err) {
    log(`aborted: ${err instanceof Abort ? err.message : "unexpected error"}`);
    log(`removal request sent: ${String(sent)}`);
    return sent ? INCONCLUSIVE : NOT_VERIFIED;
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
