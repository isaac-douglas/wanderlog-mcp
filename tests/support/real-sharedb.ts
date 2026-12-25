// The real ShareDB server library behind a WebSocket, so that what our client assumes of the
// protocol (and tests/support/fake-wanderlog.ts only imitates) is checked against the code.
// Wanderlog's own quirks are injected around it: a commit reported as failed and then checked
// against an old snapshot, and the bare rate-limit frame.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import sharedb from "sharedb";
import { WebSocketServer, type WebSocket } from "ws";
import type { TripPlan } from "../../src/types.ts";

sharedb.logger.setMethods({ error: () => undefined, warn: () => undefined, info: () => undefined });

interface Message {
  a?: string;
  src?: string;
  op?: unknown;
}

interface Snapshot {
  v: number;
  data: TripPlan;
}

export interface RateLimit {
  /** Whether the op lands although it is refused. */
  applied: boolean;
}

export interface RealShareDb {
  wsBaseUrl: string;
  /**
   * The next op from a client is committed, reported to ShareDB as not committed, and then
   * checked against a snapshot from before it, so ShareDB refuses it as from the future.
   */
  refuseNextAppliedOp(): void;
  /** Answers the next op frame with the rate-limit frame instead. */
  rateLimit(limit: RateLimit): void;
  /** Faults that have not met an op yet. */
  clearFaults(): void;
  /** An edit by another editor. */
  edit(ops: unknown[]): Promise<void>;
  snapshot(): Promise<Snapshot>;
  dropConnections(): void;
  close(): void;
}

const LIMITED = JSON.stringify({ code: 4001, message: "Too many requests" });

export async function startRealShareDb(trip: TripPlan): Promise<RealShareDb> {
  const db = new sharedb.MemoryDB();
  const backend = new sharedb.Backend({ db });
  const other = backend.connect();
  const doc = other.get("TripPlans", trip.key);
  const done = (run: (cb: (error?: unknown) => void) => void) =>
    new Promise<void>((resolve, reject) => {
      run((error) => {
        if (error) reject(new Error("ShareDB refused the other editor", { cause: error }));
        else resolve();
      });
    });
  await done((cb) => {
    doc.create(structuredClone(trip), cb);
  });
  await done((cb) => {
    doc.subscribe(cb);
  });

  const commit = db.commit.bind(db);
  const getSnapshot = db.getSnapshot.bind(db);
  const snapshot = () =>
    new Promise<Snapshot>((resolve) => {
      getSnapshot("TripPlans", trip.key, null, null, (_error, found) => {
        resolve(structuredClone(found) as Snapshot);
      });
    });

  let refuse = false;
  let lagging: object | undefined;
  db.commit = (c, id, op, s, o, cb) => {
    if (!refuse || op.src === other.id) {
      commit(c, id, op, s, o, cb);
      return;
    }
    refuse = false;
    getSnapshot(c, id, null, null, (_error, found) => {
      const before = structuredClone(found) as Snapshot;
      commit(c, id, op, s, o, () => {
        lagging = { ...before, v: before.v - 1, m: {} };
        cb(null, false);
      });
    });
  };
  db.getSnapshot = (c, id, fields, o, cb) => {
    const stale = lagging;
    // Only for the read a submit makes, so that subscribers are served the truth
    if (stale && (fields as { $submit?: boolean } | null)?.$submit) {
      lagging = undefined;
      setImmediate(() => {
        cb(null, stale);
      });
      return;
    }
    getSnapshot(c, id, fields, o, cb);
  };

  const limits: RateLimit[] = [];
  const sockets = new Set<WebSocket>();
  const http = createServer();
  new WebSocketServer({ server: http }).on("connection", (ws) => {
    sockets.add(ws);
    let session: string | undefined;
    let swallowAck = false;
    const stream = new Duplex({
      objectMode: true,
      read: () => undefined,
      write(message: Message & { id?: string }, _encoding, callback) {
        if (message.a === "init") session = message.id;
        const ack = message.a === "op" && message.src === session && message.op === undefined;
        const frame = swallowAck && ack ? LIMITED : JSON.stringify(message);
        if (ack) swallowAck = false;
        if (ws.readyState === ws.OPEN) ws.send(frame);
        callback();
      },
    });
    ws.on("message", (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as Message;
      const limit = message.a === "op" ? limits.shift() : undefined;
      if (limit && !limit.applied) {
        ws.send(LIMITED);
        return;
      }
      swallowAck ||= limit !== undefined;
      stream.push(message);
    });
    ws.on("error", () => undefined);
    ws.on("close", () => {
      sockets.delete(ws);
      stream.push(null);
      stream.destroy();
    });
    backend.listen(stream);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));

  const dropConnections = () => {
    for (const ws of sockets) ws.terminate();
  };
  return {
    wsBaseUrl: `ws://127.0.0.1:${String((http.address() as AddressInfo).port)}`,
    refuseNextAppliedOp: () => {
      refuse = true;
    },
    rateLimit: (limit) => {
      limits.push(limit);
    },
    clearFaults: () => {
      refuse = false;
      limits.length = 0;
    },
    edit: (ops) =>
      done((cb) => {
        doc.submitOp(ops, cb);
      }),
    snapshot,
    dropConnections,
    close: () => {
      dropConnections();
      http.close();
    },
  };
}
