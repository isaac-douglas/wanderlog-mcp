// Stateful stand-in for wanderlog.com on 127.0.0.1.
// Observed live (probe (g)): a hotel search's prices come in the account's saved currency.
// Observed live: init -> hs -> s {v,data}; acks are {a:"op",v,seq,src} with no op; a stale op is
// transformed and the ops it missed are resent to the submitter even if already broadcast; a
// simultaneous commit returns the loser's op with an error and no src, sometimes having applied it;
// acked writes have been lost or stored twice; bad lm gives ERR_OT_OP_NOT_APPLIED; autocomplete
// mixes in entries with no place_id; a version from the future is refused with
// ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT; at one index the later insert lands first; a
// transformed rich-text payload reaches other clients as {ops:[...]}, not a bare array; a new trip
// has two default lists, the second headed ""; the server updates placeCount; a refused session or
// unknown trip gets HTTP 200 {success:false, error}, except GET /api/user, which answers a bad
// cookie with 200 {success:true, user:null}; a bad cookie is accepted at the WebSocket upgrade.
// STRICTER than live, on purpose, to catch client bugs: a wrong od/ld, `oi` over an existing key
// without `od`, and a delta past the end of a text are rejected (live accepts a wrong od silently);
// a frame sent before `init` is ignored and reported (live answered an early `hs` in one run and
// not in another, so it is undefined); a subscribe with a bad cookie is refused (live returned the
// whole trip in one run); a DELETE of a trip the user does not own is reported as a problem.
// Observed live: such a DELETE only removes the user from the trip. From the site's code, not
// observed: that a deleted trip stays recoverable for a while (not modelled).
// Unknown: the wording of any refusal (random here, so nothing can match on it), what a subscribe
// returns for an unknown trip (answered here with an error), how a delete answers a refused session or unknown trip (given the same 200
// here), whether a placeCount change is pushed to subscribers (here it is not), and the first
// default heading.
// Seen live (tests/integration/probe.test.ts, docs/findings.md): the fetch message (`a: "f"`), which
// with a `v` is answered by the ops since it, one frame each with `src`, `seq` and `v`, then a last
// `f` frame; and a repeated (src, seq) being stored once. From sharedb 9's source, never seen live:
// a fetch without a `v` being answered by the snapshot.
// Still assumed: rate limiting as a bare {code:4001}, and new trips having empty budget and journal.
// tests/integration/protocol.test.ts checks these against the real service, except rate limiting
// and simultaneous commits (rejected, lost or stored twice), which are not checked live.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type {
  Geo,
  GuidesForGeoResponse,
  LodgingSearchResponse,
  PlaceData,
  TripPlan,
  User,
} from "../../src/types.ts";
import { applyStrict, rebase, type Component } from "./json0-document.js";
import { must } from "./must.ts";
import { rawText } from "./raw-text.ts";

export const SESSION_SECRET = "s%3Afake-session-secret.signature";

interface StoredTrip {
  doc: TripPlan;
  version: number;
  history: Map<number, Commit>;
  /** The document at each version, as JSON. */
  docs: Map<number, string>;
  geos: Geo[];
  friend: boolean;
}

/** How the fake answers ShareDB's fetch: "answer" is what live does, the rest are faults. */
export type FetchMode = "answer" | "silent" | "error" | "bare" | "close" | "snapshot";

interface Commit {
  ops: Component[];
  src: string;
  seq: number;
}

export interface ReceivedOp {
  tripKey: string;
  sentVersion: number;
  seq: number;
  ops: Component[];
  accepted: boolean;
  error?: string;
}

export interface ReceivedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

/** Where an acked write goes missing: the stored trip, the op log, or both. */
type LostFrom = "both" | "snapshot" | "log";

/** What to do with the next op frame instead of (or before) processing it normally. */
type Edit = Component[] | ((trip: TripPlan) => Component[]);

type OpFault =
  | { kind: "before"; run: () => void | Promise<void> }
  | { kind: "reject"; message: string }
  | { kind: "ahead"; applied: boolean }
  | { kind: "rate_limit" }
  | { kind: "drop"; applied: boolean }
  | { kind: "conflict"; applied: boolean; winner?: Component[] }
  | { kind: "lose"; from: LostFrom }
  | { kind: "silent"; applied: boolean }
  | { kind: "store_twice"; inLog: boolean }
  | { kind: "then"; ops: Edit }
  | { kind: "overtake"; ops: Component[] };

interface Frame {
  a?: string;
  d?: string;
  v?: number;
  seq?: number;
  src?: string;
  op?: Component[];
}

