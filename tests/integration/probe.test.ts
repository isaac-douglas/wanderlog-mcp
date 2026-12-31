import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { findHotels } from "../../src/tools/search-hotels.ts";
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
 * Runs only with WANDERLOG_PROBE=1. Those on currency change the test account's currency
 * preference.
 * The lines must never hold a cookie, trip key, session or user id, or a server's message.
 */
const PACE_MS = Number(process.env["WANDERLOG_TEST_PACE_MS"] ?? 1_000);
const ANSWER_MS = 10_000;
const CATCH_UP_MS = 8_000;
const RATE_LIMITED = 4001;
/** When (f) stops starting new writes, to print what it has. */
const LAG_BUDGET_MS = 240_000;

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
  const closed: { code?: number } = {};
  ws.on("close", (code) => {
    closed.code = code;
  });
  const socket = {
    ws,
    frames,
    closed,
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
  for (let attempt = 0; ; attempt++) {
    const mark = socket.frames.length;
    const started = performance.now();
    socket.send({ a: "f", c: "TripPlans", d: tripKey, v: from });
    const answer = await socket.next(
      (f) => f.a === "f" || f.error !== undefined || f.code !== undefined,
      mark,
    );
    if (answer?.code !== RATE_LIMITED || attempt >= 3) {
      const ms = Math.round(performance.now() - started);
      const ahead = socket.frames.slice(mark, answer ? socket.frames.indexOf(answer) : undefined);
      const ok = answer !== undefined && !isRefusal(answer);
      return { answer, ok, ms, ops: ahead.filter((f) => f.a === "op") };
    }
    rateLimits++;
    await sleep(5_000);
  }
}

/** Why a fetch gave no log. */
function failed(socket: Socket, { answer, ms }: Awaited<ReturnType<typeof fetchLog>>): string {
  if (answer) return `fetch refused (${codeOf(answer)}) after ${String(ms)} ms`;
  if (socket.closed.code !== undefined) {
    return `socket closed after ${String(ms)} ms (code ${String(socket.closed.code)})`;
  }
  return `fetch not answered within ${String(ANSWER_MS)} ms`;
}

