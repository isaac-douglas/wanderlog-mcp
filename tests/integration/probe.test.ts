import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, it } from "vitest";
import { WebSocket } from "ws";
import { findPlacesToVisitSection } from "../../src/tools/shared.ts";
import type { NoteBlock, TripPlan } from "../../src/types.ts";
import { openLiveSession, withBackoff, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";
import { rawText } from "../support/raw-text.ts";
import { shapeOf } from "../support/shape.ts";

/**
 * How wanderlog.com behaves where checking a write depends on it. These are observations: each
 * is logged in a `probe` line and none can fail the run, which only fails if the probe cannot
 * run or its trip cannot be deleted. Raw frames, so that nothing of our client is assumed.
 * The lines must never hold a cookie, trip key, session or user id, or a server's message.
 */
const PACE_MS = Number(process.env["WANDERLOG_TEST_PACE_MS"] ?? 1_000);
const ANSWER_MS = 10_000;
const CATCH_UP_MS = 8_000;
const RATE_LIMITED = 4001;

interface Frame {
  a?: string;
  id?: string;
  v?: number;
  seq?: number;
  src?: string;
  op?: unknown[];
  code?: number;
  error?: { code?: unknown };
  data?: { v: number; data: TripPlan };
}

let session: LiveSession | undefined;
let tripKey: string;
const sockets = new Set<WebSocket>();
let rateLimits = 0;
let fetchAnswers = true;
let lastId = 1_000;

const report = (letter: string, line: string) => {
  console.log(`probe (${letter}) ${line}`);
};

/** An error's code if it looks like one: its message is never logged. */
function codeOf(frame: Frame): string {
  const code = frame.error?.code ?? frame.code;
  return typeof code === "number" || (typeof code === "string" && /^[A-Z0-9_]{1,80}$/.test(code))
    ? String(code)
    : "without a code";
}

const isRefusal = (frame: Frame) => frame.error !== undefined || frame.a === undefined;

async function open() {
  must(session).assertOwned(tripKey);
  const { config } = must(session).ctx;
  const ws = new WebSocket(
    `${config.wsBaseUrl}/api/tripPlans/wsOverall/${tripKey}?clientSchemaVersion=2`,
    {
      headers: {
        Cookie: config.cookieHeader,
        Origin: config.baseUrl,
        "User-Agent": config.userAgent,
      },
    },
  );
  sockets.add(ws);
  const frames: Frame[] = [];
  ws.on("message", (raw) => {
    try {
      frames.push(JSON.parse(rawText(raw)) as Frame);
    } catch {
      // A parse error would quote the frame
    }
  });
  ws.on("error", () => undefined);
  const socket = {
    ws,
    frames,
    id: "",
    seq: 0,
    send(frame: object) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
    },
    /** The first matching frame from position `from` on, or nothing if none comes. */
    async next(matches: (frame: Frame) => boolean, from = 0, limit = ANSWER_MS) {
      const until = performance.now() + limit;
      for (;;) {
        const found = frames.slice(from).find(matches);
        if (found || performance.now() > until || ws.readyState === WebSocket.CLOSED) return found;
        await sleep(10);
      }
    },
    close() {
      ws.terminate();
      sockets.delete(ws);
    },
  };
  const init = await socket.next((f) => f.a === "init");
  if (!init?.id) throw new Error("probe cannot run: no init frame");
  socket.id = init.id;
  socket.send({ a: "hs", id: null, protocol: 1, protocolMinor: 2 });
  if (!(await socket.next((f) => f.a === "hs"))) throw new Error("probe cannot run: no handshake");
  return socket;
}

type Socket = Awaited<ReturnType<typeof open>>;

async function subscribe() {
  for (let attempt = 0; ; attempt++) {
    const socket = await open();
    socket.send({ a: "s", c: "TripPlans", d: tripKey });
    const reply = await socket.next((f) => f.a === "s" || f.code !== undefined);
    if (reply?.data) return { ...socket, version: reply.data.v, trip: reply.data.data };
    socket.close();
    if (reply?.code !== RATE_LIMITED || attempt >= 3) {
      throw new Error(`probe cannot run: subscribe got ${reply ? codeOf(reply) : "no answer"}`);
    }
    rateLimits++;
    await sleep(5_000);
  }
}

