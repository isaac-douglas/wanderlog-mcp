import type { CacheEntry } from "../cache/trip-cache.js";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import { defined } from "../guards.js";
import { applyOp, type Json0Op } from "../ot/apply.js";
import type { TripPlan } from "../types.js";
import { reanchorOps, verifyOps } from "../ot/verify.js";
import type { LogEntry, SentOp, ShareDBClient } from "../transport/sharedb.js";

/** The client a mutation submits on, which changes when its trip has to be fetched afresh. */
export interface Link {
  client: ShareDBClient;
}

/** A first send and one more, only ever after finding the first is not there. */
const MAX_SENDS = 2;
/** How long to give Wanderlog's copy of the trip before believing that a change is not in it. */
const SECOND_LOOK_MS = 750;

const LOOK_FIRST =
  "Look at the trip with wanderlog_get_trip before trying again, so the change is not made twice.";

const unconfirmed = () =>
  new WanderlogError(
    "Could not confirm that Wanderlog saved this change.",
    "unconfirmed",
    LOOK_FIRST,
  );

/** Wanderlog has applied ops it reported as rejected, and without the log only its word is left. */
const rejectedSoLook = (rejection: unknown) => {
  const { message, code } = rejection as WanderlogError;
  return new WanderlogError(
    message,
    code,
    "Check the trip with wanderlog_get_trip before trying again, in case the change was made all the same.",
  );
};

const notSaved = () =>
  new WanderlogError(
    "Wanderlog did not save this change.",
    "not_saved",
    "It is safe to try again.",
  );

const storedTwice = () =>
  new WanderlogError(
    "Wanderlog seems to have saved this change twice.",
    "stored_twice",
    "Check the trip with wanderlog_get_trip and remove the extra copy.",
  );

/**
 * Sends a batch and makes sure of what became of it: returns once the change is known to be in
 * the trip and throws otherwise. The entry then holds our batch applied to what we saw or, with
 * `othersChanged` set, a new snapshot that has the change among others'.
 *
 * An acknowledgement is not proof: the live service has lost and doubled acked writes, and
 * has applied ops it reported as rejected. So every ack is followed by a look at the op log,
 * which decides alone when it shows our write and no other. Otherwise, as after any sign of
 * trouble, the trip itself is read.
 */