/** Where the two ops of `from`, missed by a write, arrived on the socket that made it. */
function missedOps(
  socket: Socket,
  from: string,
  { reply, from: sentAt }: { reply: Frame; from: number },
): string {
  const ackAt = socket.frames.indexOf(reply);
  const copies = socket.frames.flatMap((f, at) =>
    // Only those this write could have missed, which were the last two committed
    f.a === "op" && f.src === from && f.v !== undefined && f.v >= must(reply.v) - 2
      ? [{ at, v: f.v }]
      : [],
  );
  const beforeAck = new Set(copies.filter((c) => c.at < ackAt).map((c) => c.v));
  const prompted = new Set(copies.filter((c) => c.at >= sentAt && c.at < ackAt).map((c) => c.v));
  const after = copies.filter((c) => c.at > ackAt).length;
  return (
    `of 2 missed ops, ${String(beforeAck.size)} arrived before the ack (${String(prompted.size)} of them after we sent); ` +
    `${String(after)} frame(s) of them came after it, ${String(copies.length)} in all; ` +
    `${String(socket.frames.length - sentAt)} frame(s) of any kind since we sent`
  );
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

const asked = process.env["WANDERLOG_PROBE"] === "1";

describe.runIf(asked)("How Wanderlog answers where write checks depend on it (live)", () => {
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

    const fetched = await fetchLog(reader, first.v);
    const { ops } = fetched;

    fetchAnswers = fetched.ok;
    const answered = fetched.ok
      ? `answered after ${String(fetched.ms)} ms with ${shapeOf(fetched.answer)}`
      : failed(reader, fetched);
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

  it("(d, e) sends an op from a version two behind", { timeout: 180_000 }, async () => {
    const start = await subscribeUntil(() => true);
    start.close();
    const stale = await subscribe();
    const other = await subscribe();
    const one = await write(other, other.version, ++lastId, other.trip);
    const two = await write(other, one.v + 1, ++lastId, other.trip);

    const mine = await write(stale, one.v, ++lastId, stale.trip);
    // For whatever is still on its way behind the ack
    await sleep(1_500);

    let logged = "(not asked, as (a) got no log)";
    if (fetchAnswers) {
      const reader = await subscribe();
      const log = await fetchLog(reader, one.v);
      const entry = log.ops.find((f) => f.src === stale.id && f.seq === mine.seq);
      if (!log.ok) logged = `(${failed(reader, log)})`;
      else if (!entry) logged = "(our op not in the log yet)";
      else logged = entry.v === mine.v ? "at the same v" : "at another v";
      reader.close();
    }
    report(
      "d",
      `ack v: ${mine.v === two.v + 1 ? "the version the op was applied at" : `off by ${String(mine.v - two.v - 1)} from the next free version`}; ` +
        `the log puts our op ${logged}`,
    );
    report("e", `subscribed socket: ${missedOps(stale, other.id, mine)}`);

    // Without broadcasts, whatever arrives is what the server sends the writer itself
    const bystander = await open();
    const three = await write(other, mine.v + 1, ++lastId, other.trip);
    await write(other, three.v + 1, ++lastId, other.trip);
    const alone = await send(bystander, three.v, insertNote(other.trip, ++lastId));
    await sleep(1_500);
    report(
      "e",
      `socket that never subscribed: ${
        alone.reply && !isRefusal(alone.reply)
          ? missedOps(bystander, other.id, { ...alone, reply: alone.reply })
          : `its write got ${alone.reply ? codeOf(alone.reply) : "no answer"}`
      }`,
    );
    for (const socket of [stale, other, bystander]) socket.close();
  });

  it("(f) measures how reads lag behind an ack", { timeout: 420_000 }, async () => {
    const started = performance.now();
    let writer = await subscribeUntil(() => true);
    const { rest } = must(session).ctx;
    const written: number[] = [];
    const samples = { rest: [], subscribe: [], log: [] } as Record<string, Sample[]>;
    const own: OwnLog[] = [];
    const lost = { refused: 0, unanswered: 0 };
    let version = writer.version;
    let from: number | undefined;
    // Two unanswered in a row, and asking again would only use up the time
    let silent = 0;

    const logOn = async (socket: Socket, since: number) => {
      const log = await fetchLog(socket, since);
      if (log.ok) silent = 0;
      else if (log.answer) lost.refused++;
      else {
        lost.unanswered++;
        silent++;
      }
      return log;
    };
    const asking = () => fetchAnswers && silent < 2;

    try {
      // 15 single writes, then 5 back to back
      for (const size of [...Array<number>(15).fill(1), 5]) {
        if (performance.now() - started > LAG_BUDGET_MS) break;
        let acked = version;
        for (let i = 0; i < size; i++) {
          // A fetch may cost the socket
          if (writer.ws.readyState !== WebSocket.OPEN) {
            writer = await subscribeUntil((_trip, v) => v >= version);
          }
          const id = ++lastId;
          const at = version;
          const sent = await write(writer, at, id, writer.trip);
          written.push(id);
          from ??= sent.v;
          acked = sent.v;
          version = sent.v + 1;
          if (!asking()) continue;
          // As write-check.ts does: on the writer's own socket, from the version sent for
          const log = await logOn(writer, at);
          if (!log.ok) continue;
          const entry = log.ops.find((f) => f.src === writer.id && f.seq === sent.seq);
          own.push({
            ms: log.ms,
            there: entry?.v !== undefined,
            only: entry !== undefined && log.ops.length === 1,
          });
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
          let logDone = !asking();
          let snapshotDone = false;
          let firstSnapshot: number | undefined;
          let firstLog: number | undefined;
          for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
            // Subscribed after the ack, so no broadcast of these writes reaches this socket
            const socket = await subscribe();
            const behind = Math.max(0, acked + 1 - socket.version);
            const snapshotMs = Math.round(performance.now() - at);
            if (!snapshotDone) {
              firstSnapshot ??= behind;
              if (behind === 0 || snapshotMs > CATCH_UP_MS) {
                snapshotDone = true;
                const sample = { behind: firstSnapshot, ms: snapshotMs, caughtUp: behind === 0 };
                must(samples["subscribe"]).push(sample);
              }
            }
            if (!logDone) {
              // A refused or unanswered fetch is not a log that lags
              const log = await logOn(socket, must(from));
              const newest = Math.max(must(from) - 1, ...log.ops.map((f) => f.v ?? 0));
              const logBehind = Math.max(0, acked - newest);
              const ms = Math.round(performance.now() - at);
              if (log.ok) firstLog ??= logBehind;
              if ((log.ok && logBehind === 0) || ms > CATCH_UP_MS || !asking()) {
                logDone = true;
                if (firstLog !== undefined) {
                  const caughtUp = log.ok && logBehind === 0;
                  must(samples["log"]).push({ behind: firstLog, ms, caughtUp });
                }
              }
            }
            socket.close();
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
    } finally {
      report("f", `${String(written.length)} of 20 writes made`);
      report("f", `log on the writer's own socket, right after the ack: ${summarizeOwn(own)}`);
      for (const [name, list] of Object.entries(samples)) {
        const what = name === "rest" ? "REST read" : name === "log" ? "log" : "new subscribe";
        report("f", `${what}: ${summarize(list)}`);
      }
      report(
        "f",
        `fetches refused: ${String(lost.refused)}, unanswered: ${String(lost.unanswered)}; ` +
          `rate limits met while probing: ${String(rateLimits)}`,
      );
    }
    writer.close();

    const last = await subscribe();
    const copies = written.map((id) => countNotes(last.trip, id));
    const times = (test: (n: number) => boolean) => String(copies.filter(test).length);
    report(
      "f",
      `one fresh snapshot at the end: ${times((n) => n === 1)} notes there once, ` +
        `${times((n) => n === 0)} missing, ${times((n) => n > 1)} doubled`,
    );
    last.close();
  });

  // Whether the client's heartbeat on a silent socket is answered (sharedb.ts)
  it("(j) sends a ping frame", { timeout: 60_000 }, async () => {
    const socket = await open();
    try {
      expect(socket.ws.readyState).toBe(WebSocket.OPEN);
      let ms: number | undefined;
      const sent = performance.now();
      socket.ws.once("pong", () => {
        ms = Math.round(performance.now() - sent);
      });
      socket.ws.ping();
      while (ms === undefined && performance.now() - sent < ANSWER_MS) await sleep(10);
      report("j", ms === undefined ? "no pong within 10 s" : `pong after ${String(ms)} ms`);
    } finally {
      socket.close();
    }
  });
});

interface OwnLog {
  ms: number;
  /** Our op, found by src and seq, with a v. */
  there: boolean;
  only: boolean;
}

const median = (sorted: number[]) => String(sorted[Math.floor(sorted.length / 2)]);

function summarizeOwn(logs: OwnLog[]): string {
  if (logs.length === 0) return "not measured";
  const times = logs.map((log) => log.ms).sort((a, b) => a - b);
  const count = (test: (log: OwnLog) => boolean) => String(logs.filter(test).length);
  return (
    `answered ${String(logs.length)} times, after median ${median(times)} ms, at most ${String(times.at(-1))} ms; ` +
    `our entry there with src, seq and v ${count((log) => log.there)} times, the only entry ${count((log) => log.only)} times`
  );
}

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
    `current after median ${median(times)} ms, at most ${String(times.at(-1))} ms; ` +
    `still behind after ${String(CATCH_UP_MS)} ms: ${String(samples.length - times.length)}`
  );
}

// It changes the test account's currency preference, and no request is known that reads the
// old one. Put back is what a search showed first, which is right only if the answer is yes.
// Nothing is changed unless that was exactly one currency
describe.runIf(asked)("Whether a hotel search shows the account's currency (live)", () => {
  let account: LiveSession | undefined;
  /** The currency to leave behind: set back here too, as a test that times out skips `finally`. */
  let first: string | undefined;

  beforeAll(async () => {
    account = await openLiveSession();
  });

  afterAll(async () => {
    try {
      const saved = first;
      if (saved !== undefined) await withBackoff(() => must(account).setTestCurrency(saved));
    } finally {
      await account?.close();
    }
  });

  it("(g) searches without a currency around setting one", { timeout: 180_000 }, async () => {
    const { ctx, setTestCurrency } = must(account);
    const day = (ahead: number) =>
      new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
    /** The currencies of the deals' prices: what Wanderlog answered, not what we asked. */
    const shown = async () => {
      const found = await findHotels(ctx, {
        destination: "Bangkok",
        check_in: day(30),
        check_out: day(32),
        limit: 5,
      });
      const codes = found.offers.flatMap((offer) => offer.deals.map((deal) => deal.currency));
      return [...new Set(codes)].sort().join("+") || "none";
    };

    const before = await shown();
    // With no single currency to put back, the preference is left alone
    if (!/^[A-Z]{3}$/.test(before)) {
      report("g", `search without currency: ${before}; not one currency, so nothing was changed`);
      return;
    }
    first = before;
    const other = before === "EUR" ? "GBP" : "EUR";
    let during = "unknown";
    try {
      await setTestCurrency(other);
      during = await shown();
    } catch {
      // The error could quote the server, so it is not logged
    } finally {
      // Even after a refusal: the preference may have been taken all the same
      let restored = "unknown";
      try {
        await withBackoff(() => setTestCurrency(before));
        restored = await shown();
      } catch {
        report("g", `the test account's currency may be left at ${other}, not ${before}`);
      }
      const answered = during !== "unknown" && restored !== "unknown";
      report(
        "g",
        `search without currency: ${before}; after setting ${other}: ${during}; ` +
          `after setting ${before} again: ${restored}; follows the preference: ` +
          (answered ? String(during === other && restored === before) : "unknown"),
      );
    }
  });
});

// The other currency question: which one a price band is read in. search_hotels takes it to be
// the preference and checks each reply against that (docs/findings.md)
describe.runIf(asked)("Which currency a price band is read in (live)", () => {
  let account: LiveSession | undefined;
  let first: string | undefined;

  beforeAll(async () => {
    account = await openLiveSession();
  });

  afterAll(async () => {
    try {
      const saved = first;
      if (saved !== undefined) await withBackoff(() => must(account).setTestCurrency(saved));
    } finally {
      await account?.close();
    }
  });

  it("(h) sends a band with a non-USD currency set", { timeout: 180_000 }, async () => {
    const { ctx, setTestCurrency } = must(account);
    const day = (ahead: number) =>
      new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
    const geo = must((await ctx.rest.geoAutocomplete("Bangkok"))[0]);
    const base = {
      geoId: geo.id,
      bounds: must(geo.bounds),
      startDate: day(30),
      endDate: day(32),
      adultCount: 2,
      roomCount: 1,
      childrenAges: [],
      sortBy: "ratings" as const,
    };
    /** Each offer's lowest nightly amount, and the currencies they are in. */
    const ask = async (body: Parameters<typeof ctx.rest.searchLodgings>[0]) => {
      let page = await ctx.rest.searchLodgings(body);
      for (let tries = 0; !page.isComplete && tries < 10; tries++) {
        await sleep(1_000);
        page = await ctx.rest.searchLodgings(body);
      }
      const codes = new Set<string>();
      const lows = page.offers.flatMap((o) => {
        const rates = (o.priceRates ?? (o.priceRate ? [o.priceRate] : [])).filter(
          (r) => r.frequency !== "monthly" && typeof r.amount === "number",
        );
        for (const r of rates) codes.add(r.currencyCode);
        return rates.length > 0 ? [Math.min(...rates.map((r) => r.amount))] : [];
      });
      const currency = [...codes].sort().join("+") || "none";
      return { currency, lows: lows.sort((a, b) => a - b) };
    };

    const { currency: before } = await ask(base);
    if (!/^[A-Z]{3}$/.test(before)) {
      report("h", `price band: ${before} shown; not one currency, so nothing was changed`);
      return;
    }
    first = before;
    // Far from a dollar, so that a band read in dollars cannot pass for one read in it
    const other = before === "THB" ? "JPY" : "THB";
    try {
      await setTestCurrency(other);
      const { currency, lows } = await ask(base);
      const at = (share: number) => Math.round(lows[Math.floor(lows.length * share)] ?? 0);
      const [minPrice, maxPrice] = [at(0.25), at(0.75)];
      const banded = await ask({ ...base, filters: { priceRange: { minPrice, maxPrice } } });
      const inside = banded.lows.filter((p) => p >= minPrice && p <= maxPrice).length;
      report(
        "h",
        `price band ${String(minPrice)} to ${String(maxPrice)} with ${other} set: shown in ${currency}, ` +
          `then ${banded.currency}; ${String(inside)} of ${String(banded.lows.length)} returned offers inside it`,
      );
    } finally {
      try {
        await withBackoff(() => setTestCurrency(before));
      } catch {
        // The error could quote the server, so it is not logged
        report("h", `the test account's currency may be left at ${other}, not ${before}`);
      }
    }
  });
});

// Read-only. What the hotel search and the text place search send, which the server's handling of
// them was built on from the website's code alone. Prints field names, small sets of public values
// and counts
describe.runIf(asked)("What the hotel and place searches send (live)", () => {
  let reader: LiveSession | undefined;

  beforeAll(async () => {
    reader = await openLiveSession();
  });

  afterAll(async () => {
    await reader?.close();
  });

  const words = (values: unknown[]) =>
    [...new Set(values.map(String))]
      .filter((v) => /^[\p{L}\p{N} _./&'-]{1,40}$/u.test(v))
      .slice(0, 60)
      .join(", ");
  const keys = (values: unknown[]) =>
    words(values.flatMap((v) => (typeof v === "object" && v !== null ? Object.keys(v) : [])));

  it("(h) hotel offers and filters", { timeout: 180_000 }, async () => {
    const { ctx } = must(reader);
    const day = (ahead: number) =>
      new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
    const geo = must((await ctx.rest.geoAutocomplete("Bangkok"))[0]);
    const base = {
      geoId: geo.id,
      bounds: must(geo.bounds),
      startDate: day(30),
      endDate: day(32),
      adultCount: 2,
      roomCount: 1,
      childrenAges: [],
      sortBy: "ratings" as const,
    };
    const ask = async (body: Parameters<typeof ctx.rest.searchLodgings>[0]) => {
      for (let tries = 0; ; tries++) {
        const page = await ctx.rest.searchLodgings(body);
        if (page.isComplete || tries >= 10) return page.offers;
        await sleep(1_000);
      }
    };
    const offers = await ask(base);
    const rates = offers.flatMap((o) => o.priceRates ?? (o.priceRate ? [o.priceRate] : []));
    const lodgings = offers.map((o) => o.lodging);
    report("h", `offers ${String(offers.length)}; lodging keys: ${keys(lodgings)}`);
    report("h", `rate keys: ${keys(rates)}; frequency: ${words(rates.map((r) => r.frequency))}`);
    report("h", `rating sources: ${words(lodgings.map((l) => l.rating?.source))}`);
    for (const source of new Set(lodgings.map((l) => l.rating?.source))) {
      const values = lodgings.flatMap((l) =>
        l.rating && l.rating.source === source ? [l.rating.value] : [],
      );
      if (values.length === 0) continue;
      report(
        "h",
        `${words([source])} scores ${String(Math.min(...values))} to ${String(Math.max(...values))}`,
      );
    }
    const own = lodgings.flatMap((l) => (l.wanderlogRating ? [l.wanderlogRating] : []));
    report("h", `wanderlogRating on ${String(own.length)}, highest ${String(Math.max(0, ...own))}`);
    const one = rates.find((r) => r.total);
    if (one) {
      report("h", `two nights: amount ${String(one.amount)}, total ${String(one.total?.amount)}`);
    }
    report(
      "h",
      `amenity names: ${words(lodgings.flatMap((l) => l.amenities ?? []).map((a) => a.name))}`,
    );
    report("h", `accommodation types: ${words(lodgings.map((l) => l.accommodationType))}`);
    const amounts = rates.map((r) => r.amount).filter((a) => typeof a === "number");
    const band = { minPrice: 0, maxPrice: Math.ceil(Math.max(0, ...amounts) / 2) };
    const banded = await ask({ ...base, filters: { priceRange: band } });
    report("h", `with priceRange up to ${String(band.maxPrice)}: ${String(banded.length)} offers`);
    const named = await ask({ ...base, filters: { propertyName: "Hilton" } });
    report(
      "h",
      `with propertyName: ${String(named.length)} offers, ${String(named.filter((o) => /hilton/i.test(o.lodging.name)).length)} named so`,
    );
    const lows = (await ask({ ...base, sortBy: "lowestToHighest" })).flatMap((o) =>
      o.priceRate ? [o.priceRate.amount] : [],
    );
    const rises = lows.filter((price, i) => i > 0 && price < must(lows[i - 1])).length;
    report("h", `lowestToHighest: ${String(lows.length)} prices, ${String(rises)} out of order`);

    // Per room or for all of them: the same offer and vendor, asked for two rooms
    const priced = (found: typeof offers) =>
      new Map(
        found.flatMap((o) =>
          (o.priceRates ?? (o.priceRate ? [o.priceRate] : [])).map(
            (r) => [`${o.lodging.id.lodgingId} ${r.site}`, r] as const,
          ),
        ),
      );
    const single = priced(offers);
    const double = [...priced(await ask({ ...base, adultCount: 4, roomCount: 2 }))];
    for (const [what, of] of [
      ["amount", (r: (typeof rates)[number]) => r.amount],
      ["total", (r: (typeof rates)[number]) => r.total?.amount],
    ] as const) {
      const ratios = double
        .flatMap(([key, rate]) => {
          const before = single.get(key);
          const [one, two] = [before && of(before), of(rate)];
          return one && two ? [two / one] : [];
        })
        .sort((a, b) => a - b);
      const median = ratios[Math.floor(ratios.length / 2)]?.toFixed(2);
      report(
        "h",
        `2 rooms against 1, ${what}: median ${String(median)} of ${String(ratios.length)}`,
      );
    }

    // A cap shows as a narrower search finding offers the wide one did not send
    const seen = new Set(offers.map((o) => o.lodging.id.lodgingId));
    for (const hotelClass of [2, 5]) {
      const narrow = await ask({ ...base, filters: { hotelClasses: [hotelClass] } });
      const unseen = narrow.filter((o) => !seen.has(o.lodging.id.lodgingId)).length;
      report(
        "h",
        `class ${String(hotelClass)}: ${String(narrow.length)} offers, ${String(unseen)} not among all ${String(offers.length)}`,
      );
    }
  });

  it("(i) the text place search", async () => {
    const { ctx } = must(reader);
    const request = { query: "coffee", latitude: 38.72, longitude: -9.14, radiusMeters: 15_000 };
    const answer = await fetch(
      `${ctx.config.baseUrl}/api/placesAPI/searchPlaces?request=${encodeURIComponent(JSON.stringify(request))}`,
      { headers: { Cookie: ctx.config.cookieHeader, "User-Agent": ctx.config.userAgent } },
    );
    const body = (await answer.json()) as { success?: boolean; data?: unknown[] };
    const data = Array.isArray(body.data) ? body.data : [];
    report(
      "i",
      `status ${String(answer.status)}, success ${String(body.success)}, ${String(data.length)} places, keys: ${keys(data)}`,
    );
    report(
      "i",
      `kept by the client: ${String((await ctx.rest.searchPlacesByText(request)).length)}`,
    );
  });
});