export class FakeWanderlog {
  readonly user: User = { id: 4242, username: "traveller" };
  readonly trips = new Map<string, StoredTrip>();
  readonly ops: ReceivedOp[] = [];
  readonly requests: ReceivedRequest[] = [];
  readonly deletedTrips: string[] = [];
  /** Trips the user was removed from by a DELETE on someone else's trip. */
  readonly leftTrips: string[] = [];
  places: PlaceData[] = [];
  geos: Geo[] = [];
  guides = new Map<number, GuidesForGeoResponse>();
  guideContent = new Map<string, TripPlan>();
  goodGuideGeos: Geo[] = [];
  /** Successive answers to the hotel search; the last one repeats. */
  lodgingPages: LodgingSearchResponse[] = [{ isComplete: true, offers: [] }];
  /** The account's saved currency, which every hotel price comes back in. */
  currencyPreference = "EUR";
  subscribeCount = 0;
  fetchCount = 0;
  fetchMode: FetchMode = "answer";
  /** A key the log's entries are sent without, should Wanderlog's not carry it. */
  fetchOmits?: "src" | "seq";
  private staleFetches: number[] = [];
  private fetchHolds: Promise<void>[] = [];
  private fetchLimits = 0;
  private subscribeLimits = 0;
  private readonly silences = { hs: 0, s: 0 };
  /** How many handshakes and subscribes have been left without an answer. */
  unanswered = 0;
  /**
   * Refuse to commit a resent op twice, as ShareDB does by its `src` and `seq`. Not observed of
   * Wanderlog, so tests of what a client does without it turn this off.
   */
  deduplicates = true;
  /** Everything the server was not expecting or had to refuse; see the harness teardown. */
  readonly problems: string[] = [];

  private authValid = true;
  private readonly opFaults: OpFault[] = [];
  private readonly behindSubscribe: Component[][] = [];
  private readonly staleSnapshots: number[] = [];
  private readonly staleRestReads: number[] = [];
  /** How many stale snapshots have been served. */
  staleServed = 0;
  private requestFaults: { path: string; status: number }[] = [];
  private requestHolds: { path: string; arrived: () => void; released: Promise<void> }[] = [];
  private readonly sockets = new Map<WebSocket, { tripKey: string; subscribed: boolean }>();
  private readonly http: Server;
  private readonly wss = new WebSocketServer({ noServer: true, autoPong: false });
  /** Clear for a server that ignores pings, as none should (RFC 6455). */
  answersPings = true;
  pings = 0;
  private sessions = 0;
  private created = 0;

