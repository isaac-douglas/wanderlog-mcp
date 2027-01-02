// What a write tool says, and what ends up in the trip, when the service misbehaves.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LAG_WAITS_MS,
  startWorld,
  until,
  realSetTimeout,
  skipLagWaits,
} from "../../support/harness.ts";
import type { FetchMode } from "../../support/fake-wanderlog.ts";
import { must } from "../../support/must.ts";
import {
  addedNote,
  blocksOf,
  CATALOG,
  KEY,
  lisbonTrip,
  newPlaceBlock,
  noteBlock,
  placeBlock,
  S,
} from "../../support/trips.ts";
import { requestSignal } from "../../../src/cancellation.ts";
import { WanderlogError } from "../../../src/errors.ts";
import { submitOp } from "../../../src/tools/shared.ts";
import { ShareDBClient } from "../../../src/transport/sharedb.ts";
import type { Block, TripPlan } from "../../../src/types.ts";

beforeEach(skipLagWaits);

const trip_key = KEY;
const untouched = lisbonTrip();

async function world() {
  const w = await startWorld(lisbonTrip());
  w.fake.places = CATALOG;
  // Warm, so that what a test injects meets the write and not the first subscribe
  await w.call("wanderlog_get_trip", { trip_key });
  return w;
}

type W = Awaited<ReturnType<typeof world>>;

const addNote = (w: W) => w.call("wanderlog_add_note", { trip_key, text: "Ours", day: "day 2" });
const added = { isError: false, text: 'Added note "Ours" to day 2026-05-04 in "Lisbon Getaway".' };
const look =
  "\n\nLook at the trip with wanderlog_get_trip before trying again, so the change is not made twice.";
const unconfirmed = {
  isError: true,
  text: `Could not confirm that Wanderlog saved this change.${look}`,
};
const notSaved = {
  isError: true,
  text: "Wanderlog did not save this change.\n\nIt is safe to try again.",
};
const twice = {
  isError: true,
  text: "Wanderlog seems to have saved this change twice.\n\nCheck the trip with wanderlog_get_trip and remove the extra copy.",
};

const ourNote = (t: TripPlan) => void blocksOf(t, S.day2).push(addedNote("Ours"));
const theirNote = (section: number) => [
  { p: ["itinerary", "sections", section, "blocks", 0], li: noteBlock(900, "Theirs\n") },
];
const withTheirs = (section: number) => (t: TripPlan) =>
  void blocksOf(t, section).unshift(noteBlock(900, "Theirs\n"));

/** Another editor commits something we have not been told of, so our write races it. */
const unheard = (w: W, section: number = S.food) => {
  w.fake.editAsOtherClient(KEY, theirNote(section), 0);
};

/** Shortens the fetch timeout, and lets the test fire the ack timeout itself. */
function holdTimeouts(): { expire: () => void } {
  let fire: (() => void) | undefined;
  // Extra arguments are passed on: fetch's own timers depend on them
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (fn: () => void, ms?: number, ...args: []) => {
      if (ms === 10_000) fire ??= fn;
      const wait = ms === 3_000 ? 20 : LAG_WAITS_MS.includes(ms ?? 0) ? 0 : ms;
      return realSetTimeout(fn, wait, ...args);
    },
  );
  return {
    expire: () => {
      must(fire)();
    },
  };
}

describe("an ordinary write", () => {
  it("is checked against the op log alone: one fetch, no new snapshot", async () => {
    const w = await world();

    expect(await addNote(w)).toEqual(added);

    expect([w.fake.fetchCount, w.fake.subscribeCount, w.fake.ops.length]).toEqual([1, 1, 1]);
  });
});

describe("an earlier write stored again, late", () => {
  it("is not taken for a second copy of the one being checked", async () => {
    const w = await world();
    await addNote(w);
    const first = must(w.ctx.pool.get(KEY).lastSent);
    // On the prototype, as the trip may be read again over another connection
    const prototype = ShareDBClient.prototype as unknown as Pick<ShareDBClient, "fetchLog">;
    const { fetchLog } = prototype as {
      fetchLog: (this: unknown, from: number) => ReturnType<ShareDBClient["fetchLog"]>;
    };
    vi.spyOn(prototype, "fetchLog").mockImplementation(async function (this: ShareDBClient, from) {
      const log = await fetchLog.call(this, from);
      if (!Array.isArray(log)) return log;
      return [...log, { v: from + 1, src: first.src, seq: first.seq, op: [] }];
    });

    expect(await addNote(w)).toEqual(added);
  });
});

describe("a throttled fetch", () => {
  it("is asked again, and the write neither fails nor goes twice", async () => {
    const w = await world();
    const waits = skipThrottleWaits();
    w.fake.rateLimitNextFetches(1);

    expect(await addNote(w)).toEqual(added);

    expect(waits).toEqual([2_000]);
    expect([w.fake.fetchCount, w.fake.subscribeCount, w.fake.ops.length]).toEqual([2, 1, 1]);
  });

  it("leaves the ack to be trusted when it stays throttled, this once", async () => {
    const w = await world();
    const waits = skipThrottleWaits();
    w.fake.rateLimitNextFetches(3);

    expect(await addNote(w)).toEqual(added);
    expect(waits).toEqual([2_000, 4_000]);
    expect([w.fake.fetchCount, w.fake.subscribeCount, w.fake.ops.length]).toEqual([3, 1, 1]);

    expect(await addNote(w)).toEqual(added);
    expect(w.fake.fetchCount).toBe(4);
  });

  it("waits out a throttle on the read that follows a write it could not check", async () => {
    const w = await world();
    const waits = skipThrottleWaits();
    w.fake.fetchMode = "error";
    w.fake.rateLimitNextSubscribes();

    expect(await addNote(w)).toEqual(added);

    expect(waits).toEqual([2_000]);
    expect(w.fake.ops).toHaveLength(1);
  });

  it("is asked again after trouble, so a lost write is still sent again", async () => {
    const w = await world();
    skipThrottleWaits();
    w.fake.dropOnNextOp({ applied: false });
    w.fake.rateLimitNextFetches(1);

    expect(await addNote(w)).toEqual(added);

    w.expectTrip(untouched, ourNote);
    expect(w.fake.ops).toHaveLength(2);
  });
});

