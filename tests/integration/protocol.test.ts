import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { findPlacesToVisitSection } from "../../src/tools/shared.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { RestClient } from "../../src/transport/rest.ts";
import { isPlaceBlock, type NoteBlock, type TripPlan } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { shapeOf } from "../support/shape.ts";
import { must } from "../support/must.ts";
import { readBack } from "../support/read-back.ts";
import { rawText } from "../support/raw-text.ts";

/**
 * The facts about wanderlog.com that tests/support/fake-wanderlog.ts is built on. A failure
 * here means the fake, AGENTS.md and possibly the client are wrong about the real service.
 * The rate-limit frame is not checked: provoking it would mean hammering the service.
 */
const FAKE = process.env["WANDERLOG_FAKE"] === "1";
const BAD_COOKIE = "connect.sid=s%3Anot-a-real-session.invalid";

interface Frame {
  a?: string;
  id?: string;
  v?: number;
  seq?: number;
  src?: string;
  op?: unknown[];
  error?: unknown;
  code?: number;
  data?: { v: number; data: TripPlan };
}

let session: LiveSession | undefined;
let tripKey: string;
const sockets: WebSocket[] = [];

function request(path: string, cookie?: string): Promise<Response> {
  const { config } = must(session).ctx;
  return fetch(`${config.baseUrl}${path}`, {
    headers: {
      Cookie: cookie ?? config.cookieHeader,
      Origin: config.baseUrl,
      "User-Agent": config.userAgent,
    },
  });
}

/**
 * A raw socket, to see exactly what the server says. It can only reach our own trip: `key` is
 * that trip's key or another of its keys, and `cookie` of null sends none, as a stranger would.
 */
function openSocket(cookie?: string | null, key = tripKey) {
  must(session).assertOwned(tripKey);
  const { config } = must(session).ctx;
  const ws = new WebSocket(
    `${config.wsBaseUrl}/api/tripPlans/wsOverall/${key}?clientSchemaVersion=2`,
    {
      headers: {
        ...(cookie === null ? {} : { Cookie: cookie ?? config.cookieHeader }),
        Origin: config.baseUrl,
        "User-Agent": config.userAgent,
      },
    },
  );
  sockets.push(ws);
  const frames: Frame[] = [];
  ws.on("message", (raw) => frames.push(JSON.parse(rawText(raw)) as Frame));
  ws.on("error", () => undefined);
  return {
    ws,
    frames,
    send: (frame: object) => {
      ws.send(JSON.stringify(frame));
    },
    /** The first frame received, past or future, that matches. */
    async next(what: string, matches: (frame: Frame) => boolean): Promise<Frame> {
      for (let waited = 0; waited < 10_000; waited += 25) {
        const found = frames.find(matches);
        if (found) return found;
        await sleep(25);
      }
      throw new Error(`no ${what} frame within 10 s`);
    },
  };
}

/** Handshakes and subscribes, returning the session id the server gave us. */
async function subscribe() {
  const socket = openSocket();
  const init = await socket.next("init", (f) => f.a === "init");
  socket.send({ a: "hs", id: null, protocol: 1, protocolMinor: 2 });
  await socket.next("hs", (f) => f.a === "hs");
  socket.send({ a: "s", c: "TripPlans", d: tripKey });
  const snapshot = must((await socket.next("subscribe", (f) => f.a === "s")).data);
  let seq = 0;
  return {
    ...socket,
    id: must(init.id),
    version: snapshot.v,
    trip: snapshot.data,
    /** Sends an op and waits for the server's ack or refusal of it. */
    submit(v: number, op: object[]): Promise<Frame> {
      const mine = ++seq;
      socket.send({ a: "op", c: "TripPlans", d: tripKey, v, seq: mine, x: {}, op });
      return socket.next(
        "ack",
        (f) => f.a === "op" && f.seq === mine && (f.src === init.id || f.error !== undefined),
      );
    },
  };
}

/** Fetches, prints the status and shape of the answer, and returns both. */
async function observe(what: string, path: string, cookie?: string) {
  const response = await request(path, cookie);
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const shape = body === undefined ? "not JSON" : shapeOf(body);
  console.log(`${what}: HTTP ${String(response.status)} ${shape}`);
  return { status: response.status, body: body as Record<string, unknown> | undefined };
}

const defaultList = (trip: TripPlan) => must(findPlacesToVisitSection(trip)).index;