  private constructor() {
    this.http = createServer((req, res) => void this.handleHttp(req, res));
    this.http.on("upgrade", (req, socket, head) => {
      const match = /^\/api\/tripPlans\/wsOverall\/([^?]+)\?clientSchemaVersion=2$/.exec(
        must(req.url),
      );
      if (!match) {
        this.problems.push(`refused upgrade ${String(req.url)}`);
        socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
        return;
      }
      const authorized = this.isAuthorized(req);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.accept(ws, decodeURIComponent(must(match[1])), authorized);
      });
    });
  }

  static async start(): Promise<FakeWanderlog> {
    const fake = new FakeWanderlog();
    await new Promise<void>((resolve) => fake.http.listen(0, "127.0.0.1", resolve));
    return fake;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${String((this.http.address() as AddressInfo).port)}`;
  }

  get wsBaseUrl(): string {
    return this.baseUrl.replace("http", "ws");
  }

  get connectionCount(): number {
    return this.sockets.size;
  }

  async close(): Promise<void> {
    this.dropConnections();
    this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
  }

  // ---- state and controls -------------------------------------------------

  addTrip(trip: TripPlan, options: { geos?: Geo[]; friend?: boolean } = {}): void {
    this.trips.set(trip.key, {
      doc: structuredClone(trip),
      version: 1,
      history: new Map(),
      docs: new Map([[1, JSON.stringify(trip)]]),
      geos: options.geos ?? [],
      friend: options.friend ?? false,
    });
  }

  trip(tripKey: string): TripPlan {
    return structuredClone(this.stored(tripKey).doc);
  }

  /** The document as it was when `version` was the current one. */
  tripAt(tripKey: string, version: number): TripPlan {
    const doc = this.stored(tripKey).docs.get(version);
    if (doc === undefined) throw new Error(`fake has no version ${String(version)}`);
    return JSON.parse(doc) as TripPlan;
  }

  version(tripKey: string): number {
    return this.stored(tripKey).version;
  }

  /**
   * Applies an edit from another collaborator and broadcasts it to subscribers.
   * `deliveries` above 1 sends the same frame (same v and src) more than once.
   */
  editAsOtherClient(tripKey: string, ops: Component[], deliveries = 1): void {
    const commit = { ops, src: "other-client", seq: 1 };
    const v = this.commit(tripKey, commit);
    for (let i = 0; i < deliveries; i++) {
      this.broadcast(tripKey, { v, src: commit.src, seq: commit.seq, op: ops });
    }
  }

  /** Resolves once every client has read all the frames sent to it so far, or is gone. */
  async flush(): Promise<void> {
    await Promise.all(
      [...this.sockets.keys()]
        .filter((ws) => ws.readyState === WebSocket.OPEN)
        .map(
          (ws) =>
            new Promise((resolve) => {
              // A socket the client is closing never answers
              ws.once("pong", resolve).once("close", resolve).ping();
            }),
        ),
    );
  }

  dropConnections(): void {
    for (const ws of this.sockets.keys()) ws.terminate();
    this.sockets.clear();
  }

  /** Runs before the next op is processed; return a promise to delay its ack. */
  beforeNextOp(run: () => void | Promise<void>): void {
    this.opFaults.push({ kind: "before", run });
  }

  rejectNextOp(message = "Op rejected by server"): void {
    this.opFaults.push({ kind: "reject", message });
  }

  /**
   * Refuses ops as coming from the future, as a server reading a copy of the document that is
   * behind its own acks would (seen live once, on a version it had given us). `applied` is the
   * worse case, not seen, where the op landed all the same.
   */
  refuseNextOpsAsAhead(count = 1, { applied = false } = {}): void {
    for (let i = 0; i < count; i++) this.opFaults.push({ kind: "ahead", applied });
  }

  /**
   * The next snapshots show the trip `behind` commits ago, as a lagging copy would (inferred
   * from one live run, see docs/findings.md).
   */
  staleNextSnapshots(count = 1, behind = 1): void {
    for (let i = 0; i < count; i++) this.staleSnapshots.push(behind);
  }

  rateLimitNextOps(count = 1): void {
    for (let i = 0; i < count; i++) this.opFaults.push({ kind: "rate_limit" });
  }

  /** Cuts the connection instead of acking; `applied` says whether the op landed first. */
  dropOnNextOp(options: { applied: boolean }): void {
    this.opFaults.push({ kind: "drop", ...options });
  }

  /**
   * Answers "Conflict from simultaneous commit"; `applied` says whether it landed anyway.
   * `winner` is the other client's edit that commits first and reaches the loser.
   */
  conflictNextOp(options: { applied: boolean; winner?: Component[] }): void {
    this.opFaults.push({ kind: "conflict", ...options });
  }

  /** Never answers the next op; `applied` says whether it landed anyway. */
  ignoreNextOp(options: { applied: boolean }): void {
    this.opFaults.push({ kind: "silent", ...options });
  }

  /**
   * Acks the next op and advances the version without storing its changes. `from` "snapshot"
   * keeps it in the log, "log" keeps it in the stored trip, "both" keeps it nowhere.
   */
  loseNextOp(from: LostFrom = "both"): void {
    this.opFaults.push({ kind: "lose", from });
  }

  /** Acks the next op once but stores it twice; `inLog` also gives it two log entries. */
  storeNextOpTwice({ inLog = false } = {}): void {
    this.opFaults.push({ kind: "store_twice", inLog });
  }

  /**
   * Another collaborator's edit that commits just after the next op, its frame sent straight
   * behind our ack so that both reach the client at once. As a function, `ops` is given the trip
   * with our op in it, for an edit of what that op has only just made.
   */
  editAfterNextAck(ops: Edit): void {
    this.opFaults.push({ kind: "then", ops });
  }

  /**
   * Another collaborator's edit that commits after the next op but reaches the writer before
   * our ack does.
   */
  editBeforeNextAck(ops: Component[]): void {
    this.opFaults.push({ kind: "overtake", ops });
  }

  /** Another collaborator's edit sent in the same packet as the next snapshot, right behind it. */
  editBehindNextSubscribe(ops: Component[]): void {
    this.behindSubscribe.push(ops);
  }

  /** The next fetches are answered from a log `behind` commits short, as a lagging one would be. */
  staleNextFetches(count = 1, behind = 1): void {
    for (let i = 0; i < count; i++) this.staleFetches.push(behind);
  }

  /** Holds the answer to the next fetch until the returned function is called. */
  holdNextFetch(): () => void {
    let release!: () => void;
    this.fetchHolds.push(new Promise<void>((resolve) => (release = resolve)));
    return release;
  }

  /** The next fetches are throttled, as any frame can be. */
  rateLimitNextFetches(count = 1): void {
    this.fetchLimits += count;
  }

  rateLimitNextSubscribes(count = 1): void {
    this.subscribeLimits += count;
  }

  staleNextRestReads(count = 1, behind = 1): void {
    for (let i = 0; i < count; i++) this.staleRestReads.push(behind);
  }

  /** For tests where a correct client may never send the op a fault is waiting for. */
  clearFaults(): void {
    this.opFaults.length = 0;
    this.behindSubscribe.length = 0;
    this.staleSnapshots.length = 0;
    this.staleRestReads.length = 0;
  }

  /** A status of 200 is a refusal although signed in: {success: false, error}. */
  failNextRequest(path: string, status: number): void {
    this.requestFaults.push({ path, status });
  }

  /** Holds the next request under `path` unanswered until `release` is called. */
  holdNextRequest(path: string): { received: Promise<void>; release: () => void } {
    let arrived!: () => void;
    let release!: () => void;
    const received = new Promise<void>((resolve) => (arrived = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    this.requestHolds.push({ path, arrived, released });
    return { received, release };
  }

  expireAuth(): void {
    this.authValid = false;
  }

  /** Faults a test injected that the server never got the chance to deliver. */
  get pendingFaults(): string[] {
    return [
      ...this.opFaults.map((f) => `op ${f.kind}`),
      ...this.behindSubscribe.map(() => "edit behind a subscribe"),
      ...this.staleSnapshots.map(() => "stale snapshot"),
      ...this.staleRestReads.map(() => "stale REST read"),
      ...this.requestFaults.map((f) => `${String(f.status)} ${f.path}`),
    ];
  }

  requestsTo(path: string): ReceivedRequest[] {
    return this.requests.filter((request) => request.path.startsWith(path));
  }

  private stored(tripKey: string): StoredTrip {
    const trip = this.trips.get(tripKey);
    if (!trip) throw new Error(`fake has no trip ${tripKey}`);
    return trip;
  }

  /** The trip as a copy `behind` commits behind would hold it. */
  private lagging(trip: StoredTrip, behind: number): { v: number; data: TripPlan } {
    let v = Math.max(1, trip.version - behind);
    // A doubled log entry has a version but no document of its own
    while (!trip.docs.has(v)) v--;
    return { v, data: JSON.parse(must(trip.docs.get(v))) as TripPlan };
  }

  private commit(tripKey: string, commit: Commit, logged = commit): number {
    const trip = this.stored(tripKey);
    const before = countPlaces(trip.doc);
    trip.doc = applyStrict(trip.doc, commit.ops);
    trip.doc.placeCount += countPlaces(trip.doc) - before;
    trip.history.set(trip.version, logged);
    trip.docs.set(trip.version + 1, JSON.stringify(trip.doc));
    return trip.version++;
  }

  // ---- ShareDB ------------------------------------------------------------

  /** Leaves the next `count` handshakes ("hs") or subscribes ("s") without any answer. */
  leaveUnanswered(frame: "hs" | "s", count: number): void {
    this.silences[frame] += count;
  }

  private accept(ws: WebSocket, tripKey: string, authorized: boolean): void {
    const session = `session-${String(++this.sessions)}`;
    const state = { tripKey, subscribed: false };
    this.sockets.set(ws, state);
    const hello = {
      id: session,
      protocol: 1,
      protocolMinor: 1,
      type: "http://sharejs.org/types/JSONv0",
    };
    const send = (frame: object) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
    };
    let queue = Promise.resolve();
    let greeted = false;

    ws.on("error", () => undefined);
    ws.on("close", () => this.sockets.delete(ws));
    ws.on("ping", (data) => {
      this.pings++;
      if (this.answersPings) ws.pong(data);
    });
    ws.on("message", (raw) => {
      const frame = parseFrame(rawText(raw));
      if (frame === null) {
        this.problems.push(`malformed frame ${rawText(raw)}`);
        ws.close();
        return;
      }
      if (!greeted) return void this.problems.push(`frame before init ${rawText(raw)}`);
      queue = queue.then(async () => {
        if ((frame.a === "hs" || frame.a === "s") && this.silences[frame.a] > 0) {
          this.silences[frame.a]--;
          this.unanswered++;
        } else if (frame.a === "hs") {
          send({ a: "hs", ...hello });
        } else if (frame.a === "s") {
          const trip = frame.d === undefined ? undefined : this.trips.get(frame.d);
          if (!authorized || !this.authValid) {
            if (this.authValid) this.problems.push(`bad cookie subscribe ${String(frame.d)}`);
            {
              send({ ...frame, error: { message: unknownWording() } });
              return;
            }
          }
          if (!trip) {
            this.problems.push(`subscribe to unknown trip ${String(frame.d)}`);
            {
              send({ ...frame, error: { message: unknownWording() } });
              return;
            }
          }
          if (this.subscribeLimits > 0) {
            this.subscribeLimits--;
            send({ code: 4001, message: "Too many requests" });
            return;
          }
          state.subscribed = true;
          this.subscribeCount++;
          const behind = this.behindSubscribe.shift();
          const tripKey = trip.doc.key;
          inOnePacket(ws, () => {
            const stale = this.staleSnapshots.shift();
            if (stale !== undefined) this.staleServed++;
            const data =
              stale === undefined ? { v: trip.version, data: trip.doc } : this.lagging(trip, stale);
            send({ a: "s", c: "TripPlans", d: tripKey, data });
            if (behind) this.editAsOtherClient(tripKey, behind);
          });
        } else if (frame.a === "f") this.handleFetch(ws, frame, send);
        else if (frame.a === "op") await this.handleOp(ws, session, frame, send);
        else this.problems.push(`unknown frame ${rawText(raw)}`);
      });
    });
    // `init` waits for a round trip, so that a client which sends on open is always caught
    ws.once("pong", () => {
      greeted = true;
      send({ a: "init", ...hello });
    });
    ws.ping();
  }

  private handleFetch(ws: WebSocket, frame: Frame, send: (frame: object) => void): void {
    this.fetchCount++;
    const reply = { a: "f", c: "TripPlans", d: frame.d };
    const trip = this.stored(must(frame.d));
    if (this.fetchLimits > 0) {
      this.fetchLimits--;
      send({ code: 4001, message: "Too many requests" });
      return;
    }
    switch (this.fetchMode) {
      case "silent":
        return;
      case "close":
        ws.terminate();
        return;
      case "bare":
        send({ code: 4002, message: unknownWording() });
        return;
      case "error":
        send({ ...frame, error: { code: "ERR_MESSAGE_BADLY_FORMED", message: unknownWording() } });
        return;
      case "snapshot":
        send({ ...reply, data: { v: trip.version, data: trip.doc } });
        return;
      case "answer": {
        if (frame.v === undefined) {
          send({ ...reply, data: { v: trip.version, data: trip.doc } });
          return;
        }
        const { v: from } = frame;
        const answer = () => {
          const end = trip.version - (this.staleFetches.shift() ?? 0);
          for (let v = from; v < end; v++) {
            const { src, seq, ops: op } = must(trip.history.get(v));
            const entry = { a: "op", c: "TripPlans", d: frame.d, v, src, seq, op };
            send(this.fetchOmits ? { ...entry, [this.fetchOmits]: undefined } : entry);
          }
          send(reply);
        };
        // Not awaited: a late answer does not hold up what the client sends next
        const hold = this.fetchHolds.shift();
        if (hold) void hold.then(answer);
        else answer();
      }
    }
  }

  private async handleOp(
    ws: WebSocket,
    session: string,
    frame: Frame,
    send: (frame: object) => void,
  ): Promise<void> {
    const { d: tripKey, v: sentVersion, seq, op: sentOps } = frame;
    if (
      tripKey === undefined ||
      sentVersion === undefined ||
      seq === undefined ||
      sentOps === undefined
    ) {
      const fields = ["d", "v", "seq", "op"] as const;
      const missing = fields.filter((field) => frame[field] === undefined);
      const message = `op frame without ${missing.join(", ")}`;
      this.problems.push(`rejected op: ${message}`);
      send({ ...frame, c: "TripPlans", error: { code: "ERR_OT_OP_NOT_APPLIED", message } });
      return;
    }
    const record: ReceivedOp = { tripKey, sentVersion, seq, ops: sentOps, accepted: false };
    this.ops.push(record);
    const fault = this.opFaults.shift();
    const header = { a: "op", c: "TripPlans", d: tripKey };
    const refuse = (code: string, message: string) => {
      record.error = message;
      send({ ...header, v: frame.v, seq: frame.seq, op: frame.op, error: { code, message } });
    };

    if (fault?.kind === "rate_limit") {
      send({ code: 4001, message: "Too many requests" });
      return;
    }
    if (fault?.kind === "before") await fault.run();
    if (fault?.kind === "drop" && !fault.applied) {
      ws.terminate();
      return;
    }
    if (fault?.kind === "silent" && !fault.applied) return;
    if (fault?.kind === "ahead" && !fault.applied) {
      refuse("ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT", unknownWording());
      return;
    }
    if (fault?.kind === "reject") {
      refuse("ERR_OT_OP_NOT_APPLIED", fault.message);
      return;
    }
    if (fault?.kind === "conflict" && fault.winner) this.editAsOtherClient(tripKey, fault.winner);

    try {
      const trip = this.stored(tripKey);
      let ops = sentOps;
      const src = frame.src ?? session;
      // As ShareDB does: an op already committed since the version it is sent for is acked for
      // where it landed, with nothing resent (lib/submit-request.js and lib/agent.js of 9.0.0)
      if (this.deduplicates) {
        for (let v = sentVersion; v < trip.version; v++) {
          const commit = trip.history.get(v);
          if (commit?.src === src && commit.seq === seq) {
            send({ a: "op", v, seq, src });
            return;
          }
        }
      }
      if (sentVersion > trip.version) {
        const message = "Invalid op submitted. Op version newer than current snapshot";
        this.problems.push(`rejected op: ${message}`);
        refuse("ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT", message);
        return;
      }
      const missed: [number, Commit][] = [];
      for (let v = sentVersion; v < trip.version; v++) {
        const commit = trip.history.get(v);
        if (!commit) throw new Error("Op version too old");
        missed.push([v, commit]);
        ops = rebase(ops, commit.ops);
      }
      const conflict = fault?.kind === "conflict";
      if (conflict && !fault.applied) {
        refuse("ERR_UNKNOWN_ERROR", "Conflict from simultaneous commit");
        return;
      }
      const lost = fault?.kind === "lose" ? fault.from : undefined;
      const commit = { ops: lost === "both" || lost === "snapshot" ? [] : ops, src, seq };
      // Lost from the log, the version still exists there, as somebody else's empty op
      const nobody = { ops: [], src: "other-client", seq: 0 };
      const logged = lost === "both" || lost === "log" ? nobody : { ops, src, seq };
      const version = this.commit(tripKey, commit, logged);
      if (fault?.kind === "store_twice") {
        trip.doc = applyStrict(trip.doc, ops);
        if (fault.inLog) trip.history.set(trip.version++, logged);
      }
      record.accepted = true;
      if (fault?.kind === "drop") {
        ws.terminate();
        return;
      }
      if (fault?.kind === "silent") return;
      this.broadcast(tripKey, { v: version, seq: frame.seq, src, op: commit.ops }, ws);
      if (fault?.kind === "ahead") {
        refuse("ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT", unknownWording());
        return;
      }
      if (conflict) {
        refuse("ERR_UNKNOWN_ERROR", "Conflict from simultaneous commit");
        return;
      }
      for (const [v, { src, seq, ops: op }] of missed) send({ ...header, v, src, seq, op });
      inOnePacket(ws, () => {
        if (fault?.kind === "overtake") this.editAsOtherClient(tripKey, fault.ops);
        send({ a: "op", v: version, seq: frame.seq, src });
        if (fault?.kind === "then") {
          const theirs =
            typeof fault.ops === "function" ? fault.ops(this.trip(tripKey)) : fault.ops;
          if (theirs.length > 0) this.editAsOtherClient(tripKey, theirs);
        }
      });
    } catch (err) {
      this.problems.push(`rejected op: ${(err as Error).message}`);
      refuse("ERR_OT_OP_NOT_APPLIED", (err as Error).message);
    }
  }

  private broadcast(tripKey: string, op: object, except?: WebSocket): void {
    const frame = JSON.stringify({ a: "op", c: "TripPlans", d: tripKey, ...op });
    for (const [ws, state] of this.sockets) {
      if (
        ws !== except &&
        ws.readyState === WebSocket.OPEN &&
        state.subscribed &&
        state.tripKey === tripKey
      )
        ws.send(frame);
    }
  }

  // ---- REST ---------------------------------------------------------------

  private isAuthorized(req: IncomingMessage): boolean {
    return this.authValid && req.headers.cookie === `connect.sid=${SESSION_SECRET}`;
  }

  private viewedBy(path: string): object | undefined {
    const key = /^\/api\/tripPlans\/([^/]+)$/.exec(path)?.[1];
    const trip = [...this.trips.values()].find((t) => t.doc.viewKey === key);
    if (key === undefined || !trip) return undefined;
    const shown: Partial<TripPlan> = structuredClone(trip.doc);
    delete shown.key;
    delete shown.editKey;
    delete shown.suggestKey;
    return shown;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const url = new URL(must(req.url), this.baseUrl);
    const request: ReceivedRequest = {
      method: must(req.method),
      path: url.pathname,
      query: url.searchParams,
      body: raw ? JSON.parse(raw) : undefined,
    };
    this.requests.push(request);
    const respond = (status: number, body: object) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    const refused = (error: string) => {
      respond(200, { success: false, error });
    };
    // Assumed, not confirmed: a stranger can read a trip by its view key, without its other keys
    const viewed =
      req.headers.cookie === undefined && request.method === "GET"
        ? this.viewedBy(request.path)
        : undefined;
    if (viewed) {
      respond(200, { success: true, tripPlan: viewed });
      return;
    }
    if (!this.isAuthorized(req)) {
      // expireAuth() is a login that lapses mid-test; any other bad cookie is a test's mistake
      if (this.authValid) this.problems.push(`bad cookie ${request.method} ${request.path}`);
      if (request.method === "GET" && request.path === "/api/user") {
        respond(200, { success: true, user: null });
        return;
      }
      refused(unknownWording());
      return;
    }
    const hold = this.requestHolds.findIndex((h) => url.pathname.startsWith(h.path));
    if (hold >= 0) {
      const { arrived, released } = must(this.requestHolds.splice(hold, 1)[0]);
      arrived();
      await released;
    }
    const fault = this.requestFaults.findIndex((f) => url.pathname.startsWith(f.path));
    if (fault >= 0) {
      const { status } = must(this.requestFaults.splice(fault, 1)[0]);
      // At 200 this is how live refuses, so it carries an error text like any refusal
      respond(status, { success: false, error: unknownWording() });
      return;
    }
    const body = this.route(request);
    const unknownTrip =
      /^\/api\/tripPlans\/[^/]+$/.test(url.pathname) &&
      (request.method === "GET" || request.method === "DELETE");
    if (body) respond(200, { success: true, ...body });
    else if (unknownTrip) {
      this.problems.push(`unknown trip ${request.method} ${request.path}`);
      refused(unknownWording());
    } else {
      this.problems.push(`404 ${request.method} ${request.path}`);
      respond(404, { success: false });
    }
  }

  /** Returns the payload for a request, or undefined for a 404. */
  private route({ method, path, query, body }: ReceivedRequest): object | undefined {
    const route = `${method} ${path}`;
    let m: RegExpExecArray | null;
    const match = (pattern: RegExp) => (m = pattern.exec(route));
    const param = () => decodeURIComponent(must(must(m)[1]));

    if (route === "GET /api/user") return { user: this.user };
    if (route === "GET /api/tripPlans/home") return this.home();
    if (route === "POST /api/tripPlans") return { data: this.createTrip(body as CreateTripBody) };
    if (route === "POST /api/sessionStore") {
      const { key, value } = body as { key: string; value: string };
      if (key === "currencyPreference") this.currencyPreference = value;
      return {};
    }
    if (route === "POST /api/lodging/searchLodgings") {
      const page = this.lodgingPages.length > 1 ? this.lodgingPages.shift() : this.lodgingPages[0];
      return { data: page && this.inPreference(page) };
    }
    if (route === "GET /api/geo/geosWithGoodGuides") return { data: this.goodGuideGeos };
    if (match(/^GET \/api\/geo\/autocomplete\/(.+)$/))
      return { data: this.geos.filter((g) => containsText(g.name, param())) };
    if (match(/^GET \/api\/geo\/(\d+)\/clientGeo$/)) {
      const geo = this.geos.find((g) => g.id === Number(param()));
      return geo && { data: geo };
    }
    if (match(/^GET \/api\/tripPlans\/browse\/guides\/(\d+)$/)) {
      const guides = this.guides.get(Number(param()));
      return guides && { data: { geoWithGoodGuides: guides } };
    }
    if (route === "GET /api/placesAPI/searchPlaces") {
      // The request the website's bundle builds; the reply's fields are the ones it reads
      const sent = JSON.parse(must(query.get("request"))) as Record<string, unknown>;
      const fields = Object.keys(sent).sort().join();
      if (fields !== "latitude,longitude,query,radiusMeters") return undefined;
      const words = (sent["query"] as string).split(" ");
      const hits = this.places.filter((p) =>
        words.some((word) => [p.name, ...(p.types ?? [])].some((text) => containsText(text, word))),
      );
      return {
        data: hits.map((p) => ({
          placeId: p.place_id,
          name: p.name,
          latitude: p.geometry?.location.lat,
          longitude: p.geometry?.location.lng,
        })),
      };
    }
    if (route === "GET /api/placesAPI/autocomplete/v2") {
      const sent = JSON.parse(must(query.get("request"))) as Record<string, unknown>;
      const fields = Object.keys(sent).sort().join();
      if (fields !== "input,language,location,radius,sessiontoken") return undefined;
      const input = sent["input"] as string;
      const hits = this.places.filter((p) => containsText(p.name, input));
      return {
        // The live endpoint mixes in suggestions that have no place_id.
        data: [
          { description: `${input} (search)` },
          ...hits.map((p) => ({
            place_id: p.place_id,
            description: `${p.name}, ${String(p.formatted_address)}`,
            structured_formatting: { main_text: p.name, secondary_text: p.formatted_address },
          })),
        ],
      };
    }
    if (route === "GET /api/placesAPI/getPlaceDetails/v2") {
      const place = this.places.find((p) => p.place_id === query.get("placeId"));
      return place && { data: place };
    }
    if (match(/^POST \/api\/placePhotos\/(.+)$/)) return { data: [`photo-${param()}`] };
    if (match(/^DELETE \/api\/tripPlans\/([^/]+)$/)) {
      const trip = this.trips.get(param());
      if (!trip) return undefined;
      this.trips.delete(param());
      if (trip.doc.userId === this.user.id) this.deletedTrips.push(param());
      else {
        // Stricter: the client may only send this for a trip the user owns
        this.problems.push(`delete of another user's trip ${param()}`);
        this.leftTrips.push(param());
      }
      return {};
    }
    if (match(/^GET \/api\/tripPlans\/([^/]+)$/)) {
      if (query.get("clientSchemaVersion") !== "2") return undefined;
      const guide = this.guideContent.get(param());
      if (guide) return { tripPlan: guide };
      const trip = this.trips.get(param());
      if (!trip) return undefined;
      const stale = this.staleRestReads.shift();
      const tripPlan = stale === undefined ? trip.doc : this.lagging(trip, stale).data;
      return { tripPlan, resources: { geos: trip.geos } };
    }
    return undefined;
  }

  private inPreference({ offers, ...page }: LodgingSearchResponse): LodgingSearchResponse {
    const currencyCode = this.currencyPreference;
    return {
      ...page,
      offers: offers.map(({ priceRate, priceRates, ...offer }) => ({
        ...offer,
        ...(priceRate && { priceRate: { ...priceRate, currencyCode } }),
        ...(priceRates && { priceRates: priceRates.map((rate) => ({ ...rate, currencyCode })) }),
      })),
    };
  }

  private home(): object {
    const summaries = (friend: boolean) =>
      [...this.trips.values()]
        .filter((trip) => trip.friend === friend)
        .map(({ doc }) => ({
          id: doc.id,
          key: doc.key,
          title: doc.title,
          startDate: doc.startDate,
          endDate: doc.endDate,
          placeCount: doc.placeCount,
          editedAt: doc.updatedAt,
          user: friend ? { id: 7, username: "buddy" } : this.user,
        }));
    return {
      ownTripPlans: summaries(false),
      friendsPrivateSharedTripPlans: summaries(true),
      friendsTripPlans: [],
    };
  }

  private createTrip(args: CreateTripBody): object {
    const n = ++this.created;
    const geo = this.geos.find((g) => g.id === args.geoIds[0]);
    const section = (id: number, fields: object) => ({
      id: n * 100 + id,
      type: "normal",
      mode: "placeList",
      heading: "",
      date: null,
      blocks: [],
      text: { ops: [{ insert: "\n" }] },
      ...fields,
    });
    const days: string[] = [];
    for (let t = Date.parse(args.startDate); t <= Date.parse(args.endDate); t += 86_400_000) {
      days.push(new Date(t).toISOString().slice(0, 10));
    }
    const trip: TripPlan = {
      id: 9000 + n,
      key: `newtripkey${String(n)}`,
      editKey: `newtripkey${String(n)}`,
      viewKey: `newviewkey${String(n)}`,
      title: args.title ?? `Trip to ${String(geo?.name)}`,
      userId: this.user.id,
      privacy: args.privacy,
      startDate: args.startDate,
      endDate: args.endDate,
      days: days.length,
      placeCount: 0,
      schemaVersion: 2,
      createdAt: new Date().toISOString(),
      updatedAt: "2026-01-01T00:00:00Z",
      itinerary: {
        sections: [
          section(1, { type: "textOnly", heading: "Notes" }),
          section(2, { heading: "Places to visit" }),
          section(3, {}),
          ...days.map((date, i) => section(4 + i, { mode: "dayPlan", date })),
        ],
        budget: { expenses: [] },
        journal: { stops: [] },
      },
    };
    this.addTrip(trip, { geos: geo ? [geo] : [] });
    return { id: trip.id, key: trip.key, viewKey: trip.viewKey, title: trip.title };
  }
}

/** Holds the frames `run` sends so that they reach the client together. */
function inOnePacket(ws: WebSocket, run: () => void): void {
  // `ws` has no public way to do this
  const { _socket: socket } = ws as unknown as { _socket: Socket };
  socket.cork();
  try {
    run();
  } finally {
    socket.uncork();
  }
}

interface CreateTripBody {
  geoIds: number[];
  startDate: string;
  endDate: string;
  title: string | null;
  privacy: string;
}

/** Null for text that is not JSON, and for a bare `null`: neither is a frame. */
const parseFrame = (text: string): Frame | null => {
  try {
    return JSON.parse(text) as Frame | null;
  } catch {
    return null;
  }
};

// The real error texts are unknown (logs mask them), so no client may match on the fake's
const unknownWording = () => `made-up error ${randomUUID()}`;

const countPlaces = (trip: TripPlan) =>
  trip.itinerary.sections.flatMap((s) => s.blocks).filter((b) => b.type === "place").length;

const containsText = (haystack: string, needle: string) =>
  haystack.toLowerCase().includes(needle.toLowerCase());