describe("a write the server answers wrongly", () => {
  it("is made again though its request was given up once it had gone out", async () => {
    const w = await world();
    w.fake.dropOnNextOp({ applied: false });
    const call = new AbortController();

    const write = requestSignal.run(call.signal, () =>
      submitOp(w.ctx, KEY, (_entry, submit) => submit(theirNote(S.day2))),
    );
    await until(() => w.fake.ops.length === 1);
    call.abort();

    await write;
    expect(w.fake.ops).toHaveLength(2);
  });

  it("is made again when an ack hid its loss and another editor was writing", async () => {
    const w = await world();
    unheard(w);
    w.fake.loseNextOp("snapshot");

    expect(await addNote(w)).toEqual(added);

    w.expectTrip(untouched, (t) => {
      withTheirs(S.food)(t);
      ourNote(t);
    });
    expect(w.fake.ops.map((op) => op.seq)).toEqual([1, 1]);
    await w.expectInSync(KEY);
  });

  // The log says nothing, so the trip is read, and it lacks what the ack promised
  it("does not call an acked write saved when the log is unreadable and the trip lacks it", async () => {
    const w = await world();
    w.fake.fetchMode = "error";
    w.fake.loseNextOp();

    expect(await addNote(w)).toEqual(unconfirmed);

    expect(w.fake.ops).toHaveLength(1);
  });

  // Known limit: the log has it, nobody else was writing, and only reading the whole trip
  // after every write would show that the trip does not
  it.fails("notices a write lost from the trip but not from the log", async () => {
    const w = await world();
    w.fake.loseNextOp("snapshot");

    await addNote(w);

    w.expectTrip(untouched, ourNote);
  });

  it("is given up on when its resend is lost as well, after one look for each", async () => {
    const w = await world();
    w.fake.loseNextOp();
    w.fake.loseNextOp();
    const refresh = vi.spyOn(w.ctx.tripCache, "refresh");

    expect(await addNote(w)).toEqual(notSaved);

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(w.fake.ops).toHaveLength(2);
  });

  it("is reported as rejected, and worth a look, when there is no log to read", async () => {
    const w = await world();
    w.fake.fetchMode = "error";
    w.fake.rejectNextOp();

    expect(await addNote(w)).toEqual({
      isError: true,
      text: "Wanderlog rejected the edit (ERR_OT_OP_NOT_APPLIED)\n\nCheck the trip with wanderlog_get_trip before trying again, in case the change was made all the same.",
    });
  });

  it("is not made again when only the log lost it", async () => {
    const w = await world();
    w.fake.loseNextOp("log");

    expect(await addNote(w)).toEqual(added);

    w.expectTrip(untouched, ourNote);
    expect(w.fake.ops).toHaveLength(1);
  });

  it.each<[string, (w: W) => void]>([
    [
      "the log has it twice",
      (w) => {
        w.fake.storeNextOpTwice({ inLog: true });
      },
    ],
    [
      "the trip has it twice and another editor was writing",
      (w) => {
        unheard(w);
        w.fake.storeNextOpTwice();
      },
    ],
  ])("says so when %s", async (_case, arrange) => {
    const w = await world();
    arrange(w);

    expect(await addNote(w)).toEqual(twice);
  });

  it("claims nothing when a lost write is followed by another editor's", async () => {
    const w = await world();
    unheard(w);
    w.fake.loseNextOp("snapshot");
    const real = w.ctx.tripCache.refresh.bind(w.ctx.tripCache);
    vi.spyOn(w.ctx.tripCache, "refresh").mockImplementation((key, entry) => {
      unheard(w, S.sights);
      return real(key, entry);
    });

    expect(await addNote(w)).toEqual(unconfirmed);

    expect(w.fake.ops).toHaveLength(1);
  });

  // Nothing was ever acked, so no read can prove that neither send will yet show up
  it("gives up after sending twice, without saying which way it went", async () => {
    const w = await world();
    w.fake.dropOnNextOp({ applied: false });
    w.fake.dropOnNextOp({ applied: false });

    expect(await addNote(w)).toEqual(unconfirmed);

    expect(w.fake.ops).toHaveLength(2);
    w.expectTrip(untouched);
  });

  it("does not send again when what it would change has changed", async () => {
    const w = await world();
    w.fake.editAsOtherClient(
      KEY,
      [{ p: ["itinerary", "sections", S.places, "blocks", 2], li: noteBlock(900, "Theirs\n") }],
      0,
    );
    w.fake.dropOnNextOp({ applied: false });

    expect(
      await w.call("wanderlog_reorder_places", {
        trip_key,
        place_ref: "Aquarium",
        section: "Places to visit",
        position: 1,
      }),
    ).toEqual(unconfirmed);

    expect(w.fake.ops).toHaveLength(1);
  });

  // A rejection is Wanderlog's own word, so it is passed on, with advice to look
  it("repeats a rejection when what it would change has changed", async () => {
    const w = await world();
    w.fake.editAsOtherClient(
      KEY,
      [{ p: ["itinerary", "sections", S.places, "blocks", 2], li: noteBlock(900, "Theirs\n") }],
      0,
    );
    w.fake.rejectNextOp("Nope");

    const result = await w.call("wanderlog_reorder_places", {
      trip_key,
      place_ref: "Aquarium",
      section: "Places to visit",
      position: 1,
    });

    expect(result).toEqual({
      isError: true,
      text: "Wanderlog rejected the edit (ERR_OT_OP_NOT_APPLIED)\n\nCheck the trip with wanderlog_get_trip before trying again, in case the change was made all the same.",
    });
    expect(w.fake.ops).toHaveLength(1);
  });

  it("claims nothing when the very field was changed by someone else", async () => {
    const w = await world();
    w.fake.editAsOtherClient(
      KEY,
      [{ p: ["itinerary", "sections", S.day2, "heading"], od: "", oi: "Theirs" }],
      0,
    );
    w.fake.dropOnNextOp({ applied: false });

    expect(
      await w.call("wanderlog_rename_day", { trip_key, day: "day 2", heading: "Ours" }),
    ).toEqual(unconfirmed);

    expect(w.fake.ops).toHaveLength(1);
  });

  it("claims nothing when the trip cannot be read after a cut connection", async () => {
    const w = await world();
    vi.spyOn(w.ctx.tripCache, "refresh").mockRejectedValue(new Error("socket details"));
    w.fake.dropOnNextOp({ applied: false });

    expect(await addNote(w)).toEqual(unconfirmed);
  });

  it("repeats a rejection that stands after a second try among other writers", async () => {
    const w = await world();
    unheard(w);
    w.fake.rejectNextOp("Nope");
    w.fake.rejectNextOp("Nope");

    expect(await addNote(w)).toEqual({
      isError: true,
      text: "Wanderlog rejected the edit (ERR_OT_OP_NOT_APPLIED)\n\nCheck the trip with wanderlog_get_trip before trying again, in case the change was made all the same.",
    });

    expect(w.fake.ops).toHaveLength(2);
    w.expectTrip(untouched, withTheirs(S.food));
  });

  it("says only part was saved when a later step of the same call fails", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => undefined);
    w.fake.rejectNextOp("Nope");

    expect(
      await w.call("wanderlog_add_place", { trip_key, place: "market", day: "day 2", note: "x" }),
    ).toEqual({
      isError: true,
      text: "Only part of the change was saved: Wanderlog rejected the edit (ERR_OT_OP_NOT_APPLIED)\n\nCheck the trip with wanderlog_get_trip before trying again, so the saved part is not made twice.",
    });
    w.expectTrip(untouched, (t) => void blocksOf(t, S.day2).push(newPlaceBlock("Time Out Market")));
  });
});