export async function checkedSubmit(
  ctx: AppContext,
  tripKey: string,
  entry: CacheEntry,
  link: Link,
  batch: Json0Op[],
  /** Called right before the first send, to stop it by throwing. */
  beforeSend?: () => void,
): Promise<void> {
  let ops = batch;
  let resend: SentOp | undefined;
  entry.justBefore = undefined;
  // Only for a batch of which nothing has gone out, and only once
  const moved: { already?: boolean } = {};
  const earlier: Sends = {};
  const move = async () => {
    moved.already = true;
    ops = await onNewClient(ctx, tripKey, entry, ops);
    link.client = entry.client;
  };
  for (let attempt = 1; ; attempt++) {
    // The connection can go between the steps of one call. Nothing of this one has been sent
    // yet, so it is written again for the trip as it now is
    if (attempt === 1 && !moved.already && !link.client.isSubscribed) await move();
    if (attempt === 1) beforeSend?.();
    const before = entry.snapshot;
    let failure: { error: unknown; rejected: boolean } | undefined;
    try {
      await submitWithRateLimitRetry(link.client, ops, resend, earlier);
    } catch (error) {
      const code = error instanceof WanderlogError ? error.code : undefined;
      // A socket can be closing and not yet reported closed. Nothing went out on it
      if (code === "ws_not_open" && attempt === 1 && !moved.already) {
        await move();
        attempt = 0;
        continue;
      }
      // The resend did not get through, but its error would sound as if nothing had gone out
      if (attempt > 1 && earlier.mayHaveArrived && code && NOT_SENT_AGAIN.has(code)) {
        ctx.tripCache.invalidate(tripKey);
        throw unconfirmed();
      }
      if (!isNeverProcessed(error)) ctx.tripCache.invalidate(tripKey);
      if (!code || !OUTCOME_UNKNOWN_CODES.has(code)) throw error;
      failure = { error, rejected: code === "ws_op_rejected" };
    }
    const sent = link.client.lastSent;
    if (failure && !sent) throw failure.error;

    if (!failure) {
      try {
        ctx.tripCache.applyLocalOp(tripKey, ops, link.client.version);
      } catch (err) {
        ctx.tripCache.invalidate(tripKey);
        throw err;
      }
      if (!entry.outOfDate) {
        if (!sent) return;
        const log = await readLog(link.client, sent);
        // Throttled however long we waited: that is no fault of the write, so the ack stands
        if (log === "throttled") return;
        if (log?.length === 1 && isOurs(defined(log[0]), sent)) return;
      }
    }

    // Something is off, so only the trip itself can say what happened. No copy of it older
    // than this can: the version we wrote for, or the one our ack promised
    const known = link.client.latestVersion;
    const reread = async () => {
      try {
        await refreshEntry(ctx, tripKey, entry);
      } catch {
        // The cause may carry transport details; all the caller needs is what we know
        if (failure) throw unconfirmed();
        throw new WanderlogError(
          "Wanderlog accepted a change, but the trip could not be re-read afterwards, so any later steps of this request may not have been made.",
          "reread_failed",
          "Check the trip with wanderlog_get_trip, and redo only what is missing.",
        );
      }
      link.client = entry.client;
      entry.othersChanged = true;
    };
    // An ack with nothing to look up can only come from a stand-in client
    if (!sent) return reread();

    const look = async () => {
      await reread();
      const read = await readLog(link.client, sent);
      const log = read === "throttled" ? undefined : read;
      const verdict = verifyOps(before, ops, entry.snapshot);
      // The fetched log shows the client versions the copy may not have reached
      const behind = entry.version < Math.max(known, link.client.latestVersion);
      // A log with versions missing cannot say what did not happen, such as a later removal
      const whole = log && covers(log, sent.v, entry.version) ? log : undefined;
      return {
        log: whole,
        ours: log?.filter((logged) => isOurs(logged, sent)) ?? [],
        verdict,
        behind,
      };
    };
    let seen = await look();
    // Wanderlog's reads can lag behind its writes. A copy older than we know the trip to be is
    // asked for again, as is one that lacks a change nothing has acknowledged
    if (seen.behind || (failure && seen.verdict === "missing")) {
      await new Promise((resolve) => setTimeout(resolve, SECOND_LOOK_MS));
      seen = await look();
    }

    const { log, verdict, ours: mine } = seen;
    if (mine.length > 1 || verdict === "duplicated") throw storedTwice();
    // A copy too old says nothing, either way: what a removal took may not be in it yet
    if (seen.behind) throw unconfirmed();
    // What others wrote ahead of ours, on top of what we saw, for a delete to say what it took
    const [landed] = mine;
    if (landed && log) {
      const ahead = log.filter((logged) => logged.v < landed.v);
      entry.justBefore = replay(before, ahead);
    }
    if (verdict === "present") return;
    // Acked, and since changed again by someone else: theirs to decide, not ours to repair
    if (verdict === "unclear") {
      if (failure) throw unconfirmed();
      return;
    }

    // Missing. If later edits follow ours in the log, one of them may have taken it out
    const [first] = mine;
    if (first && log?.some((logged) => logged.v > first.v)) throw unconfirmed();
    // A plain rejection, with nobody else writing, is an answer rather than an accident
    if (failure?.rejected && !log?.length) throw rejectedSoLook(failure.error);
    // Without the log, a copy behind its own writes would look just like this
    if (!log) throw unconfirmed();

    const again = attempt < MAX_SENDS ? reanchorOps(before, ops, entry.snapshot) : undefined;
    if (!again) {
      // Only an ack says which version must have the change, and so that a copy without it is
      // not merely behind
      if (!failure) throw notSaved();
      throw failure.rejected ? rejectedSoLook(failure.error) : unconfirmed();
    }
    ops = again;
    // Under the same identity, so that a server which has it after all does not apply it twice.
    // Once the log shows it was taken and the trip that it is not there, that would only get
    // it acked again without being applied
    resend = first ? undefined : sent;
  }
}

/** `trip` with the logged ops applied, or undefined where they do not apply. */
export function replay(trip: TripPlan, log: LogEntry[]): TripPlan | undefined {
  try {
    return log.reduce((each, { op }) => applyOp(each, op ?? []), trip);
  } catch {
    return undefined;
  }
}

const isOurs = (logged: LogEntry, sent: SentOp) =>
  logged.src === sent.src && logged.seq === sent.seq;

const REFRESH_THROTTLED_MS = 2_000;

/** Reads the trip afresh into `entry`, trying twice, with a wait if the first was throttled. */
async function refreshEntry(ctx: AppContext, tripKey: string, entry: CacheEntry): Promise<void> {
  const refresh = () => ctx.tripCache.refresh(tripKey, entry);
  await refresh().catch(async (err: unknown) => {
    if (err instanceof WanderlogError && err.code === "rate_limited") {
      await new Promise((resolve) => setTimeout(resolve, REFRESH_THROTTLED_MS));
    }
    await refresh();
  });
}

