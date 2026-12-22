import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { findPlacesToVisitSection } from "../../src/tools/shared.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { isPlaceBlock, type NoteBlock, type TripPlan } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";

/**
 * The facts about wanderlog.com that tests/support/fake-wanderlog.ts is built on. A failure
 * here means the fake, AGENTS.md and possibly the client are wrong about the real service.
 * The rate-limit frame is not checked: provoking it would mean hammering the service.
 */
const FAKE = process.env.WANDERLOG_FAKE === "1";
const BAD_COOKIE = "connect.sid=s%3Anot-a-real-session.invalid";

type Frame = {
  a?: string;
  id?: string;
  v?: number;
  seq?: number;
  src?: string;
  op?: unknown[];
  error?: unknown;
  data?: { v: number; data: TripPlan };
};

let session: LiveSession;
let tripKey: string;
const sockets: WebSocket[] = [];

function request(path: string, cookie?: string): Promise<Response> {
  const { config } = session.ctx;
  return fetch(`${config.baseUrl}${path}`, {
    headers: {
      Cookie: cookie ?? config.cookieHeader,
      Origin: config.baseUrl,
      "User-Agent": config.userAgent,
    },
  });
}

/** A raw socket, to see exactly what the server says. It can only reach our own trip. */
function openSocket(cookie?: string) {
  session.assertOwned(tripKey);
  const { config } = session.ctx;
  const ws = new WebSocket(
    `${config.wsBaseUrl}/api/tripPlans/wsOverall/${tripKey}?clientSchemaVersion=2`,
    {
      headers: {
        Cookie: cookie ?? config.cookieHeader,
        Origin: config.baseUrl,
        "User-Agent": config.userAgent,
      },
    },
  );
  sockets.push(ws);
  const frames: Frame[] = [];
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
  ws.on("error", () => {});
  return {
    ws,
    frames,
    send: (frame: object) => ws.send(JSON.stringify(frame)),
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
  const snapshot = (await socket.next("subscribe", (f) => f.a === "s")).data!;
  let seq = 0;
  return {
    ...socket,
    id: init.id!,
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

const defaultList = (trip: TripPlan) => findPlacesToVisitSection(trip)!.index;

const noteBlock = (id: number, value: string): NoteBlock => ({
  id,
  type: "note",
  text: { ops: [{ insert: `${value}\n` }] },
  addedBy: { type: "user", userId: session.user.id },
  attachments: [],
});

const insertNote = (trip: TripPlan, id: number) => [
  { p: ["itinerary", "sections", defaultList(trip), "blocks", 0], li: noteBlock(id, `n${id}`) },
];

const noteIds = async () => {
  const trip = await session.ctx.rest.getTrip(tripKey);
  return trip.itinerary.sections[defaultList(trip)]!.blocks.map((block) => block.id);
};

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
    expect(body.success).toBe(true);
    // Key names only: the body holds the account's email address
    expect(Object.keys(body)).toContain("user");
    expect(Object.keys(body)).not.toContain("payload");
  });

  it("answers 401 to a bad cookie, over REST and on the WebSocket upgrade", async () => {
    expect((await request("/api/user", BAD_COOKIE)).status).toBe(401);

    const { ws } = openSocket(BAD_COOKIE);
    const status = await new Promise((resolve) => {
      ws.on("unexpected-response", (_request, response) => resolve(response.statusCode));
      ws.on("open", () => resolve("accepted"));
    });
    expect(status).toBe(401);
  });

  it("answers 404 to an unknown trip", async () => {
    const response = await request("/api/tripPlans/mcpnosuchtripkey?clientSchemaVersion=2");
    expect(response.status).toBe(404);
  });

  it("creates a trip with one default list, a section per day, an empty budget and journal", async () => {
    const trip = await session.ctx.rest.getTrip(tripKey);
    const defaultLists = trip.itinerary.sections.filter(
      (s) =>
        s.type === "normal" &&
        s.mode === "placeList" &&
        (s.heading === "" || s.heading === "Places to visit"),
    );
    expect(defaultLists).toHaveLength(1);
    const days = trip.itinerary.sections.filter((s) => s.mode === "dayPlan").map((s) => s.date);
    expect(days).toEqual(["2099-08-01", "2099-08-02"]);
    expect(trip.itinerary.budget?.expenses).toEqual([]);
    expect(trip.itinerary.journal?.stops).toEqual([]);
    expect(trip.placeCount).toBe(0);
    // The leftover cleanup depends on this date
    expect(Math.abs(Date.now() - Date.parse(trip.createdAt))).toBeLessThan(60 * 60 * 1000);
  });

  it("drops an `hs` sent before `init`", async () => {
    const socket = openSocket();
    const hs = { a: "hs", id: null, protocol: 1, protocolMinor: 2 };
    socket.ws.on("open", () => socket.send(hs));
    await socket.next("init", (f) => f.a === "init");
    await sleep(3_000);
    expect(socket.frames.filter((f) => f.a === "hs")).toEqual([]);

    socket.send(hs);
    await expect(socket.next("hs", (f) => f.a === "hs")).resolves.toBeDefined();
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
    const before = await noteIds();

    await first.submit(v, insertNote(first.trip, 201));
    const theirs = (f: Frame) => f.a === "op" && f.src === first.id && f.v === v;
    await second.next("broadcast", theirs);

    const ack = await second.submit(v, insertNote(second.trip, 202));
    expect(ack.error).toBeUndefined();
    expect(ack.v).toBe(v + 1);
    expect(second.frames.filter(theirs)).toHaveLength(2);
    // Both inserted at index 0: the later one lands first
    expect(await noteIds()).toEqual([202, 201, ...before]);
  });

  it("refuses an op from a version in the future", async () => {
    const socket = await subscribe();
    const reply = await socket.submit(socket.version + 100, insertNote(socket.trip, 301));
    expect(JSON.stringify(reply.error)).toContain("ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT");
    expect(await noteIds()).not.toContain(301);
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
    const trip = await session.ctx.rest.getTrip(tripKey);
    const note = trip.itinerary.sections[defaultList(trip)]!.blocks.find((b) => b.id === 401);
    expect((note as NoteBlock).text).toEqual({ ops: [{ insert: "x\n" }] });
  });

  // The client only applies the bare-array form (src/ot/apply.ts), so which one arrives matters
  it("reports the shape of a transformed rich-text op sent to the other client", async () => {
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

    const { o } = received.op![0] as { o: unknown };
    const shape = Array.isArray(o)
      ? "bare delta array"
      : Array.isArray((o as { ops?: unknown } | undefined)?.ops)
        ? "{ops: [...]}"
        : "something else";
    console.log(`Transformed rich-text op reaches the other client as: ${shape}`);
    expect(["bare delta array", "{ops: [...]}"]).toContain(shape);
  });

  describe("after add_place", () => {
    beforeAll(async () => {
      const added = await addPlace(session.ctx, {
        trip_key: tripKey,
        place: "Castelo de São Jorge",
        day: "day 1",
        note: "Bring water",
      });
      if (added.isError) throw new Error(`add_place failed: ${added.content[0]!.text}`);
    });

    const addedPlace = async () => {
      const trip = await session.ctx.rest.getTrip(tripKey);
      const block = trip.itinerary.sections.flatMap((s) => s.blocks).find(isPlaceBlock)!;
      return { trip, block };
    };

    it("leaves placeCount alone", async () => {
      expect((await addedPlace()).trip.placeCount).toBe(0);
    });

    // Known bug: there should be one newline. Update this to "Bring water\n" with the fix
    it("stores the note with a doubled newline", async () => {
      const { block } = await addedPlace();
      const stored = block.text?.ops?.map((op) => (typeof op.insert === "string" ? op.insert : ""));
      expect(stored?.join("")).toBe("Bring water\n\n");
    });
  });
});