describe("a server that does not answer the fetch", () => {
  const modes: FetchMode[] = ["silent", "error", "bare", "close", "snapshot"];

  it.each(modes)("never makes a good write fail (%s)", async (mode) => {
    // Elsewhere an answer or a close ends the wait, and a busy machine could lose to 20 ms
    if (mode === "silent") holdTimeouts();
    const w = await world();
    w.fake.fetchMode = mode;

    for (let i = 0; i < 4; i++) expect(await addNote(w)).toEqual(added);

    expect(w.fake.ops).toHaveLength(4);
    // Without a log each write is checked against a new snapshot. A closed socket says nothing
    // about the server, so there each write asks twice, and each ask costs its socket
    const [fetches, sockets] = mode === "close" ? [8, 8] : [1, 5];
    expect([w.fake.fetchCount, w.fake.subscribeCount]).toEqual([fetches, sockets]);
    expect(blocksOf(w.fake.trip(KEY), S.day2)).toHaveLength(4);
  });

  it.each(modes)("never makes a write of several steps fail (%s)", async (mode) => {
    // Elsewhere an answer or a close ends the wait, and a busy machine could lose to 20 ms
    if (mode === "silent") holdTimeouts();
    const w = await world();
    w.fake.fetchMode = mode;

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 2",
      note: "x",
      start_time: "10:00",
    });

    expect(result.isError, result.text).toBe(false);
    expect(w.fake.ops).toHaveLength(3);
    expect(must(blocksOf(w.fake.trip(KEY), S.day2)[0])).toMatchObject({ startTime: "10:00" });
  });

  // Two places to add to, each beside a named item: the second step looks for it again
  it.each(modes)("never makes a write to two places at a position fail (%s)", async (mode) => {
    if (mode === "silent") holdTimeouts();
    const w = await world();
    w.fake.fetchMode = mode;

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 1",
      section: "Places to visit",
      position: "first",
      display_name: "Ours",
      note: "x",
    });

    expect(result.isError, result.text).toBe(false);
    expect(w.fake.ops).toHaveLength(4);
    for (const section of [S.day1, S.places]) {
      expect(must(blocksOf(w.fake.trip(KEY), section)[0])).toMatchObject({
        place: { name: "Ours" },
      });
    }
  });

  it("is not asked again for a while after an answer that came too late", async () => {
    holdTimeouts();
    const w = await world();
    const release = w.fake.holdNextFetch();

    expect(await addNote(w)).toEqual(added);
    release();
    await w.fake.flush();
    for (let i = 0; i < 2; i++) expect(await addNote(w)).toEqual(added);

    expect(w.fake.fetchCount).toBe(1);

    // A busy machine can be slower to answer than the shortened timeout
    vi.restoreAllMocks();
    const later = performance.now() + 300_000;
    vi.spyOn(performance, "now").mockReturnValue(later);
    const reads = w.fake.subscribeCount;
    expect(await addNote(w)).toEqual(added);
    expect([w.fake.fetchCount, w.fake.subscribeCount]).toEqual([2, reads]);
  });

  it("still reads the trip after trouble, and reports what is there", async () => {
    const w = await world();
    w.fake.fetchMode = "error";
    unheard(w);

    expect(await addNote(w)).toEqual(added);

    expect(w.fake.subscribeCount).toBe(2);
    await w.expectInSync(KEY);
  });

  it("claims nothing when an acked write among others' is not there", async () => {
    const w = await world();
    w.fake.fetchMode = "error";
    unheard(w);
    w.fake.loseNextOp();

    expect(await addNote(w)).toEqual(unconfirmed);

    expect(w.fake.ops).toHaveLength(1);
  });

  // Without the log, a copy that is behind looks the same as a write that never landed
  it("does not send again after a lost ack when only the trip could say it is missing", async () => {
    const w = await world();
    w.fake.fetchMode = "error";
    const timers = holdTimeouts();
    w.fake.ignoreNextOp({ applied: false });

    const pending = addNote(w);
    await until(() => w.fake.ops.length === 1);
    timers.expire();

    expect(await pending).toEqual(unconfirmed);
    expect(w.fake.ops).toHaveLength(1);
    w.expectTrip(untouched);
  });
});

// Each of these tools checks its own result, which another editor's change must not upset
/** Skips the waits after a throttle, and lists them. */
function skipThrottleWaits(): number[] {
  const waits: number[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (fn: () => void, ms?: number, ...args: []) => {
      const throttle = ms === 2_000 || ms === 4_000 || ms === 8_000;
      if (throttle) waits.push(ms);
      const wait = throttle || LAG_WAITS_MS.includes(ms ?? 0) ? 0 : ms;
      return realSetTimeout(fn, wait, ...args);
    },
  );
  return waits;
}

/** A socket that is closing, which its client has not been told: nothing can go out on it. */
function closingSocket(times: number): void {
  const prototype = ShareDBClient.prototype as unknown as { send: (frame: { a: string }) => void };
  const { send } = prototype;
  let left = times;
  vi.spyOn(prototype, "send").mockImplementation(function (this: unknown, frame) {
    if (frame.a === "op" && left > 0) {
      left--;
      throw new WanderlogError("WebSocket is not open", "ws_not_open");
    }
    send.call(this, frame);
  });
}

describe("a socket found closing when a write is about to go out", () => {
  it("is replaced, and the write sent once", async () => {
    const w = await world();
    closingSocket(1);

    expect(await addNote(w)).toEqual(added);

    w.expectTrip(untouched, ourNote);
    expect(w.fake.ops).toHaveLength(1);
    await w.expectInSync(KEY);
  });

  it("is replaced only once", async () => {
    const w = await world();
    closingSocket(2);

    const result = await addNote(w);

    expect(result.isError, result.text).toBe(true);
    expect(w.fake.subscribeCount).toBe(2);
    expect(w.fake.ops).toHaveLength(0);
  });
});