const defaultList = (trip: TripPlan) => must(findPlacesToVisitSection(trip)).index;

function insertNote(trip: TripPlan, id: number) {
  const note: NoteBlock = {
    id,
    type: "note",
    text: { ops: [{ insert: `n${String(id)}\n` }] },
    addedBy: { type: "user", userId: must(session).user.id },
    attachments: [],
  };
  return [{ p: ["itinerary", "sections", defaultList(trip), "blocks", 0], li: note }];
}

const countNotes = (trip: TripPlan, id: number) =>
  must(trip.itinerary.sections[defaultList(trip)]).blocks.filter((b) => b.id === id).length;

/** Sends one op and waits for its ack or refusal. A rate-limited op was not processed. */
async function send(socket: Socket, v: number, op: object[], src?: string, seq = ++socket.seq) {
  for (let attempt = 0; ; attempt++) {
    const from = socket.frames.length;
    socket.send({ a: "op", c: "TripPlans", d: tripKey, v, ...(src && { src }), seq, x: {}, op });
    // Another's op carries `op`; the answer to ours does not, unless it is a refusal
    const reply = await socket.next(
      (f) =>
        f.code !== undefined ||
        (f.seq === seq &&
          (f.error !== undefined || (!f.op && (f.src === socket.id || f.src === src)))),
      from,
    );
    if (reply?.code !== RATE_LIMITED || attempt >= 3) return { reply, from, seq };
    rateLimits++;
    await sleep(5_000);
  }
}

/** A write the probe cannot go on without. */
async function write(socket: Socket, v: number, id: number, trip: TripPlan) {
  const sent = await send(socket, v, insertNote(trip, id));
  const { reply } = sent;
  if (!reply || isRefusal(reply) || reply.v === undefined) {
    throw new Error(`probe cannot run: a write got ${reply ? codeOf(reply) : "no answer"}`);
  }
  return { ...sent, reply, v: reply.v };
}

/** ShareDB's fetch of the ops since `from`: its answer, and the op frames that came ahead. */
async function fetchLog(socket: Socket, from: number) {
  const mark = socket.frames.length;
  const started = performance.now();
  socket.send({ a: "f", c: "TripPlans", d: tripKey, v: from });
  const answer = await socket.next(
    (f) => f.a === "f" || f.error !== undefined || f.code !== undefined,
    mark,
  );
  const ms = Math.round(performance.now() - started);
  const ahead = socket.frames.slice(mark, answer ? socket.frames.indexOf(answer) : undefined);
  return { answer, ms, ops: ahead.filter((f) => f.a === "op") };
}

/** A new subscribe, repeated until it shows `done`, so that lag does not look like loss. */
async function subscribeUntil(done: (trip: TripPlan, v: number) => boolean) {
  const until = performance.now() + CATCH_UP_MS;
  for (;;) {
    const socket = await subscribe();
    const reached = done(socket.trip, socket.version);
    if (reached || performance.now() > until) return { ...socket, reached };
    socket.close();
    await sleep(500);
  }
}

