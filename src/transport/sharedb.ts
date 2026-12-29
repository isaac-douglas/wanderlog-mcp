import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { Config } from "../config.js";
import { codeSuffix, WanderlogAuthError, WanderlogError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { TripPlan } from "../types.js";

interface InitFrame {
  a: "init";
  id: string;
  protocol: number;
  protocolMinor: number;
  type: string;
}

interface HandshakeAckFrame {
  a: "hs";
  id: string;
  protocol: number;
  protocolMinor: number;
  type: string;
}

interface SubscribeAckFrame {
  a: "s";
  c: string;
  d: string;
  data?: { v: number; data: TripPlan };
}

interface OpFrame {
  a: "op";
  c: string;
  d: string;
  v: number;
  seq?: number;
  src?: string;
  op?: Json0Op[];
}

/** Ends the answer to a fetch: with a `v`, the ops since it came first, each in its own frame. */
interface FetchAckFrame {
  a: "f";
  c: string;
  d: string;
  data?: unknown;
}

type Frame = InitFrame | HandshakeAckFrame | SubscribeAckFrame | OpFrame | FetchAckFrame;

/** Who committed the op that took version `v`, as the server's op log tells it. */
export interface LogEntry {
  v: number;
  src: string | undefined;
  seq: number | undefined;
  op?: Json0Op[] | undefined;
}

/** What identifies an op we sent: enough to find it in the log, or to send it again. */
export interface SentOp {
  v: number;
  seq: number;
  /** The session it was first sent in; unset only if the server never gave us one. */
  src: string | undefined;
}

/** Live answers a fetch well within this (docs/findings.md, "Write verification"). */
const FETCH_TIMEOUT_MS = 3_000;

/** How long one unanswered fetch stops the asking, as each would slow a write. */
const FETCH_PAUSE_MS = 5 * 60_000;

/**
 * When to ask again, by `performance.now`. A fact about the server, not about a trip or a pool,
 * so one for the whole process.
 */
let askAgainAt = 0;

/** For tests, each of which has a server of its own. */
export function askForLogsAgain(): void {
  askAgainAt = 0;
}

/** A fetch given up for our own reasons has none, and says nothing about whether fetches work. */
type FetchOutcome = "answered" | "unanswered" | "throttled";

/** Often enough that a trip is not stale for long, rarely enough to be no load. */
const PING_MS = 30_000;
/** How many pings may bring nothing back, from a server that has never been seen to answer one. */
const UNPROVEN_SILENT_PINGS = 20;

/** Whether the server answers pings (RFC 6455 says it must; not seen live). For the process. */
let pongSeen = false;

export interface ShareDBClientEvents {
  /** A remote op (not one we submitted) was received. */
  remoteOp: [ops: Json0Op[], version: number];
  reconnected: [];
  closed: [code: number];
}

/** In our own words: the error of `ws` itself can quote a request header. */
const socketError = (err: unknown) =>
  new WanderlogError(`WebSocket connection failed${codeSuffix(err)}`, "ws_error");

const VERSION_AHEAD = "ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT";

/**
 * ShareDB JSONv0 client bound to a single trip key.
 * Exposes subscribe() for the initial snapshot, submit() for outgoing ops
 * (with version tracking and ack waiting), and a `remoteOp` event for ops
 * pushed by the server from other clients.
 */
export class ShareDBClient extends EventEmitter<ShareDBClientEvents> {
  private ws: WebSocket | undefined;
  private sessionId?: string;
  private handshakeComplete = false;
  private closedByUser = false;
  private reconnectAttempts = 0;
  private seqCounter = 0;
  private lastSentOp: SentOp | undefined;
  private snapshot?: TripPlan;
  private _version = 0;
  private _latest = 0;
  /** Our copy of the document is known to have missed something. */
  private diverged = false;
  private subscribed = false;
  private subscribePending:
    | {
        resolve: (ack: SubscribeAckFrame) => void;
        reject: (err: Error) => void;
        timer: NodeJS.Timeout;
      }
    | undefined;
  private pendingFetch:
    | {
        from: number;
        log: Map<number, LogEntry>;
        finish: (outcome?: FetchOutcome) => void;
      }
    | undefined;
  private readonly pendingOps = new Map<
    number,
    {
      sentVersion: number;
      /** Set on a resend. */
      src: string | undefined;
      resolve: () => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private connectPromise: Promise<void> | undefined;
  private subscribePromise: Promise<TripPlan> | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(
    private readonly config: Config,
    private readonly tripKey: string,
  ) {
    super();
  }

  get version(): number {
    return this._version;
  }

  /**
   * The newest version any snapshot or op has shown to exist, which is past `version` once
   * something has been missed.
   */
  get latestVersion(): number {
    return this._latest;
  }

  get isSubscribed(): boolean {
    return this.subscribed;
  }

  /**
   * The copy built from our events is behind the server's and only a new snapshot can repair it.
   * Held back while a write is in flight, since dropping this client would fail the write.
   */
  get needsRefetch(): boolean {
    return this.diverged && this.pendingOps.size === 0 && !this.pendingFetch;
  }

  /** The op most recently handed to the socket, whether or not it was ever answered. */
  get lastSent(): SentOp | undefined {
    return this.lastSentOp;
  }

  private url(): string {
    return `${this.config.wsBaseUrl}/api/tripPlans/wsOverall/${encodeURIComponent(
      this.tripKey,
    )}?clientSchemaVersion=2`;
  }

  async connect(): Promise<void> {
    if (this.handshakeComplete) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.doConnect();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = undefined;
    }
  }

  private doConnect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url(), {
          headers: {
            Cookie: this.config.cookieHeader,
            Origin: this.config.baseUrl,
            "User-Agent": this.config.userAgent,
          },
        });
      } catch (err) {
        reject(socketError(err));
        return;
      }
      this.retireSocket();
      this.ws = ws;
      this.handshakeComplete = false;
      this.subscribed = false;
      let settled = false;
      let connected = false;

      const fail = (err: Error) => {
        clearTimeout(handshakeTimeout);
        if (settled) return;
        settled = true;
        reject(err);
        ws.terminate();
      };
      const succeed = () => {
        settled = true;
        connected = true;
        this.startHeartbeat(ws);
        resolve();
      };

      const handshakeTimeout = setTimeout(() => {
        fail(new WanderlogError("ShareDB handshake timeout", "ws_timeout"));
      }, 10_000);

      // Always a Buffer: binaryType is left at its "nodebuffer" default
      ws.on("message", (raw: Buffer) => {
        const text = raw.toString();
        let msg: unknown;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        // `null` would throw below; any other value that is no frame is ignored there
        if (!msg) return;
        if ((msg as { a?: string }).a === "init" && !this.handshakeComplete) {
          // Wanderlog silently drops an `hs` that arrives before the server's
          // `init`, so the handshake is only sent in response to it (as the
          // official ShareDB client does). Sent on this socket directly, not via
          // this.send(), because a throw inside a ws listener is uncaught and
          // kills the process.
          try {
            ws.send(JSON.stringify({ a: "hs", id: null, protocol: 1, protocolMinor: 2 }));
          } catch (err) {
            fail(socketError(err));
            return;
          }
        }
        this.handleFrame(msg as Frame & { error?: unknown }, handshakeTimeout, succeed, fail);
      });

      ws.on("close", (code: number) => {
        clearInterval(this.heartbeat);
        fail(
          new WanderlogError("WebSocket closed before ShareDB handshake completed", "ws_closed"),
        );
        const wasSubscribed = this.subscribed;
        this.handshakeComplete = false;
        this.subscribed = false;
        // A closed socket says nothing about whether fetches are answered
        this.pendingFetch?.finish();
        this.failAllPending(new WanderlogError("WebSocket closed", "ws_closed"));
        this.emit("closed", code);
        // A socket that never finished its handshake has already rejected its
        // connect() caller (or the reconnect loop, which reschedules itself).
        // Reconnecting here too would hammer a server that just refused us.
        if (connected && !this.closedByUser && code !== 1000) {
          this.scheduleReconnect(wasSubscribed);
        }
      });

      ws.on("unexpected-response", (_req, res) => {
        if (res.statusCode === 401 || res.statusCode === 403) {
          fail(new WanderlogAuthError());
        } else {
          fail(
            new WanderlogError(
              `WebSocket upgrade failed: ${String(res.statusCode)}`,
              "ws_upgrade_failed",
            ),
          );
        }
      });

      ws.on("error", (err: Error) => {
        fail(socketError(err));
      });
    });
  }

  /**
   * A connection can die without a word, and our copy of the trip would then pass for current for
   * ever. Such a socket is terminated, so that it closes as any dropped one does.
   */
  private startHeartbeat(ws: WebSocket): void {
    let silentPings = 0;
    const heard = () => {
      silentPings = 0;
    };
    ws.on("message", heard);
    ws.on("pong", () => {
      pongSeen = true;
      heard();
    });
    this.heartbeat = setInterval(() => {
      // Each of these has a shorter time limit of its own, and a write must not be cut under it
      if (this.subscribePending || this.pendingFetch || this.pendingOps.size > 0) return;
      if (silentPings >= (pongSeen ? 1 : UNPROVEN_SILENT_PINGS)) {
        ws.terminate();
        return;
      }
      silentPings++;
      ws.ping();
    }, PING_MS);
    this.heartbeat.unref();
  }

  private retireSocket(): void {
    // Removing every listener is what keeps a replaced socket's late events
    // away from shared client state.
    const old = this.ws;
    if (!old) return;
    this.ws = undefined;
    this.pendingFetch?.finish();
    old.removeAllListeners();
    // ws emits "error" when terminating a socket that is still connecting;
    // without a listener that becomes an uncaught exception.
    old.on("error", () => undefined);
    old.terminate();
    this.failAllPending(new WanderlogError("WebSocket replaced", "ws_closed"));
  }

  private handleFrame(
    frame: Frame & { error?: unknown; seq?: number; code?: number },
    handshakeTimeout: NodeJS.Timeout,
    connectResolve: () => void,
    connectReject: (err: Error) => void,
  ): void {
    // Server rejections arrive as bare {code, message} frames with no `a` and
    // no `seq` (observed: {code: 4001, message: "Too many requests"}). Without
    // this branch they fall through silently and the submit dies as an opaque
    // 10s timeout. No seq means we can't attribute it — fail everything.
    const bare = frame as { a?: string; code?: unknown };
    // Ahead of the error handling below: a server that refuses a fetch must not fail writes
    if (frame.a === "f") {
      // One that carries a snapshot ignored our `v`, so its log cannot be had this way
      const usable = !frame.error && !("data" in frame);
      this.pendingFetch?.finish(usable ? "answered" : "unanswered");
      return;
    }

    if (bare.a === undefined && typeof bare.code === "number") {
      const limited = bare.code === 4001;
      const err = new WanderlogError(
        `Wanderlog rejected the request (${String(bare.code)})${limited ? ": too many requests" : ""}`,
        limited ? "rate_limited" : "ws_rejected",
      );
      // Throttling says nothing about whether fetches are answered
      if (limited) this.pendingFetch?.finish("throttled");
      if (this.handshakeComplete) this.failAllPending(err);
      else connectReject(err);
      return;
    }

    if (frame.error) {
      // The server's text is not repeated: it is unchecked and can name internal paths
      const suffix = codeSuffix(frame.error);
      const unattributable = () =>
        new WanderlogError(`Wanderlog reported a WebSocket error${suffix}`, "ws_error");

      if (!this.handshakeComplete) {
        connectReject(unattributable());
        return;
      }

      // If the error frame carries a seq, it belongs to a specific submit.
      // Fail only that one pending op, so concurrent/queued submits are not
      // collateral damage.
      const attributed = typeof frame.seq === "number" ? this.pendingOps.get(frame.seq) : undefined;
      if (typeof frame.seq === "number" && attributed) {
        const pending = attributed;
        this.pendingOps.delete(frame.seq);
        clearTimeout(pending.timer);
        // ShareDB refuses this one before applying anything, so it gets its own code
        const ahead = (frame.error as { code?: unknown }).code === VERSION_AHEAD;
        const code = ahead ? "version_ahead" : "ws_op_rejected";
        pending.reject(new WanderlogError(`Wanderlog rejected the edit${suffix}`, code));
        return;
      }

      // No seq, or unknown seq — fall back to failing everything, since we
      // can't safely attribute the error.
      this.failAllPending(unattributable());
      return;
    }

    if (frame.a === "init") {
      this.sessionId = (frame as InitFrame).id;
      return;
    }

    if (frame.a === "hs" && !this.handshakeComplete) {
      this.handshakeComplete = true;
      clearTimeout(handshakeTimeout);
      this.reconnectAttempts = 0;
      const hs = frame as HandshakeAckFrame;
      if (!this.sessionId && hs.id) this.sessionId = hs.id;
      connectResolve();
      return;
    }

    if (frame.a === "s") {
      const pending = this.subscribePending;
      if (pending) {
        // Taken here, not where subscribe() resumes: ws hands over every frame of a packet at
        // once, so an edit right behind the snapshot is read before any awaiting code runs
        const { data } = frame as SubscribeAckFrame;
        if (data) {
          this.snapshot = data.data;
          this._version = data.v;
          this._latest = Math.max(this._latest, data.v);
          this.diverged = false;
        }
        this.subscribePending = undefined;
        clearTimeout(pending.timer);
        pending.resolve(frame);
      }
      return;
    }

    if (frame.a === "op") {
      this.handleOpFrame(frame);
    }
  }

  private handleOpFrame(frame: OpFrame): void {
    const { v, src, seq } = frame;
    this._latest = Math.max(this._latest, v + 1);
    if (this.pendingFetch && v >= this.pendingFetch.from) {
      this.pendingFetch.log.set(v, { v, src, seq, op: frame.op });
    }
    // A frame without a seq becomes NaN, under which no pending op is filed
    const sent = this.pendingOps.get(Number(seq));
    const ours = src === this.sessionId || (sent?.src !== undefined && src === sent.src);
    const pending = ours ? sent : undefined;

    if (pending) {
      this.pendingOps.delete(Number(seq));
      clearTimeout(pending.timer);
      // Applied at another version than we wrote it for: the server moved it past other
      // edits, so what we sent is no longer what the document holds. An op sent twice can also
      // be acked for the version it took the first time, behind edits we have since applied.
      if (frame.v !== pending.sentVersion || frame.v < this._version) this.diverged = true;
      this._version = Math.max(this._version, frame.v + 1);
      pending.resolve();
      return;
    }

    this.receiveRemoteOp(frame);
  }

  // As ShareDB's own client does (lib/client/doc.js, _handleOp): an op below our version is a
  // redelivery, one above it means we missed some and must not guess what they were.
  private receiveRemoteOp({ v, op }: OpFrame): void {
    if (v < this._version) return;
    if (v > this._version) {
      this.diverged = true;
      return;
    }
    // A frame with no op creates or deletes the document, or is a late ack: either way our
    // copy no longer follows
    if (!op) {
      this.diverged = true;
      return;
    }
    // An op nobody hears (it can share a packet with the subscribe ack) leaves the version
    // where the snapshot is, so the server still transforms what we send next.
    if (op.length > 0 && !this.emit("remoteOp", op, v + 1)) {
      this.diverged = true;
      return;
    }
    this._version = v + 1;
  }

  private failAllPending(err: Error): void {
    // Given up on without its own answer, which may still come on this socket
    const abandoned = this.pendingFetch !== undefined;
    this.pendingFetch?.finish("unanswered");
    const subscribe = this.subscribePending;
    if (subscribe) {
      this.subscribePending = undefined;
      clearTimeout(subscribe.timer);
      subscribe.reject(err);
    }
    for (const [seq, pending] of this.pendingOps) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingOps.delete(seq);
    }
    // So that it cannot pass for the answer to a later fetch
    if (abandoned) this.close();
  }

  private scheduleReconnect(resubscribe: boolean): void {
    if (this.reconnectTimer) return;

    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30_000);
    this.reconnectAttempts += 1;

    if (this.reconnectAttempts > 5) {
      console.warn(
        `[wanderdog] Reconnection has failed ${String(this.reconnectAttempts)} times consecutively. Delaying next attempt by ${String(delay / 1000)}s.`,
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closedByUser) return;
      // Go through connect() so a tool call that is already reconnecting and
      // this timer share one socket instead of racing two of them.
      this.connect()
        .then(async () => {
          this.reconnectAttempts = 0;
          if (resubscribe) await this.subscribe();
          this.emit("reconnected");
        })
        .catch((err: unknown) => {
          if (this.handshakeComplete && !(err instanceof WanderlogAuthError)) {
            // Connected, but resubscribe failed. The next tripCache read
            // resubscribes on demand; don't tear down a healthy socket.
            return;
          }
          if (err instanceof WanderlogAuthError) {
            console.error(
              `[wanderdog] Permanent reconnection failure: Auth expired. Stopping reconnection.`,
            );
            this.failAllPending(err);
            return;
          }
          this.scheduleReconnect(resubscribe);
        });
    }, delay);
  }

  private send(obj: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new WanderlogError("WebSocket is not open — cannot send frame", "ws_not_open");
    }
    try {
      this.ws.send(JSON.stringify(obj));
    } catch (err) {
      throw new WanderlogError(`WebSocket send failed${codeSuffix(err)}`, "ws_send_failed");
    }
  }

  async subscribe(): Promise<TripPlan> {
    // Concurrent callers (tripCache and the reconnect timer) must share one
    // request: subscribePending holds a single resolver, so a second "s" frame
    // would orphan the first caller until its timeout.
    if (this.subscribePromise) return this.subscribePromise;
    this.subscribePromise = this.doSubscribe();
    try {
      return await this.subscribePromise;
    } finally {
      this.subscribePromise = undefined;
    }
  }

  private async doSubscribe(): Promise<TripPlan> {
    await this.connect();

    if (this.subscribed && this.snapshot) return this.snapshot;

    const ack = await new Promise<SubscribeAckFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.subscribePending = undefined;
        reject(new WanderlogError("Subscribe timeout", "subscribe_timeout"));
      }, 10_000);
      this.subscribePending = { resolve, reject, timer };
      try {
        this.send({ a: "s", c: "TripPlans", d: this.tripKey });
      } catch (err) {
        this.subscribePending = undefined;
        clearTimeout(timer);
        throw err; // a throw in the executor rejects the promise
      }
    });

    if (!ack.data) {
      throw new WanderlogError("Subscribe ack missing snapshot", "subscribe_failed");
    }

    this.subscribed = true;
    return ack.data.data;
  }

  /**
   * Submit a JSON0 op array to the server. Resolves when the server acks.
   * `atVersion` is the version the ops were written for; the server moves them past anything
   * newer. `resendOf` sends an op again under its first identity, as ShareDB's own client does,
   * so that a server which already has it acks it instead of applying it twice.
   * Throws if not subscribed, if the WebSocket is closed, or on ack timeout.
   *
   * On successful ack, the local version is bumped to `frame.v + 1`.
   */
  async submit(ops: Json0Op[], atVersion = this._version, resendOf?: SentOp): Promise<void> {
    if (!this.subscribed) {
      throw new WanderlogError("Cannot submit op before subscribing to the trip", "not_subscribed");
    }
    if (ops.length === 0) {
      throw new WanderlogError("Cannot submit an empty op array", "empty_op");
    }

    const seq = resendOf?.seq ?? (this.seqCounter += 1);
    this.lastSentOp = { v: atVersion, seq, src: resendOf?.src ?? this.sessionId };
    const frame = {
      a: "op",
      c: "TripPlans",
      d: this.tripKey,
      v: atVersion,
      seq,
      ...(resendOf?.src === undefined ? {} : { src: resendOf.src }),
      x: {},
      op: ops,
    };

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOps.delete(seq);
        reject(new WanderlogError("Submit op timeout", "submit_timeout"));
      }, 10_000);
      const src = resendOf?.src;
      this.pendingOps.set(seq, { sentVersion: atVersion, src, resolve, reject, timer });
      try {
        this.send(frame);
      } catch (err) {
        // Send failed (e.g. WS closed between the isSubscribed check and now).
        // Clean up the pending entry and propagate immediately rather than
        // waiting 10s for the timeout to fire.
        this.pendingOps.delete(seq);
        clearTimeout(timer);
        throw err;
      }
    });
  }

  /**
   * The server's log from version `from` up to now. Undefined when it cannot be had, which
   * says nothing about what the log holds.
   */
  async fetchLog(from: number): Promise<LogEntry[] | "throttled" | undefined> {
    if (performance.now() < askAgainAt || !this.subscribed) return undefined;
    return new Promise((resolve) => {
      const log = new Map<number, LogEntry>();
      const finish = (outcome?: FetchOutcome) => {
        clearTimeout(timer);
        this.pendingFetch = undefined;
        if (outcome === "unanswered") askAgainAt = performance.now() + FETCH_PAUSE_MS;
        if (outcome === "throttled") resolve("throttled");
        // A broadcast can arrive ahead of the answer, so the versions are not in order
        else
          resolve(outcome === "answered" ? [...log.values()].sort((a, b) => a.v - b.v) : undefined);
      };
      const timer = setTimeout(() => {
        finish("unanswered");
        // Its answer may still come, and must not pass for a later fetch's
        this.close();
      }, FETCH_TIMEOUT_MS);
      this.pendingFetch = { from, log, finish };
      try {
        this.send({ a: "f", c: "TripPlans", d: this.tripKey, v: from });
      } catch {
        finish();
      }
    });
  }

  close(): void {
    this.closedByUser = true;
    this.subscribed = false;
    clearInterval(this.heartbeat);
    this.pendingFetch?.finish();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.failAllPending(new WanderlogError("Client closed", "ws_closed"));
    this.ws?.close();
  }
}

/**
 * Pool of ShareDBClient instances keyed by trip key. A single MCP server
 * session may subscribe to multiple trips concurrently; each gets its own
 * WebSocket (required, since the URL embeds the trip key).
 */
export class ShareDBPool {
  private readonly clients = new Map<string, ShareDBClient>();

  constructor(private readonly config: Config) {}

  get(tripKey: string): ShareDBClient {
    let client = this.clients.get(tripKey);
    if (!client) {
      client = new ShareDBClient(this.config, tripKey);
      this.clients.set(tripKey, client);
    }
    return client;
  }

  has(tripKey: string): boolean {
    return this.clients.has(tripKey);
  }

  evict(tripKey: string, expectedClient?: ShareDBClient): boolean {
    const client = this.clients.get(tripKey);
    if (!client || (expectedClient && client !== expectedClient)) return false;

    this.clients.delete(tripKey);
    client.close();
    return true;
  }

  closeAll(): void {
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }
}