describe("a write of several steps", () => {
  const addPlace = (w: W) =>
    w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 2",
      note: "x",
      start_time: "10:00",
    });
  const wholePlace = newPlaceBlock("Time Out Market", {
    text: { ops: [{ insert: "x\n" }] },
    startTime: "10:00",
  });
  const partly = {
    isError: true,
    text: "Only part of the change was saved: Wanderlog did not save this change.\n\nCheck the trip with wanderlog_get_trip before trying again, so the saved part is not made twice.",
  };

  /** Cuts the connection once the first step is checked and before the second is sent. */
  const dropAfterFirstStep = (w: W, then: () => void = () => undefined) => {
    const apply = w.ctx.tripCache.applyLocalOp.bind(w.ctx.tripCache);
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementationOnce((...args) => {
      apply(...args);
      const client = w.ctx.pool.get(KEY);
      const fetchLog = client.fetchLog.bind(client);
      vi.spyOn(client, "fetchLog").mockImplementationOnce(async (from) => {
        const log = await fetchLog(from);
        w.fake.dropConnections();
        await until(() => !client.isSubscribed);
        then();
        return log;
      });
    });
  };

  it("carries on over a new connection when the old one went between two steps", async () => {
    const w = await world();
    dropAfterFirstStep(w);

    const result = await addPlace(w);

    expect(result.isError, result.text).toBe(false);
    w.expectTrip(untouched, (t) => void blocksOf(t, S.day2).push(wholePlace));
    expect(w.fake.ops).toHaveLength(3);
    await w.expectInSync(KEY);
  });

  it("says only part was saved when the neighbour goes between two places", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.places).push(noteBlock(901, "kiwi\n"));
    blocksOf(trip, S.day1).push(noteBlock(902, "kiwi\n"));
    const w = await startWorld(trip);
    w.fake.places = CATALOG;
    await w.call("wanderlog_get_trip", { trip_key });
    const apply = w.ctx.tripCache.applyLocalOp.bind(w.ctx.tripCache);
    // The first place goes into the day; the neighbour in the list goes before the second
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementationOnce((key, ops, version) => {
      apply(key, ops, version);
      const at = blocksOf(w.fake.trip(KEY), S.places).length - 1;
      const note = must(blocksOf(w.fake.trip(KEY), S.places)[at]);
      apply(key, [{ p: ["itinerary", "sections", S.places, "blocks", at], ld: note }], version + 1);
    });

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 1",
      section: "Places to visit",
      position: "before kiwi",
    });

    expect(result.text).toBe(
      'Only part of the change was saved: added to day 2026-05-03, before note "kiwi", but not to section "Places to visit", before note "kiwi". note "kiwi" is no longer there.\n\nCheck the trip with wanderlog_get_trip before trying again, so the saved part is not made twice.',
    );
    expect(blocksOf(w.fake.trip(KEY), S.day1).some((b) => b.type === "place")).toBe(true);
  });

  it("says the first place was saved when the list for the second is deleted", async () => {
    const w = await world();
    const apply = w.ctx.tripCache.applyLocalOp.bind(w.ctx.tripCache);
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementationOnce((key, ops, version) => {
      apply(key, ops, version);
      const list = must(w.fake.trip(KEY).itinerary.sections[S.food]);
      apply(key, [{ p: ["itinerary", "sections", S.food], ld: list }], version + 1);
    });

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 1",
      section: "Food",
    });

    expect(result).toEqual({
      isError: true,
      text: 'Only part of the change was saved: Time Out Market was added to day 2026-05-03, but section "Food" was removed at the same moment, so Time Out Market was not added.\n\nCheck the trip with wanderlog_get_trip before adding it again.',
    });
    expect(blocksOf(w.fake.trip(KEY), S.day1).at(-1)?.type).toBe("place");
  });

  it("writes the next step where another editor moved the thing meanwhile", async () => {
    const w = await world();
    dropAfterFirstStep(w, () => {
      w.fake.editAsOtherClient(KEY, theirNote(S.day2), 0);
    });

    const result = await addPlace(w);

    expect(result.isError, result.text).toBe(false);
    w.expectTrip(untouched, (t) => {
      withTheirs(S.day2)(t);
      blocksOf(t, S.day2).push(wholePlace);
    });
  });

  it("leaves the next step unsent when what it would change is gone", async () => {
    const w = await world();
    dropAfterFirstStep(w, () => {
      const at = blocksOf(w.fake.trip(KEY), S.day2).length - 1;
      w.fake.editAsOtherClient(
        KEY,
        [
          {
            p: ["itinerary", "sections", S.day2, "blocks", at],
            ld: blocksOf(w.fake.trip(KEY), S.day2)[at],
          },
        ],
        0,
      );
    });

    expect(await addPlace(w)).toEqual(partly);
    expect(w.fake.ops).toHaveLength(1);
  });

  it("waits out a throttle on the new connection", async () => {
    const w = await world();
    const waits = skipThrottleWaits();
    dropAfterFirstStep(w, () => {
      w.fake.rateLimitNextSubscribes();
    });

    const result = await addPlace(w);

    expect(result.isError, result.text).toBe(false);
    expect(waits).toEqual([2_000]);
    w.expectTrip(untouched, (t) => void blocksOf(t, S.day2).push(wholePlace));
  });

  it("leaves the next step unsent when the trip cannot be read again", async () => {
    const w = await world();
    dropAfterFirstStep(w, () => {
      vi.spyOn(w.ctx.tripCache, "refresh").mockRejectedValue(new Error("offline"));
    });

    expect(await addPlace(w)).toEqual(partly);
    expect(w.fake.ops).toHaveLength(1);
  });

  // The first step meets another editor's addition to the same note, the second nobody
  it("does not take a later clean step to mean that nobody else was writing", async () => {
    const w = await world();
    w.fake.editAsOtherClient(
      KEY,
      [
        {
          p: ["itinerary", "sections", S.day1, "blocks", 0, "text"],
          t: "rich-text",
          o: [{ insert: "Sam: " }],
        },
      ],
      0,
    );

    const result = await w.call("wanderlog_annotate_place", {
      trip_key,
      place: "Belem Tower",
      note: "Closed Mondays",
      start_time: "16:00",
    });

    expect(result.isError, result.text).toBe(false);
  });
});

describe("a log that cannot be relied on", () => {
  it("does not take a refusal for the last word when trip and log both lag", async () => {
    const w = await world();
    w.fake.conflictNextOp({ applied: true });
    w.fake.staleNextSnapshots(2);
    w.fake.staleNextFetches(2);

    const result = await addNote(w);

    expect(result).toEqual({
      isError: true,
      text: "Wanderlog rejected the edit (ERR_UNKNOWN_ERROR)\n\nCheck the trip with wanderlog_get_trip before trying again, in case the change was made all the same.",
    });
    expect(w.fake.ops).toHaveLength(1);
  });

  // The log ends before another editor's removal of what we added, which the trip has
  it("does not add again what was removed where the log has not reached", async () => {
    const w = await world();
    const timers = holdTimeouts();
    w.fake.ignoreNextOp({ applied: true });
    w.fake.staleNextFetches(2);

    const pending = addNote(w);
    await until(() => w.fake.ops.length === 1);
    const list = blocksOf(w.fake.trip(KEY), S.day2);
    w.fake.editAsOtherClient(
      KEY,
      [{ p: ["itinerary", "sections", S.day2, "blocks", 0], ld: list[0] }],
      0,
    );
    timers.expire();

    expect(await pending).toEqual(unconfirmed);
    expect(w.fake.ops).toHaveLength(1);
    w.expectTrip(untouched);
  });

  it.each(["src", "seq"] as const)("goes by the trip alone when entries lack %s", async (key) => {
    const w = await world();
    w.fake.fetchOmits = key;
    unheard(w);
    w.fake.loseNextOp();

    expect(await addNote(w)).toEqual(unconfirmed);
    expect(w.fake.ops).toHaveLength(1);
  });
});

describe("a move made while someone else moves the same item", () => {
  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_move_block", { block: "Belem Tower", target_section: "Food" }],
    ["wanderlog_move_place", { place_ref: "Belem Tower", target_section: "Food" }],
  ])("%s never says it moved what now stands twice", async (tool, args) => {
    const w = await world();
    const block = must(blocksOf(w.fake.trip(KEY), S.day1)[0]);
    w.fake.editAsOtherClient(
      KEY,
      [
        { p: ["itinerary", "sections", S.day1, "blocks", 0], ld: block },
        { p: ["itinerary", "sections", S.day2, "blocks", 0], li: block },
      ],
      0,
    );

    const result = await w.call(tool, { trip_key, ...args });

    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain("Belem Tower now stands 2 times");
    expect(result.text).toContain("remove the extra copy");
  });
});