/** Brings `entry` over to a new connection, and `ops` to what it shows. */
async function onNewClient(
  ctx: AppContext,
  tripKey: string,
  entry: CacheEntry,
  ops: Json0Op[],
): Promise<Json0Op[]> {
  const before = entry.snapshot;
  try {
    await refreshEntry(ctx, tripKey, entry);
  } catch {
    ctx.tripCache.invalidate(tripKey);
    // The cause may carry transport details
    throw notSaved();
  }
  entry.othersChanged = true;
  const moved = reanchorOps(before, ops, entry.snapshot);
  if (!moved) throw notSaved();
  return moved;
}

/** Whether `log`, which starts at `from`, has every version up to, not including, `to`. */
const covers = (log: LogEntry[], from: number, to: number) =>
  log.filter((logged) => logged.v < to).length === to - from;

const LOG_RETRY_DELAYS_MS = [2_000, 4_000];

/**
 * The log since `sent` was written, if the server gives one that says who wrote what. A
 * throttled fetch is asked again, as the write it is about must not suffer for it.
 */
async function readLog(client: ShareDBClient, sent: SentOp) {
  let log = await client.fetchLog(sent.v);
  for (const delay of LOG_RETRY_DELAYS_MS) {
    if (log !== "throttled") break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    log = await client.fetchLog(sent.v);
  }
  if (log === "throttled") return log;
  const signed = (logged: LogEntry) => logged.src !== undefined && logged.seq !== undefined;
  return log?.every(signed) ? log : undefined;
}

/** Errors after which the op may or may not be in the document. */
const OUTCOME_UNKNOWN_CODES = new Set([
  "ws_op_rejected",
  "ws_error",
  "ws_rejected",
  "ws_closed",
  "submit_timeout",
]);

/** Errors that end a resend and say nothing of the send before it. */
const NOT_SENT_AGAIN = new Set(["ws_not_open", "not_subscribed", "rate_limited", "ws_send_failed"]);

const NEVER_PROCESSED_CODES = new Set(["empty_op", "rate_limited", "ws_not_open"]);

function isNeverProcessed(err: unknown): boolean {
  return err instanceof WanderlogError && NEVER_PROCESSED_CODES.has(err.code);
}

const RATE_LIMIT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000];
const VERSION_AHEAD_RETRY_MS = 750;

/** What is known of the sends of one batch so far. */
interface Sends {
  /** Set once the server may have one of them: any but a throttled, unsent or "ahead" one. */
  mayHaveArrived?: boolean;
}

// A rate-limited op (code 4001) is rejected before the server processes it —
// it never acks and never applies — so resubmitting the same ops at the same
// version is safe. Every retry goes out under the first send's `src` and `seq`, so that a
// server which did apply it says so rather than applying it again. Burst mutations (e.g. an LLM building a full itinerary)
// hit the limit routinely; waiting out the window beats surfacing an error.
async function submitWithRateLimitRetry(
  client: ShareDBClient,
  ops: Json0Op[],
  resend: SentOp | undefined,
  sends: Sends,
): Promise<void> {
  // Edits that arrive during a backoff move the client on, but not the paths in these ops
  const writtenFor = client.version;
  let attempt = 0;
  let caughtUp = false;
  let again = resend;
  for (;;) {
    try {
      await client.submit(ops, writtenFor, again);
      sends.mayHaveArrived = true;
      return;
    } catch (err) {
      const code = err instanceof WanderlogError ? err.code : undefined;
      // A connection lost while we waited: nothing went out this time, but what became of the
      // send before is for the trip to say
      if (again !== resend && (code === "not_subscribed" || code === "ws_not_open")) {
        throw new WanderlogError("The connection dropped before a retry", "ws_closed");
      }
      // ShareDB applies nothing before refusing a version as ahead
      if (code !== "not_subscribed" && code !== "version_ahead" && !isNeverProcessed(err)) {
        sends.mayHaveArrived = true;
      }
      again = client.lastSent;
      // The server gave us this version, so whatever it checked against was behind, and a
      // moment later it may not be
      if (code === "version_ahead" && !caughtUp) {
        caughtUp = true;
        await new Promise((r) => setTimeout(r, VERSION_AHEAD_RETRY_MS));
      } else if (code === "rate_limited" && attempt < RATE_LIMIT_RETRY_DELAYS_MS.length) {
        await new Promise((r) => setTimeout(r, RATE_LIMIT_RETRY_DELAYS_MS[attempt]));
        attempt += 1;
      } else if (code === "version_ahead") {
        throw new WanderlogError(
          (err as WanderlogError).message,
          code,
          "Check the trip with wanderlog_get_trip, and try again if the change is not there.",
        );
      } else {
        throw err;
      }
    }
  }
}