const noteBlock = (id: number, value: string): NoteBlock => ({
  id,
  type: "note",
  text: { ops: [{ insert: `${value}\n` }] },
  addedBy: { type: "user", userId: must(session).user.id },
  attachments: [],
});

const insertNote = (trip: TripPlan, id: number) => [
  {
    p: ["itinerary", "sections", defaultList(trip), "blocks", 0],
    li: noteBlock(id, `n${String(id)}`),
  },
];

const noteIds = async () => {
  const trip = await must(session).ctx.rest.getTrip(tripKey);
  return must(trip.itinerary.sections[defaultList(trip)]).blocks.map((block) => block.id);
};

/**
 * Opens a signed-out socket on `key` and sends a write of note `id`, waiting a while for each
 * answer, which may never come.
 */
async function strangerWrites(
  kind: string,
  key: string,
  owner: { version: number; trip: TripPlan },
  id: number,
) {
  const stranger = openSocket(null, key);
  const ask = async (frame: object | undefined, answers: (f: Frame) => boolean) => {
    const from = frame === undefined ? 0 : stranger.frames.length;
    if (frame !== undefined && stranger.ws.readyState === WebSocket.OPEN) stranger.send(frame);
    for (let waited = 0; waited < 5_000; waited += 25) {
      const found = stranger.frames.slice(from).find(answers);
      if (found || stranger.ws.readyState === WebSocket.CLOSED) return found;
      await sleep(25);
    }
    return undefined;
  };
  await ask(undefined, (f) => f.a === "init");
  await ask({ a: "hs", id: null, protocol: 1, protocolMinor: 2 }, (f) => f.a === "hs");
  const subscribed = await ask({ a: "s", c: "TripPlans", d: key }, (f) => f.a === "s");
  const ack = await ask(
    {
      a: "op",
      c: "TripPlans",
      d: key,
      v: owner.version,
      seq: 1,
      x: {},
      op: insertNote(owner.trip, id),
    },
    (f) => f.a === "op" || f.error !== undefined,
  );
  const taken = ack !== undefined && ack.error === undefined && ack.a === "op";
  console.log(
    `Signed out, socket by ${kind} key: subscribe ${subscribed?.data ? "gave a trip" : "gave no trip"}, ` +
      `write ${taken ? "acknowledged" : "not acknowledged"}`,
  );
  // Turned away for asking too much, which says nothing about what the key may do
  const limited = stranger.frames.some((f) => f.code === 4001);
  if (limited) console.log(`Signed out, socket by ${kind} key: rate limited`);
  return { taken, limited, snapshot: subscribed?.data };
}