describe("a move made while the website moves the same item", () => {
  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_move_block", { block: "Belem Tower", target_section: "Food" }],
    ["wanderlog_move_place", { place_ref: "Belem Tower", target_section: "Food" }],
  ])("%s finds the website's copy by its previous id", async (tool, args) => {
    const w = await world();
    const block = must(blocksOf(w.fake.trip(KEY), S.day1)[0]);
    const copy = { ...block, id: 990, previousIds: [block.id] };
    w.fake.editAsOtherClient(
      KEY,
      [
        { p: ["itinerary", "sections", S.day1, "blocks", 0], ld: block },
        { p: ["itinerary", "sections", S.day2, "blocks", 0], li: copy },
      ],
      0,
    );

    const result = await w.call(tool, { trip_key, ...args });

    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain('stands 2 times ("Food" and day 2026-05-04)');
  });
});

describe("a checklist removed by someone else while it is changed", () => {
  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_add_checklist", { existing: "Day one", items: ["Keys"] }],
    ["wanderlog_set_checklist_item", { item: "camera", remove: true }],
  ])("%s says so", async (tool, args) => {
    const w = await world();
    const apply = w.ctx.tripCache.applyLocalOp.bind(w.ctx.tripCache);
    // Gone by the time the reply reads it back
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementationOnce((key, ops, version) => {
      apply(key, ops, version);
      const list = must(blocksOf(w.fake.trip(KEY), S.day1)[3]);
      apply(key, [{ p: ["itinerary", "sections", S.day1, "blocks", 3], ld: list }], version + 1);
    });

    const result = await w.call(tool, { trip_key, ...args });

    // An add lost with the checklist is an error; a removal that did happen is not
    if (tool === "wanderlog_add_checklist") {
      expect(result.isError, result.text).toBe(true);
      expect(result.text).toContain("someone removed the checklist at the same moment");
    } else {
      expect(result.isError, result.text).toBe(false);
      expect(result.text).toContain("Someone else has removed the checklist since.");
    }
    expect(result.text).not.toContain("It now reads");
  });
});

describe("moving and reordering while someone else edits the same list", () => {
  it.each<[string, Record<string, unknown>, number]>([
    ["wanderlog_move_block", { block: "Jeronimos", before: "Belem Tower" }, S.day1],
    ["wanderlog_move_place", { place_ref: "Belem Tower", target_section: "Food" }, S.food],
    [
      "wanderlog_reorder_places",
      { place_ref: "Aquarium", section: "Places to visit", position: 1 },
      S.places,
    ],
    ["wanderlog_sort_day", { day: "day 1" }, S.day1],
    ["wanderlog_remove_place", { place_ref: "Aquarium" }, S.places],
    [
      "wanderlog_annotate_place",
      { place: "Belem Tower", note: "Closed Mondays", start_time: "16:00" },
      S.day1,
    ],
  ])("%s succeeds", async (tool, args, section) => {
    const w = await world();
    unheard(w, section);

    const result = await w.call(tool, { trip_key, ...args });

    expect(result.isError, result.text).toBe(false);
    expect(blocksOf(w.fake.trip(KEY), section)).toContainEqual(noteBlock(900, "Theirs\n"));
    await w.expectInSync(KEY);
  });

  it("wanderlog_reorder_sections succeeds", async () => {
    const w = await world();
    w.fake.editAsOtherClient(
      KEY,
      [
        {
          p: ["itinerary", "sections", S.food],
          li: { id: 900, type: "normal", mode: "placeList", heading: "Theirs", blocks: [] },
        },
      ],
      0,
    );

    const result = await w.call("wanderlog_reorder_sections", {
      trip_key,
      section: "Sights",
      position: 1,
    });

    expect(result.isError, result.text).toBe(false);
    expect(w.fake.ops).toHaveLength(1);
    await w.expectInSync(KEY);
  });

  it("annotate_place keeps what another editor added to the same note", async () => {
    const w = await world();
    w.fake.editAsOtherClient(
      KEY,
      [
        {
          p: ["itinerary", "sections", S.day1, "blocks", 0, "text"],
          t: "rich-text",
          o: [{ insert: "Sam: " }],
        },
      ],
      0,
    );

    const result = await w.call("wanderlog_annotate_place", {
      trip_key,
      place: "Belem Tower",
      note: "Closed Mondays",
    });

    expect(result.isError, result.text).toBe(false);
    expect(JSON.stringify(blocksOf(w.fake.trip(KEY), S.day1)[0])).toContain("Sam: ");
  });
});