describe("How Wanderlog answers where write checks depend on it (live)", () => {
  beforeAll(async () => {
    session = await openLiveSession();
    tripKey = await session.createTrip({
      label: "probe",
      destination: "Lisbon",
      start: "2099-09-01",
      end: "2099-09-02",
    });
  });

  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    await session?.close();
  });

  it("(a, b) asks for the op log", { timeout: 120_000 }, async () => {
    const writer = await subscribe();
    const first = await write(writer, writer.version, ++lastId, writer.trip);
    const second = await write(writer, first.v + 1, ++lastId, writer.trip);
    writer.close();
    const reader = await subscribe();

    const { answer, ms, ops } = await fetchLog(reader, first.v);

    fetchAnswers = answer !== undefined && !isRefusal(answer);
    const answered = !answer
      ? `no answer within ${String(ANSWER_MS)} ms`
      : isRefusal(answer)
        ? `refused (${codeOf(answer)}) after ${String(ms)} ms`
        : `answered after ${String(ms)} ms with ${shapeOf(answer)}`;
    const next = await send(reader, second.v + 1, insertNote(reader.trip, ++lastId), undefined, 1);
    const survived =
      next.reply && !isRefusal(next.reply)
        ? "the socket still takes writes"
        : `a write on the same socket then got ${next.reply ? codeOf(next.reply) : "no answer"}` +
          (reader.ws.readyState === WebSocket.OPEN ? "" : " and the socket is closed");
    report("a", `fetch: ${answered}; ${survived}`);
    const having = (test: (f: Frame) => boolean) => String(ops.filter(test).length);
    report(
      "b",
      `log: ${String(ops.length)} entries for at least 2 writes; with src ${having((f) => typeof f.src === "string")}, ` +
        `with seq ${having((f) => typeof f.seq === "number")}, with v ${having((f) => typeof f.v === "number")}; ` +
        `first at the version asked for: ${String(ops[0]?.v === first.v)}`,
    );
    reader.close();
  });

  it("(c) sends one op twice, from a new socket", { timeout: 120_000 }, async () => {
    const first = await subscribeUntil(() => true);
    const id = ++lastId;
    const sent = await write(first, first.version, id, first.trip);
    first.close();
    const second = await subscribe();

    // As a ShareDB client resends after a drop: same src, seq and version
    const op = insertNote(first.trip, id);
    const { reply } = await send(second, first.version, op, first.id, sent.seq);

    const answered = !reply
      ? "no answer"
      : isRefusal(reply)
        ? `refused (${codeOf(reply)})`
        : `acked ${reply.v === sent.v ? "at the same version" : "at another version"}`;
    // Seen together with a later write, the trip holds whatever the repeat did
    const marker = ++lastId;
    const latest = Math.max(sent.v, reply?.v ?? 0) + 1;
    await send(second, latest, insertNote(second.trip, marker), undefined, sent.seq + 100);
    second.close();
    const after = await subscribeUntil((trip) => countNotes(trip, marker) > 0);
    const copies = countNotes(after.trip, id);
    report(
      "c",
      `repeat of one (src, seq): ${answered}; stored ${String(copies)} time(s)` +
        (after.reached ? "" : " (the later write never showed, so this may be an old copy)"),
    );
    after.close();
  });

  it("(d, e) sends an op from a version two behind", { timeout: 120_000 }, async () => {
    const start = await subscribeUntil(() => true);
    start.close();
    const stale = await subscribe();
    const other = await subscribe();
    const one = await write(other, other.version, ++lastId, other.trip);
    const two = await write(other, one.v + 1, ++lastId, other.trip);

    const mine = await write(stale, one.v, ++lastId, stale.trip);
    // For whatever is still on its way behind the ack
    await sleep(1_500);

    const logged = fetchAnswers ? await subscribe() : undefined;
    const log = logged && (await fetchLog(logged, one.v));
    const entry = log?.ops.find((f) => f.src === stale.id && f.seq === mine.seq);
    report(
      "d",
      `ack v: ${mine.v === two.v + 1 ? "the version the op was applied at" : `off by ${String(mine.v - two.v - 1)} from the next free version`}; ` +
        `the log puts our op at ${entry ? (entry.v === mine.v ? "the same v" : "another v") : "(not available)"}`,
    );
    const ackAt = stale.frames.indexOf(mine.reply);
    const copies = stale.frames.flatMap((f, at) =>
      f.a === "op" && f.src === other.id ? [{ at, v: f.v }] : [],
    );
    const beforeAck = new Set(copies.filter((c) => c.at < ackAt).map((c) => c.v));
    const prompted = new Set(
      copies.filter((c) => c.at >= mine.from && c.at < ackAt).map((c) => c.v),
    );
    report(
      "e",
      `of 2 missed ops, ${String(beforeAck.size)} arrived before the ack (${String(prompted.size)} of them after we sent); ` +
        `${String(copies.filter((c) => c.at > ackAt).length)} frame(s) of them came after it, ${String(copies.length)} in all`,
    );
    for (const socket of [stale, other, logged]) socket?.close();
  });

  it("(f) measures how reads lag behind an ack", { timeout: 420_000 }, async () => {
    const writer = await subscribeUntil(() => true);
    const { rest } = must(session).ctx;
    const written: number[] = [];
    const samples = { rest: [], subscribe: [], log: [] } as Record<string, Sample[]>;
    let version = writer.version;
    let from: number | undefined;

    // 15 single writes, then 5 back to back
    for (const size of [...Array<number>(15).fill(1), 5]) {
      let acked = version;
      for (let i = 0; i < size; i++) {
        const id = ++lastId;
        const sent = await write(writer, version, id, writer.trip);
        written.push(id);
        from ??= sent.v;
        acked = sent.v;
        version = sent.v + 1;
      }
      const at = performance.now();

      /** Reads until nothing is missing: how far behind the first read was, and for how long. */
      const follow = async (name: string, behind: () => Promise<number>) => {
        let first: number | undefined;
        for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
          const missing = await behind();
          first ??= missing;
          const ms = Math.round(performance.now() - at);
          if (missing === 0 || ms > CATCH_UP_MS) {
            must(samples[name]).push({ behind: first, ms, caughtUp: missing === 0 });
            return;
          }
          await sleep(delay);
        }
      };
      const overSocket = async () => {
        let logDone = !fetchAnswers;
        let snapshotDone = false;
        const seen = { subscribe: -1, log: -1 };
        for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
          // Subscribed after the ack, so no broadcast of these writes reaches this socket
          const socket = await subscribe();
          const snapshotBehind = Math.max(0, acked + 1 - socket.version);
          const snapshotMs = Math.round(performance.now() - at);
          let logBehind = 0;
          if (!logDone) {
            const { ops } = await fetchLog(socket, must(from));
            const newest = Math.max(must(from) - 1, ...ops.map((f) => f.v ?? 0));
            logBehind = Math.max(0, acked - newest);
          }
          const logMs = Math.round(performance.now() - at);
          socket.close();
          const late = logMs > CATCH_UP_MS;
          if (!snapshotDone) {
            if (seen.subscribe < 0) seen.subscribe = snapshotBehind;
            if (snapshotBehind === 0 || late) {
              snapshotDone = true;
              const caughtUp = snapshotBehind === 0;
              must(samples["subscribe"]).push({
                behind: seen.subscribe,
                ms: snapshotMs,
                caughtUp,
              });
            }
          }
          if (!logDone) {
            if (seen.log < 0) seen.log = logBehind;
            if (logBehind === 0 || late) {
              logDone = true;
              must(samples["log"]).push({ behind: seen.log, ms: logMs, caughtUp: logBehind === 0 });
            }
          }
          if (snapshotDone && logDone) return;
          await sleep(delay);
        }
      };

      await Promise.all([
        follow("rest", async () => {
          const trip = await withBackoff(() => rest.getTrip(tripKey));
          const visible = written.map((id) => countNotes(trip, id) > 0);
          return written.length - 1 - visible.lastIndexOf(true);
        }),
        overSocket(),
      ]);
      await sleep(PACE_MS);
    }

    for (const [name, list] of Object.entries(samples)) {
      const what = name === "rest" ? "REST read" : name === "log" ? "log" : "new subscribe";
      report("f", `${what}: ${summarize(list)}`);
    }
    report("f", `rate limits met while probing: ${String(rateLimits)}`);
    writer.close();
  });
});

interface Sample {
  behind: number;
  ms: number;
  caughtUp: boolean;
}

/** `ms` is from the ack to the answer of the first read with nothing missing. */
function summarize(samples: Sample[]): string {
  if (samples.length === 0) return "not measured";
  const times = samples.filter((s) => s.caughtUp).map((s) => s.ms);
  times.sort((a, b) => a - b);
  return (
    `behind on the first read ${String(samples.filter((s) => s.behind > 0).length)} of ${String(samples.length)} times, ` +
    `by at most ${String(Math.max(...samples.map((s) => s.behind)))} version(s); ` +
    `current after median ${String(times[Math.floor(times.length / 2)])} ms, at most ${String(times.at(-1))} ms; ` +
    `still behind after ${String(CATCH_UP_MS)} ms: ${String(samples.length - times.length)}`
  );
}