describe("Protocol facts the fake server relies on (live)", () => {
  beforeAll(async () => {
    session = await openLiveSession();
    tripKey = await session.createTrip({
      label: "protocol",
      destination: "Lisbon",
      start: "2099-08-01",
      end: "2099-08-02",
    });
  });

  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    await session?.close();
  });

  it("wraps a REST answer in {success, ...} with no `payload` key", async () => {
    const response = await request("/api/user");
    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body["success"]).toBe(true);
    // Key names only: the body holds the account's email address
    expect(Object.keys(body)).toContain("user");
    expect(Object.keys(body)).not.toContain("payload");
  });

  it("answers GET /api/user with a made-up cookie as a success with no user", async () => {
    const { status, body } = await observe("Bad cookie, /api/user", "/api/user", BAD_COOKIE);
    expect(status).toBe(200);
    expect(body?.["success"]).toBe(true);
    // Not the value: were the cookie somehow accepted, it would be an account
    expect(body?.["user"] === null).toBe(true);
  });

  it("refuses the trip list to a made-up cookie with 200 {success: false, error}", async () => {
    const { status, body } = await observe(
      "Bad cookie, trip list",
      "/api/tripPlans/home",
      BAD_COOKIE,
    );
    expect(status).toBe(200);
    expect(body?.["success"]).toBe(false);
    expect(typeof body?.["error"]).toBe("string");
  });

  // If this fails, an expired cookie passes the client's sign-in check
  it("does not count a bad cookie as signed in", async () => {
    const stranger = new RestClient({ ...must(session).ctx.config, cookieHeader: BAD_COOKIE });
    await expect(stranger.getUser().then(() => "signed in")).rejects.toThrow(/session/i);
  });

  it("accepts a made-up cookie at the WebSocket upgrade", async () => {
    const socket = openSocket(BAD_COOKIE);
    const status = await new Promise((resolve) => {
      socket.ws.on("unexpected-response", (_request, response) => {
        resolve(response.statusCode);
      });
      socket.ws.on("open", () => {
        resolve("accepted");
      });
    });
    expect(status).toBe("accepted");

    // Only recorded, not asserted: one run got the whole trip back
    const wait = async (done: () => boolean) => {
      for (let waited = 0; waited < 3_000 && !done(); waited += 25) await sleep(25);
    };
    await wait(() => socket.frames.some((f) => f.a === "init"));
    if (socket.frames.some((f) => f.a === "init")) {
      socket.send({ a: "hs", id: null, protocol: 1, protocolMinor: 2 });
      await wait(() => socket.frames.some((f) => f.a === "hs"));
    }
    const before = socket.frames.length;
    if (socket.ws.readyState === WebSocket.OPEN) {
      socket.send({ a: "s", c: "TripPlans", d: tripKey });
    }
    await wait(() => socket.frames.length > before);
    const replies = socket.frames.slice(before).map((frame) => shapeOf(frame));
    console.log(`Bad cookie, subscribe to our trip: ${replies.join(", ") || "no reply"}`);
  });

  it("refuses an unknown trip with 200 {success: false, error}", async () => {
    const path = "/api/tripPlans/mcpnosuchtripkey?clientSchemaVersion=2";
    const { status, body } = await observe("Unknown trip", path);
    expect(status).toBe(200);
    expect(body?.["success"]).toBe(false);
    expect(typeof body?.["error"]).toBe("string");
    expect(Boolean(body?.["tripPlan"])).toBe(false);
  });

  it("creates a trip with two default lists, a section per day, an empty budget and journal", async () => {
    await readBack(
      () => must(session).ctx.rest.getTrip(tripKey),
      (trip) => {
        // Headings of a new trip are Wanderlog's own, so safe to log
        const layout = trip.itinerary.sections.map((s) => `${s.type}/${s.mode}/"${s.heading}"`);
        console.log(`New trip sections: ${layout.join(", ")}`);
        const defaultLists = trip.itinerary.sections.filter(
          (s) =>
            s.type === "normal" &&
            s.mode === "placeList" &&
            (s.heading === "" || s.heading === "Places to visit"),
        );
        expect(defaultLists).toHaveLength(2);
        expect(must(defaultLists[1]).heading).toBe("");
        const days = trip.itinerary.sections.filter((s) => s.mode === "dayPlan").map((s) => s.date);
        expect(days).toEqual(["2099-08-01", "2099-08-02"]);
        expect(trip.itinerary.budget?.expenses).toEqual([]);
        expect(trip.itinerary.journal?.stops).toEqual([]);
        expect(trip.placeCount).toBe(0);
        // The leftover cleanup depends on this date
        expect(Math.abs(Date.now() - Date.parse(trip.createdAt))).toBeLessThan(60 * 60 * 1000);
      },
    );
  });

  it("sends a snapshot on subscribe and acks an op without echoing it", async () => {
    const socket = await subscribe();
    expect(socket.trip.key).toBe(tripKey);
    expect(socket.version).toBeGreaterThanOrEqual(1);

    const ack = await socket.submit(socket.version, insertNote(socket.trip, 101));
    expect(ack.error).toBeUndefined();
    expect(ack).toMatchObject({ a: "op", v: socket.version, seq: 1, src: socket.id });
    expect(ack).not.toHaveProperty("op");
  });

  it("transforms a stale op and resends the missed one, even though it was broadcast", async () => {
    const first = await subscribe();
    const second = await subscribe();
    const v = first.version;
    // The note from the test above, which a lagging read may not show yet
    const before = await readBack(noteIds, (ids) => {
      expect(ids).toContain(101);
    });

    await first.submit(v, insertNote(first.trip, 201));
    const theirs = (f: Frame) => f.a === "op" && f.src === first.id && f.v === v;
    await second.next("broadcast", theirs);

    const ack = await second.submit(v, insertNote(second.trip, 202));
    expect(ack.error).toBeUndefined();
    expect(ack.v).toBe(v + 1);
    expect(second.frames.filter(theirs)).toHaveLength(2);
    // Both inserted at index 0: the later one lands first
    await readBack(noteIds, (ids) => {
      expect(ids).toEqual([202, 201, ...before]);
    });
  });

  it("refuses an op from a version in the future", async () => {
    const socket = await subscribe();
    const reply = await socket.submit(socket.version + 100, insertNote(socket.trip, 301));
    expect(JSON.stringify(reply.error)).toContain("ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT");
    // Seen on the same read as a later edit, so a lagging copy cannot hide it
    await socket.submit(socket.version, insertNote(socket.trip, 302));
    await readBack(noteIds, (ids) => {
      expect(ids).toContain(302);
      expect(ids).not.toContain(301);
    });
  });

  it("refuses a list move from an index that is not there", async () => {
    const socket = await subscribe();
    const path = ["itinerary", "sections", defaultList(socket.trip), "blocks", 99];
    const reply = await socket.submit(socket.version, [{ p: path, lm: 0 }]);
    expect(JSON.stringify(reply.error)).toContain("ERR_OT_OP_NOT_APPLIED");
  });

  // The fake refuses this on purpose, to catch client bugs
  it.skipIf(FAKE)("accepts a wrong `od` without complaint", async () => {
    const socket = await subscribe();
    await socket.submit(socket.version, insertNote(socket.trip, 401));
    const path = ["itinerary", "sections", defaultList(socket.trip), "blocks", 0, "text"];
    const reply = await socket.submit(socket.version + 1, [
      {
        p: path,
        od: { ops: [{ insert: "not what is there\n" }] },
        oi: { ops: [{ insert: "x\n" }] },
      },
    ]);
    expect(reply.error).toBeUndefined();
    await readBack(
      () => must(session).ctx.rest.getTrip(tripKey),
      (trip) => {
        const list = must(trip.itinerary.sections[defaultList(trip)]);
        const note = list.blocks.find((b) => b.id === 401);
        expect((note as NoteBlock).text).toEqual({ ops: [{ insert: "x\n" }] });
      },
    );
  });

  // Only recorded, not asserted: whether Wanderlog answers ShareDB's fetch is what we want to
  // learn. The client copes with no answer. Shapes and counts only: logs are public.
  it("reports how it answers a fetch, with and without a version", async () => {
    const socket = await subscribe();
    const from = socket.version;
    await socket.submit(from, insertNote(socket.trip, 601));
    await socket.submit(from + 1, insertNote(socket.trip, 602));

    const ask = async (what: string, frame: object) => {
      const before = socket.frames.length;
      const replies = () => socket.frames.slice(before);
      const done = (f: Frame) => f.a === "f" || f.error !== undefined || f.a === undefined;
      const started = performance.now();
      socket.send({ a: "f", c: "TripPlans", d: tripKey, ...frame });
      while (!replies().some(done) && performance.now() - started < 10_000) await sleep(5);
      const ms = Math.round(performance.now() - started);
      // Anything that trails the answer
      await sleep(1_000);
      const open = socket.ws.readyState === WebSocket.OPEN;
      console.log(
        `Fetch ${what}: ${replies().some(done) ? `answered in ${String(ms)} ms` : "no answer in 10 s"}, socket ${open ? "open" : "closed"}, ${String(replies().length)} frame(s)`,
      );
      for (const reply of replies()) {
        const bytes = JSON.stringify(reply).length;
        const ops = Array.isArray(reply.op) ? ` with ${String(reply.op.length)} op(s)` : "";
        // Which versions, and whether an op is named as ours, but neither id
        const which =
          reply.a === "op"
            ? ` v=from+${String(must(reply.v) - from)} src ${reply.src === socket.id ? "ours" : typeof reply.src} seq ${String(reply.seq)}${ops}`
            : "";
        console.log(`  ${shapeOf(reply)}${which} (${String(bytes)} bytes)`);
      }
    };

    await ask("with v", { v: from });
    await ask("with the current v", { v: from + 2 });
    await ask("without v", {});
  });

  // The client applies this form too (src/ot/apply.ts)
  it("sends a transformed rich-text op to the other client as {ops}", async () => {
    const setup = await subscribe();
    await setup.submit(setup.version, insertNote(setup.trip, 501));
    const first = await subscribe();
    const second = await subscribe();
    const v = first.version;
    const path = ["itinerary", "sections", defaultList(first.trip), "blocks", 0, "text"];
    const type = (value: string) => [{ p: path, t: "rich-text", o: [{ insert: value }] }];

    expect((await first.submit(v, type("A"))).error).toBeUndefined();
    // Still at version v, so the server has to transform this one
    expect((await second.submit(v, type("B"))).error).toBeUndefined();
    const received = await first.next("broadcast", (f) => f.a === "op" && f.src === second.id);

    const { o } = must(received.op)[0] as { o: unknown };
    expect(Array.isArray((o as { ops?: unknown } | undefined)?.ops)).toBe(true);
  });

  describe("after add_place", () => {
    beforeAll(async () => {
      const added = await addPlace(must(session).ctx, {
        trip_key: tripKey,
        place: "Castelo de São Jorge",
        day: "day 1",
        note: "Bring water",
      });
      if (added.isError) throw new Error(`add_place failed: ${must(added.content[0]).text}`);
    });

    const blockIn = (trip: TripPlan) =>
      must(trip.itinerary.sections.flatMap((s) => s.blocks).find(isPlaceBlock));
    const addedPlace = async () => {
      const trip = await readBack(
        () => must(session).ctx.rest.getTrip(tripKey),
        (read) => {
          blockIn(read);
        },
      );
      return { trip, block: blockIn(trip) };
    };

    it("updates placeCount itself", async () => {
      const { trip } = await addedPlace();
      expect(trip.placeCount).toBe(1);
    });

    // Known bug: our op does not carry placeCount and the cache never derives it, so it stays 0
    it.fails("keeps our cached placeCount in step", async () => {
      // Time for the server to tell us, if it ever does
      await sleep(3_000);
      const cached = await must(session).ctx.tripCache.get(tripKey);
      expect(cached.placeCount).toBe(1);
    });

    it("stores the note with one newline", async () => {
      const { block } = await addedPlace();
      const stored = block.text?.ops?.map((op) => (typeof op.insert === "string" ? op.insert : ""));
      expect(stored?.join("")).toBe("Bring water\n");
    });
  });

  // get_trip_url calls this key's link view-only. Someone signed in to another account is not
  // covered: only a signed-out stranger is tried. Comparisons are booleans, so that a failure
  // cannot print a key into a public log
  it("gives a new trip a view key that a stranger cannot write with", async () => {
    const owner = await subscribe();
    const { editKey, viewKey } = owner.trip;
    expect(typeof editKey === "string" && editKey !== "").toBe(true);
    expect(typeof viewKey === "string" && viewKey !== "").toBe(true);
    const edit = must(editKey);
    const view = must(viewKey);
    expect(view === edit || view === tripKey || view === owner.trip.suggestKey).toBe(false);
    /** Whether an answer names a key that writes. */
    const leaks = (answer: unknown) => {
      const text = JSON.stringify(answer ?? null);
      return text.includes(tripKey) || text.includes(edit);
    };

    const { config } = must(session).ctx;
    const read = await fetch(`${config.baseUrl}/api/tripPlans/${view}?clientSchemaVersion=2`, {
      headers: { Origin: config.baseUrl, "User-Agent": config.userAgent },
    }).catch(() => {
      // The error can quote the address
      throw new Error("the signed-out read got no answer");
    });
    const text = await read.text();
    let body: { tripPlan?: unknown } | undefined;
    try {
      body = JSON.parse(text) as { tripPlan?: unknown };
    } catch {
      body = undefined;
    }
    console.log(
      `Signed out, read by view key: HTTP ${String(read.status)} ` +
        `${body === undefined ? "not JSON" : shapeOf(body)}; names a key that writes: ${String(leaks(text))}`,
    );
    expect(typeof body?.tripPlan === "object" && body.tripPlan !== null).toBe(true);
    expect(leaks(text)).toBe(false);

    const byView = await strangerWrites("view", view, owner, 9_101);
    expect(leaks(byView.snapshot)).toBe(false);
    expect(byView.taken).toBe(false);
    // The control: the same socket and write with the key that does edit
    const byEdit = await strangerWrites("edit", edit, owner, 9_102);
    console.log(
      byView.limited || byEdit.limited
        ? "View key not proven view-only: a signed-out socket was rate limited"
        : byEdit.taken
          ? "View key proven view-only for a signed-out stranger: the edit key's write was taken"
          : "View key not proven view-only: a signed-out write was refused with the edit key too",
    );

    // The owner's write marks a point by which the strangers' would have shown
    const own = await subscribe();
    const reply = await own.submit(own.version, insertNote(own.trip, 9_103));
    expect(reply.error).toBeUndefined();
    const idsIn = (trip: TripPlan) =>
      must(trip.itinerary.sections[defaultList(trip)]).blocks.map((block) => block.id);
    const after = await readBack(
      async () => (await subscribe()).trip,
      (trip) => {
        expect(idsIn(trip)).toContain(9_103);
        if (byEdit.taken) expect(idsIn(trip)).toContain(9_102);
      },
    );
    expect(idsIn(after)).not.toContain(9_101);
  });
});