describe("copies of the trip that lag behind", () => {
  it("does not call an acked write missing on the word of an old snapshot", async () => {
    const w = await world();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    unheard(w);
    w.fake.fetchMode = "error";
    // Every snapshot the check can get, over both looks
    w.fake.staleNextSnapshots(6, 2);

    expect(await addNote(w)).toEqual(unconfirmed);

    expect(w.fake.ops).toHaveLength(1);
    w.expectTrip(untouched, (t) => {
      withTheirs(S.food)(t);
      ourNote(t);
    });
    expect(logged).toHaveBeenCalledTimes(2);
  });

  // As ShareDB's client does, ours applies the ops a fetch sends, which brings the copy up to date
  it("catches an old snapshot up with the ops in the log", async () => {
    const w = await world();
    unheard(w);
    w.fake.staleNextSnapshots(3, 2);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await addNote(w)).toEqual(added);

    expect(logged).toHaveBeenCalledTimes(1);
    expect(w.fake.ops).toHaveLength(1);
    await w.expectInSync(KEY);
  });

  it("asks again for a snapshot older than the write it has an ack for", async () => {
    const w = await world();
    unheard(w);
    w.fake.staleNextSnapshots(2, 2);

    expect(await addNote(w)).toEqual(added);

    expect(w.fake.staleServed).toBe(2);
    expect(w.fake.ops).toHaveLength(1);
    await w.expectInSync(KEY);
  });

  it("looks a second time before calling a write missing after a lost ack", async () => {
    const w = await world();
    const timers = holdTimeouts();
    w.fake.ignoreNextOp({ applied: true });
    // As old as the version written for, so nothing says it is behind
    w.fake.staleNextSnapshots(1);

    const pending = addNote(w);
    await until(() => w.fake.ops.length === 1);
    timers.expire();

    expect(await pending).toEqual(added);
    expect(w.fake.ops).toHaveLength(1);
    w.expectTrip(untouched, ourNote);
  });

  // A copy from before the thing removed was there looks just like one it was removed from
  it("does not take an old copy without the thing as proof that it was removed", async () => {
    const w = await world();
    await addNote(w);
    w.fake.fetchMode = "error";
    const timers = holdTimeouts();
    w.fake.ignoreNextOp({ applied: false });
    w.fake.staleNextSnapshots(6, 1);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const pending = w.call("wanderlog_remove_note", { trip_key, text: "Ours" });
    await until(() => w.fake.ops.length === 2);
    timers.expire();

    expect(await pending).toEqual(unconfirmed);
    expect(logged).toHaveBeenCalledTimes(2);
    w.expectTrip(untouched, ourNote);
  });

  it("remembers what has been acked across a new subscription", async () => {
    const w = await world();
    await addNote(w);
    w.ctx.tripCache.invalidate(KEY);
    w.fake.staleNextSnapshots(2);

    await w.ctx.tripCache.get(KEY);

    await w.expectInSync(KEY);
    expect(w.fake.staleServed).toBe(2);
  });

  it("uses an old copy rather than none when nothing newer comes", async () => {
    const w = await world();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await addNote(w);
    w.ctx.tripCache.invalidate(KEY);
    w.fake.staleNextSnapshots(3);

    expect(await w.ctx.tripCache.get(KEY)).toEqual(w.fake.tripAt(KEY, 1));
    expect(w.fake.staleServed).toBe(3);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe("a connection lost while waiting to send again", () => {
  /** Cuts the connection when the wait after a refusal starts. */
  const dropDuringWait = (w: W) => {
    vi.spyOn(globalThis, "setTimeout").mockImplementation(
      (fn: () => void, ms?: number, ...args: []) => {
        if (ms !== 750) {
          const wait = LAG_WAITS_MS.includes(ms ?? 0) ? 0 : ms;
          return realSetTimeout(fn, wait, ...args);
        }
        w.fake.dropConnections();
        // Fired once the client has noticed
        void until(() => !w.ctx.pool.has(KEY)).then(fn);
        return realSetTimeout(() => undefined, 0);
      },
    );
  };

  it.each([true, false])(
    "looks at the trip, and writes once, when the refused edit had applied: %s",
    async (applied) => {
      const w = await world();
      w.fake.refuseNextOpsAsAhead(1, { applied });
      dropDuringWait(w);

      expect(await addNote(w)).toEqual(added);

      w.expectTrip(untouched, ourNote);
    },
  );

  it("says it may be saved when nothing can show whether it was", async () => {
    const w = await world();
    w.fake.fetchMode = "error";
    w.fake.refuseNextOpsAsAhead();
    dropDuringWait(w);

    expect(await addNote(w)).toEqual(unconfirmed);
  });
});

describe("what a look at the trip costs after a lost ack", () => {
  const lostAck = async (applied: boolean, fetchMode: FetchMode, stale = 0) => {
    const w = await world();
    w.fake.fetchMode = fetchMode;
    const timers = holdTimeouts();
    w.fake.ignoreNextOp({ applied });
    w.fake.staleNextSnapshots(stale);
    const refresh = vi.spyOn(w.ctx.tripCache, "refresh");
    const pending = addNote(w);
    await until(() => w.fake.ops.length === 1);
    timers.expire();
    return { w, result: await pending, looks: refresh.mock.calls.length };
  };

  it("is one look when the trip has the write", async () => {
    const { result, looks } = await lostAck(true, "answer");

    expect(result).toEqual(added);
    expect(looks).toBe(1);
  });

  it("is a second one when the first copy lacks it and no log says it is old", async () => {
    const { result, looks } = await lostAck(true, "error", 1);

    expect(result).toEqual(added);
    expect(looks).toBe(2);
  });

  it("names what went wrong in the error's code", async () => {
    const w = await world();
    w.fake.fetchMode = "error";
    const timers = holdTimeouts();
    w.fake.ignoreNextOp({ applied: false });
    const write = expect(
      submitOp(w.ctx, KEY, (_entry, submit) => submit(theirNote(S.day2))),
    ).rejects.toMatchObject({ code: "unconfirmed" });
    await until(() => w.fake.ops.length === 1);
    timers.expire();
    await write;

    unheard(w);
    w.fake.storeNextOpTwice();
    await expect(
      submitOp(w.ctx, KEY, (_entry, submit) => submit(theirNote(S.day1))),
    ).rejects.toMatchObject({ code: "stored_twice" });
  });
});

describe("what a move says when someone else was writing", () => {
  const moved = async (arrange: (w: W) => void, args: Record<string, unknown>) => {
    const w = await world();
    arrange(w);
    return w.call("wanderlog_move_block", { trip_key, ...args });
  };
  const gone = (w: W) => {
    const block = must(blocksOf(w.fake.trip(KEY), S.day1)[2]);
    w.fake.editAsOtherClient(
      KEY,
      [{ p: ["itinerary", "sections", S.day1, "blocks", 2], ld: block }],
      0,
    );
  };

  it("never claims what someone else removed", async () => {
    const result = await moved(gone, { block: "Jeronimos", position: 1 });

    expect(result).toEqual({
      isError: true,
      text: "The move could not be verified: Jeronimos Monastery is no longer in the trip, so someone else seems to have removed it.\n\nCheck the trip with wanderlog_get_trip before doing anything else.",
    });
  });

  it("names both places of what stands twice", async () => {
    const result = await moved(
      (w) => {
        const block = must(blocksOf(w.fake.trip(KEY), S.day1)[0]);
        w.fake.editAsOtherClient(
          KEY,
          [
            { p: ["itinerary", "sections", S.day1, "blocks", 0], ld: block },
            { p: ["itinerary", "sections", S.day2, "blocks", 0], li: block },
          ],
          0,
        );
      },
      { block: "Belem Tower", target_section: "Food" },
    );

    expect(result.text).toBe(
      'The move was saved, but Belem Tower now stands 2 times ("Food" and day 2026-05-04), as happens when someone else moves it at the same moment.\n\nCheck the trip with wanderlog_get_trip and remove the extra copy.',
    );
  });
});

it("says where a moved item went when someone else added to the trip meanwhile", async () => {
  const w = await world();
  unheard(w, S.notes);

  const result = await w.call("wanderlog_move_block", {
    trip_key,
    block: "Belem Tower",
    target_section: "Sights",
  });

  expect(result).toEqual({
    isError: false,
    text: 'Moved Belem Tower from day 2026-05-03 to "Sights" of "Lisbon Getaway", at position 1.',
  });
});

describe("the position a move reports when someone else was writing", () => {
  const theirPlace = (section: number, at: number) => [
    { p: ["itinerary", "sections", section, "blocks", at], li: placeBlock(900, "Theirs") },
  ];

  it("is where the item stands after it was written for a new connection", async () => {
    const w = await world();
    closingSocket(1);
    unheard(w, S.day2);

    const result = await w.call("wanderlog_move_block", {
      trip_key,
      block: "Belem Tower",
      target_day: "day 2",
    });

    expect(blocksOf(w.fake.trip(KEY), S.day2).map((b) => b.id)).toEqual([900, 211]);
    expect(result).toEqual({
      isError: false,
      text: 'Moved Belem Tower from day 2026-05-03 to day 2026-05-04 of "Lisbon Getaway", at position 2.',
    });
  });

  it.each<[string, Record<string, unknown>, number, string]>([
    [
      "wanderlog_move_block",
      { block: "Aquarium", position: 1 },
      S.places,
      'Moved Aquarium to position 2 in "Places to visit" of "Lisbon Getaway".',
    ],
    [
      "wanderlog_move_place",
      { place_ref: "Belem Tower", target_section: "Food", position: 1 },
      S.food,
      'Moved Belem Tower from day 2026-05-03 to section "Food" at place position 2 in "Lisbon Getaway".',
    ],
    [
      "wanderlog_reorder_places",
      { place_ref: "Aquarium", section: "Places to visit", position: 1 },
      S.places,
      'Placed Aquarium at position 2 in section "Places to visit" of "Lisbon Getaway".',
    ],
  ])("%s says where it stands, not where it was put", async (tool, args, section, said) => {
    const w = await world();
    w.fake.editAfterNextAck(theirPlace(section, 0));

    const result = await w.call(tool, { trip_key, ...args });

    expect(result).toEqual({ isError: false, text: said });
  });

  it("wanderlog_reorder_sections says where the list stands", async () => {
    const w = await world();
    w.fake.editAfterNextAck([
      {
        p: ["itinerary", "sections", S.food],
        li: { id: 900, type: "normal", mode: "placeList", heading: "Theirs", blocks: [] },
      },
    ]);

    const result = await w.call("wanderlog_reorder_sections", {
      trip_key,
      section: "Sights",
      position: 1,
    });

    expect(result).toEqual({
      isError: false,
      text: 'Placed custom section "Sights" at position 2 in "Lisbon Getaway".',
    });
  });

  // Their move is of the item as ours left it: first in the list it was put in
  const movedOn = (from: number, to: number, block: Block) => [
    { p: ["itinerary", "sections", from, "blocks", 0], ld: block },
    { p: ["itinerary", "sections", to, "blocks", 0], li: block },
  ];
  const tower = () => must(blocksOf(lisbonTrip(), S.day1)[0]);
  const aquarium = () => must(blocksOf(lisbonTrip(), S.places)[1]);

  it.each<[string, Record<string, unknown>, ReturnType<typeof movedOn>, string]>([
    [
      "wanderlog_move_place",
      { place_ref: "Belem Tower", target_section: "Food" },
      movedOn(S.food, S.sights, tower()),
      'Moved Belem Tower from day 2026-05-03 to section "Sights" at place position 1 in "Lisbon Getaway".',
    ],
    [
      "wanderlog_reorder_places",
      { place_ref: "Aquarium", section: "Places to visit", position: 1 },
      movedOn(S.places, S.food, aquarium()),
      'Placed Aquarium at position 1 in section "Food" of "Lisbon Getaway".',
    ],
  ])("%s names the list someone else took it on to", async (tool, args, theirs, said) => {
    const w = await world();
    w.fake.editAfterNextAck(theirs);

    const result = await w.call(tool, { trip_key, ...args });

    expect(result).toEqual({ isError: false, text: said });
  });

  it.each<[string, Record<string, unknown>, number, string]>([
    [
      "wanderlog_move_place",
      { place_ref: "Belem Tower", target_section: "Food" },
      S.food,
      'Moved Belem Tower from day 2026-05-03 to section "Food" at place position 1 in "Lisbon Getaway".',
    ],
    [
      "wanderlog_reorder_places",
      { place_ref: "Aquarium", section: "Places to visit", position: 1 },
      S.places,
      'Placed Aquarium at position 1 in section "Places to visit" of "Lisbon Getaway".',
    ],
  ])("%s keeps the list's name as the call knew it", async (tool, args, section, said) => {
    const w = await world();
    const { heading } = must(lisbonTrip().itinerary.sections[section]);
    w.fake.editAfterNextAck([
      { p: ["itinerary", "sections", section, "heading"], od: heading, oi: "Renamed" },
    ]);

    const result = await w.call(tool, { trip_key, ...args });

    expect(result).toEqual({ isError: false, text: said });
  });

  it("counts only places in the position of a reordered place", async () => {
    const w = await world();
    w.fake.editAfterNextAck(theirNote(S.places));

    const result = await w.call("wanderlog_reorder_places", {
      trip_key,
      place_ref: "Aquarium",
      section: "Places to visit",
      position: 1,
    });

    expect(result).toEqual({
      isError: false,
      text: 'Placed Aquarium at position 1 in section "Places to visit" of "Lisbon Getaway".',
    });
  });

  it.each<[Record<string, unknown>, string]>([
    [
      { block: "Belem Tower", target_section: "Places to visit", before: "Aquarium" },
      'Moved Belem Tower from day 2026-05-03 to "Places to visit" of "Lisbon Getaway", at position 2, before Aquarium.',
    ],
    [
      { block: "Belem Tower", target_section: "Places to visit", after: "Castle" },
      'Moved Belem Tower from day 2026-05-03 to "Places to visit" of "Lisbon Getaway", at position 2, after Castle.',
    ],
    [
      { block: "Castle", after: "Aquarium" },
      'Moved Castle to position 2 in "Places to visit" of "Lisbon Getaway", after Aquarium.',
    ],
  ])("still names a neighbour it was put next to: %o", async (args, said) => {
    const w = await world();
    w.fake.editAfterNextAck(theirNote(S.food));

    const result = await w.call("wanderlog_move_block", { trip_key, ...args });

    expect(result).toEqual({ isError: false, text: said });
  });

  const theirSection = (type: string, mode: string) => [
    {
      p: ["itinerary", "sections", S.food],
      li: { id: 900, type, mode, heading: "Theirs", blocks: [] },
    },
  ];

  it.each<[string, Parameters<W["fake"]["editAfterNextAck"]>[0]]>([
    ["someone else added a section that is no list", theirSection("textOnly", "placeList")],
    // Counted as it was when the call was made, though it is no longer the protected list
    [
      "someone else renamed the default list",
      [
        {
          p: ["itinerary", "sections", S.places, "heading"],
          od: "Places to visit",
          oi: "Later",
        },
      ],
    ],
  ])("wanderlog_reorder_sections counts only its lists when %s", async (_case, theirs) => {
    const w = await world();
    w.fake.editAfterNextAck(theirs);

    const result = await w.call("wanderlog_reorder_sections", {
      trip_key,
      section: "Sights",
      position: 1,
    });

    expect(result).toEqual({
      isError: false,
      text: 'Placed custom section "Sights" at position 1 in "Lisbon Getaway".',
    });
  });

  // A move to the end of a list stays one however the list has grown
  it("does not name a neighbour that something has come between", async () => {
    const w = await world();
    closingSocket(1);
    w.fake.editAsOtherClient(KEY, theirPlace(S.places, 2), 0);

    const result = await w.call("wanderlog_move_block", {
      trip_key,
      block: "Belem Tower",
      target_section: "Places to visit",
      after: "Aquarium",
    });

    expect(result).toEqual({
      isError: false,
      text: 'Moved Belem Tower from day 2026-05-03 to "Places to visit" of "Lisbon Getaway", at position 4.',
    });
  });

  it("does not claim a position for a list someone else removed", async () => {
    const w = await world();
    const sights = must(w.fake.trip(KEY).itinerary.sections[S.sights]);
    w.fake.editAfterNextAck([{ p: ["itinerary", "sections", S.food], ld: sights }]);

    const result = await w.call("wanderlog_reorder_sections", {
      trip_key,
      section: "Sights",
      position: 1,
    });

    expect(result).toEqual({
      isError: true,
      text: 'The move could not be verified: the list "Sights" is no longer in the trip, so someone else seems to have removed it.\n\nCheck the trip with wanderlog_get_trip before doing anything else.',
    });
  });
});

/** A socket that is found closing at the nth op it is asked to send, and at no other. */
function closingAtSend(...nths: number[]): void {
  const prototype = ShareDBClient.prototype as unknown as { send: (frame: { a: string }) => void };
  const { send } = prototype;
  let sends = 0;
  vi.spyOn(prototype, "send").mockImplementation(function (this: unknown, frame) {
    if (frame.a === "op" && nths.includes(++sends)) {
      throw new WanderlogError("WebSocket is not open", "ws_not_open");
    }
    send.call(this, frame);
  });
}

/** The server answers the next op with an error frame in place of taking it. */
function errorFrameForNextOp(answer: Record<string, unknown>): void {
  const prototype = ShareDBClient.prototype as unknown as {
    send: (frame: { a: string }) => void;
    handleFrame: (frame: unknown) => void;
  };
  const { send } = prototype;
  let answered = false;
  vi.spyOn(prototype, "send").mockImplementation(function (this: typeof prototype, frame) {
    if (frame.a === "op" && !answered) {
      answered = true;
      queueMicrotask(() => {
        this.handleFrame(answer);
      });
      return;
    }
    send.call(this, frame);
  });
}

/** Lets the first op go out, and fails every later one. */
function failSendsAfterFirst(error: Error): void {
  const prototype = ShareDBClient.prototype as unknown as { send: (frame: { a: string }) => void };
  const { send } = prototype;
  let sends = 0;
  vi.spyOn(prototype, "send").mockImplementation(function (this: unknown, frame) {
    if (frame.a === "op" && ++sends > 1) throw error;
    send.call(this, frame);
  });
}

describe("once a write has gone out", () => {
  it("is not moved to another connection when the resend finds the socket closing", async () => {
    const w = await world();
    w.fake.loseNextOp();
    closingAtSend(2);

    const result = await addNote(w);

    expect(result).toEqual(unconfirmed);
    expect(w.fake.ops).toHaveLength(1);
  });

  it("is not moved to another connection when the old one goes before the resend", async () => {
    const w = await world();
    w.fake.loseNextOp();
    const client = w.ctx.pool.get(KEY);
    const refresh = w.ctx.tripCache.refresh.bind(w.ctx.tripCache);
    vi.spyOn(w.ctx.tripCache, "refresh").mockImplementationOnce(async (key, entry) => {
      await refresh(key, entry);
      const fresh = entry.client;
      const fetchLog = fresh.fetchLog.bind(fresh);
      vi.spyOn(fresh, "fetchLog").mockImplementationOnce(async (from) => {
        const log = await fetchLog(from);
        w.fake.dropConnections();
        await until(() => !fresh.isSubscribed);
        return log;
      });
    });

    const result = await addNote(w);

    expect(result).toEqual(unconfirmed);
    expect(w.fake.ops).toHaveLength(1);
    expect(client.isSubscribed).toBe(false);
  });

  // Throttled and then cut off: neither send can have been taken, so nothing is in doubt
  it("claims no doubt when the resend finds the socket closing after only refusals", async () => {
    const w = await world();
    skipThrottleWaits();
    w.fake.rateLimitNextOps();
    closingAtSend(2, 3);

    const result = await addNote(w);

    expect(result).toEqual({ isError: true, text: "WebSocket is not open" });
    w.expectTrip(untouched);
  });

  it.each(["rate_limited", "ws_send_failed"])(
    "is still in doubt when every resend fails with %s",
    async (code) => {
      const w = await world();
      skipThrottleWaits();
      w.fake.loseNextOp();
      failSendsAfterFirst(new WanderlogError("No luck", code));

      expect(await addNote(w)).toEqual(unconfirmed);

      expect(w.fake.ops).toHaveLength(1);
    },
  );

  // ShareDB applies nothing before refusing a version as ahead, so that send cannot have arrived
  it("claims no doubt when a refusal as ahead is followed by no connection", async () => {
    const w = await world();
    w.fake.refuseNextOpsAsAhead(1, { applied: false });
    closingAtSend(2, 3);

    const result = await addNote(w);

    expect(result).toEqual({ isError: true, text: "WebSocket is not open" });
    w.expectTrip(untouched);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an error it cannot pin on a write", { error: { code: "ERR_X" } }],
    ["a refusal with a bare code", { code: 4002 }],
  ])("is made after all when the server answers %s and the trip lacks it", async (_, answer) => {
    const w = await world();
    errorFrameForNextOp(answer);

    expect(await addNote(w)).toEqual(added);

    w.expectTrip(untouched, ourNote);
  });

  it("is judged by the trip when the log stays throttled after trouble", async () => {
    const w = await world();
    const waits = skipThrottleWaits();
    w.fake.dropOnNextOp({ applied: true });
    w.fake.rateLimitNextFetches(3);

    expect(await addNote(w)).toEqual(added);

    expect(waits).toEqual([2_000, 4_000]);
    expect(w.fake.ops).toHaveLength(1);
  });

  // Moved there and back, the trip looks untouched: only the log can tell
  it("is reported as saved twice, and not sent again, when the log holds it twice", async () => {
    const w = await world();
    w.fake.storeNextOpTwice({ inLog: true });

    const write = submitOp(w.ctx, KEY, (_entry, submit) =>
      submit([{ p: ["itinerary", "sections", S.places, "blocks", 0], lm: 1 }]),
    );

    await expect(write).rejects.toMatchObject({ code: "stored_twice" });
    expect(w.fake.ops).toHaveLength(1);
  });

  it("keeps the cached trip when neither connection could send it", async () => {
    const w = await world();
    closingSocket(2);
    expect((await addNote(w)).isError).toBe(true);
    const subscribed = w.fake.subscribeCount;

    await w.call("wanderlog_get_trip", { trip_key });

    expect(w.fake.subscribeCount).toBe(subscribed);
  });

  // The server took it before refusing it, so a fresh write of it would add a second note
  it("is not written afresh when a retry finds the socket closing", async () => {
    const w = await world();
    skipThrottleWaits();
    w.fake.refuseNextOpsAsAhead(1, { applied: true });
    closingAtSend(2);

    expect(await addNote(w)).toEqual(added);

    w.expectTrip(untouched, ourNote);
    expect(w.fake.ops).toHaveLength(1);
  });
});

describe("a trip that cannot be read again after trouble", () => {
  it.each<[string, Error]>([
    ["a failure of another kind", new WanderlogError("offline", "ws_error")],
    ["an error that is not Wanderlog's", new Error("offline")],
  ])("is asked again at once after %s", async (_, failure) => {
    const w = await world();
    const waits = skipThrottleWaits();
    w.fake.dropOnNextOp({ applied: true });
    const refresh = vi.spyOn(w.ctx.tripCache, "refresh").mockRejectedValue(failure);

    expect(await addNote(w)).toEqual(unconfirmed);

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([]);
  });
});
