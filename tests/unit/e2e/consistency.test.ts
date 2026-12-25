import { beforeEach, describe, expect, it, vi } from "vitest";
import { startWorld, until, realSetTimeout, skipLagWaits } from "../../support/harness.ts";
import {
  addedNote,
  blockAt,
  CATALOG,
  KEY,
  lisbonTrip,
  noteBlock,
  newPlaceBlock,
  S,
} from "../../support/trips.ts";
import { submitOp } from "../../../src/tools/shared.ts";
import { isChecklistBlock, type TripPlan } from "../../../src/types.ts";
import { must } from "../../support/must.ts";

beforeEach(skipLagWaits);

const trip_key = KEY;
const notePath = (section: number, block: number) => [
  "itinerary",
  "sections",
  section,
  "blocks",
  block,
];
const insertNote = (section: number, value: string) => [
  { p: notePath(section, 0), li: noteBlock(900, `${value}\n`) },
];
const list = (trip: TripPlan, section: number) => must(trip.itinerary.sections[section]).blocks;

async function world() {
  const w = await startWorld(lisbonTrip());
  w.fake.places = CATALOG;
  return w;
}

type W = Awaited<ReturnType<typeof world>>;
const readTrip = async (w: W) => (await w.call("wanderlog_get_trip", { trip_key })).text;
const addNote = (w: W, value: string) =>
  w.call("wanderlog_add_note", { trip_key, text: value, day: "day 2" });
const added = (value: string) => ({
  isError: false,
  text: `Added note "${value}" to day 2026-05-04 in "Lisbon Getaway".`,
});
const day2Notes =
  (...values: string[]) =>
  (trip: TripPlan) =>
    void list(trip, S.day2).push(...values.map(addedNote));
const untouched = lisbonTrip();

/** After a refused write the client may keep or drop its cache; the next read must be right. */
async function expectReadable(w: W) {
  await readTrip(w);
  await w.expectInSync(KEY);
}

/** Collapses the client's backoff sleeps and records the delays it asked for. */
function skipBackoff(backoffs = [2_000, 4_000, 8_000]): number[] {
  const delays: number[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) => {
    const backoff = backoffs.includes(must(ms));
    if (backoff) delays.push(must(ms));
    return realSetTimeout(fn, backoff ? 0 : ms);
  });
  return delays;
}

describe("reads see other people's edits", () => {
  it("returns a remote edit on the next read, without refetching", async () => {
    const w = await world();
    await readTrip(w);
    const requests = w.fake.requests.length;

    await w.remoteEdit(KEY, insertNote(S.day2, "From Sam"));

    expect(await readTrip(w)).toContain("📅 Mon May 4\n  • 📝 From Sam\n\n📅 Tue May 5");
    expect(w.fake.requests.length).toBe(requests);
    await w.expectInSync(KEY);
  });

  it("keeps a field that a remote edit set to null", async () => {
    const w = await world();
    await readTrip(w);

    await w.remoteEdit(KEY, [{ p: [...notePath(S.day1, 0), "startTime"], od: "14:00", oi: null }]);

    expect(must(w.fake.trip(KEY).itinerary.sections[S.day1]).blocks[0]).toHaveProperty(
      "startTime",
      null,
    );
    await w.expectInSync(KEY);
  });

  it("applies a transformed rich-text edit, which arrives as {ops}", async () => {
    const w = await world();
    await readTrip(w);

    await w.remoteEdit(KEY, [
      { p: [...notePath(S.day1, 0), "text"], t: "rich-text", o: { ops: [{ insert: "Sam: " }] } },
    ]);

    await w.expectInSync(KEY);
  });

  it("returns edits made while the connection was down", async () => {
    const w = await world();
    await readTrip(w);
    await w.dropConnections();
    w.fake.editAsOtherClient(KEY, insertNote(S.day2, "Offline"));

    expect(await readTrip(w)).toContain("📅 Mon May 4\n  • 📝 Offline\n\n📅 Tue May 5");
    await w.expectInSync(KEY);
  });

  it("acts on the current position of a target that a remote edit shifted", async () => {
    const w = await world();
    await readTrip(w);
    await w.remoteEdit(KEY, insertNote(S.places, "New first"));

    const result = await w.call("wanderlog_remove_place", { trip_key, place_ref: "Aquarium" });

    expect(result).toEqual({
      isError: false,
      text: 'Removed Aquarium from "Places to visit" in "Lisbon Getaway".',
    });
    w.expectTrip(untouched, (t) => {
      list(t, S.places).splice(1, 1);
      list(t, S.places).unshift(noteBlock(900, "New first\n"));
    });
    await w.expectInSync(KEY);
  });

  it("applies a remote op delivered twice only once", async () => {
    const w = await world();
    await readTrip(w);

    await w.remoteEdit(KEY, insertNote(S.day2, "Once"), 2);

    await w.expectInSync(KEY);
  });

  // Every later append used to be computed past the end and rejected for good
  it("can still write after a remote op was delivered twice", async () => {
    const w = await world();
    await readTrip(w);
    await w.remoteEdit(KEY, insertNote(S.day2, "Once"), 2);

    await addNote(w, "first try");

    expect(await addNote(w, "second try")).toEqual(added("second try"));
    await w.expectInSync(KEY);
  });

  it("refetches the trip when an op never arrives and a later one does", async () => {
    const w = await world();
    await readTrip(w);

    await w.remoteEdit(KEY, insertNote(S.day2, "Missed"), 0);
    await w.remoteEdit(KEY, insertNote(S.food, "Seen"));

    const read = await readTrip(w);
    expect(read).toContain("📝 Missed");
    expect(read).toContain("📝 Seen");
    expect(w.fake.subscribeCount).toBe(2);
    await w.expectInSync(KEY);
  });

  it("lets a write in flight finish when a read finds the cache behind", async () => {
    const w = await world();
    await readTrip(w);
    let release: (() => void) | undefined;
    w.fake.beforeNextOp(() => new Promise<void>((resolve) => (release = resolve)));
    const pending = addNote(w, "Ours");
    await until(() => release !== undefined);
    await w.remoteEdit(KEY, insertNote(S.day2, "Missed"), 0);
    await w.remoteEdit(KEY, insertNote(S.food, "Seen"));

    await readTrip(w);
    must(release)();

    expect(await pending).toEqual(added("Ours"));
    expect(await readTrip(w)).toContain("📝 Ours");
    await w.expectInSync(KEY);
  });
});

describe("dropped connections", () => {
  it.each<[string, Record<string, unknown>, (trip: TripPlan) => void]>([
    ["wanderlog_add_note", { text: "Back", day: "day 2" }, day2Notes("Back")],
    [
      "wanderlog_rename_day",
      { day: "day 2", heading: "Sintra" },
      (t) => void (must(t.itinerary.sections[S.day2]).heading = "Sintra"),
    ],
    [
      "wanderlog_remove_place",
      { place_ref: "Aquarium" },
      (t) => void list(t, S.places).splice(1, 1),
    ],
    [
      "wanderlog_set_checklist_item",
      { item: "transit card" },
      (t) => void (must(blockAt(t, S.day1, 3, isChecklistBlock).items[0]).checked = true),
    ],
  ])("%s resubscribes and succeeds", async (tool, args, change) => {
    const w = await world();
    await readTrip(w);
    await w.dropConnections();

    const result = await w.call(tool, { trip_key, ...args });

    expect(result.isError, result.text).toBe(false);
    expect(w.fake.subscribeCount).toBe(2);
    w.expectTrip(untouched, change);
    await w.expectInSync(KEY);
  });

  it.each([
    ["before the op lands", false, 2],
    ["after the op lands but before the ack", true, 1],
  ])("cut %s: finds out, and writes it exactly once", async (_when, applied, sends) => {
    const w = await world();
    w.fake.dropOnNextOp({ applied });

    expect(await addNote(w, "Maybe")).toEqual(added("Maybe"));

    w.expectTrip(untouched, day2Notes("Maybe"));
    expect(w.fake.ops).toHaveLength(sends);
    await w.expectInSync(KEY);
  });
});

describe("concurrent writes", () => {
  it("lands every write made at once to one trip, subscribing once", async () => {
    const w = await world();
    const values = ["one", "two", "three", "four", "five"];

    const results = await Promise.all([
      ...values.map((value) => addNote(w, value)),
      w.call("wanderlog_remove_place", { trip_key, place_ref: "Aquarium" }),
      w.call("wanderlog_rename_day", { trip_key, day: "day 2", heading: "Busy" }),
    ]);

    expect(results.filter((r) => r.isError)).toEqual([]);
    w.expectTrip(untouched, (t) => {
      day2Notes(...values)(t);
      list(t, S.places).splice(1, 1);
      must(t.itinerary.sections[S.day2]).heading = "Busy";
    });
    expect(w.fake.ops).toHaveLength(7);
    expect(w.fake.subscribeCount).toBe(1);
    await w.expectInSync(KEY);
  });

  const raceElsewhere = async (w: W) => {
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, insertNote(S.food, "Theirs"));
    });
    expect(await addNote(w, "Ours")).toEqual(added("Ours"));
    expect(must(w.fake.ops[0]).sentVersion).toBeLessThan(w.fake.version(KEY) - 1);
  };

  it("stores both sides when a remote edit races our write", async () => {
    const w = await world();

    await raceElsewhere(w);

    w.expectTrip(untouched, (t) => {
      day2Notes("Ours")(t);
      list(t, S.food).push(noteBlock(900, "Theirs\n"));
    });
  });

  it("keeps the cache correct when a remote edit races our write", async () => {
    const w = await world();

    await raceElsewhere(w);

    await w.expectInSync(KEY);
  });

  it("keeps the cache in order when a remote insert races ours in one list", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, insertNote(S.places, "Theirs"));
    });

    // Appends after the two places; the server moves it to index 3, the client keeps index 2.
    await w.call("wanderlog_add_note", { trip_key, text: "Ours" });

    await w.expectInSync(KEY);
  });

  it("keeps the cache in order when a remote insert lands right behind our ack", async () => {
    const w = await world();
    w.fake.editAfterNextAck(insertNote(S.day2, "Theirs"));

    expect(await addNote(w, "Ours")).toEqual(added("Ours"));
    await w.fake.flush();

    await w.expectInSync(KEY);
  });

  it("writes a place's note on that place after the server moved our insert", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, insertNote(S.places, "Theirs"));
    });

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      note: "Go hungry",
    });

    expect(result.isError, result.text).toBe(false);
    w.expectTrip(untouched, (t) => {
      list(t, S.places).unshift(noteBlock(900, "Theirs\n"));
      list(t, S.places).push(
        newPlaceBlock("Time Out Market", { text: { ops: [{ insert: "Go hungry\n" }] } }),
      );
    });
    // One refetch for the race; the note's own write needed none
    expect(w.fake.subscribeCount).toBe(2);
    await w.expectInSync(KEY);
  });

  // Their edit names our new place before the cache holds it, so the cache is dropped mid-write
  it("finishes a place whose insert another edit built on before our ack was handled", async () => {
    const w = await world();
    w.fake.editAfterNextAck([{ p: [...notePath(S.places, 2), "startTime"], oi: "09:00" }]);

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      note: "Go hungry",
    });

    expect(result.isError, result.text).toBe(false);
    await w.expectInSync(KEY);
  });

  it("says a write was accepted when the trip cannot be re-read after a race", async () => {
    const w = await world();
    await readTrip(w);
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, insertNote(S.food, "Theirs"));
      w.fake.expireAuth();
    });

    expect(await addNote(w, "Ours")).toEqual({
      isError: true,
      text: "Wanderlog accepted a change, but the trip could not be re-read afterwards, so any later steps of this request may not have been made.\n\nCheck the trip with wanderlog_get_trip, and redo only what is missing.",
    });
    w.expectTrip(untouched, (t) => {
      day2Notes("Ours")(t);
      list(t, S.food).push(noteBlock(900, "Theirs\n"));
    });
    expect(w.ctx.pool.has(KEY)).toBe(false);
  });

  // Resent at the newer version, the server would not move our insert past theirs
  it("resends a rate-limited op at the version it was written for", async () => {
    const w = await world();
    await readTrip(w);
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) => {
      if (ms !== 2_000) return realSetTimeout(fn, ms);
      w.fake.editAsOtherClient(KEY, insertNote(S.places, "Theirs"));
      void w.fake.flush().then(fn);
      return realSetTimeout(() => undefined, 0);
    });
    w.fake.rateLimitNextOps(1);

    const result = await w.call("wanderlog_add_note", { trip_key, text: "Ours" });

    expect(result.isError, result.text).toBe(false);
    w.expectTrip(untouched, (t) => {
      list(t, S.places).unshift(noteBlock(900, "Theirs\n"));
      list(t, S.places).push(addedNote("Ours"));
    });
    await w.expectInSync(KEY);
  });
});

describe("rejected writes", () => {
  // The server's own words are not repeated, only its error code
  const look =
    "\n\nCheck the trip with wanderlog_get_trip before trying again, in case the change was made all the same.";
  const rejected = {
    isError: true,
    text: `Wanderlog rejected the edit (ERR_OT_OP_NOT_APPLIED)${look}`,
  };

  it("leaves no phantom state after the server rejects an op", async () => {
    const w = await world();
    w.fake.rejectNextOp("Nope");

    expect(await addNote(w, "Ghost")).toEqual(rejected);

    w.expectTrip(untouched);
    await expectReadable(w);
    expect(await addNote(w, "Real")).toEqual(added("Real"));
    w.expectTrip(untouched, day2Notes("Real"));
    await w.expectInSync(KEY);
  });

  it("only fails the rejected write out of several", async () => {
    const w = await world();
    w.fake.rejectNextOp("Nope");

    const results = await Promise.all([addNote(w, "first"), addNote(w, "second")]);

    expect(results).toEqual([rejected, added("second")]);
    w.expectTrip(untouched, day2Notes("second"));
    await expectReadable(w);
  });

  const conflict = {
    isError: true,
    text: `Wanderlog rejected the edit (ERR_UNKNOWN_ERROR)${look}`,
  };

  it("reports a simultaneous-commit conflict that did not apply", async () => {
    const w = await world();
    w.fake.conflictNextOp({ applied: false });

    expect(await addNote(w, "Lost race")).toEqual(conflict);

    w.expectTrip(untouched);
    await expectReadable(w);
  });

  it.each([
    ["had not applied", false, 2],
    ["had applied", true, 1],
  ])("writes exactly once an op that was never answered %s", async (_when, applied, sends) => {
    const w = await world();
    await readTrip(w);
    let expire: (() => void) | undefined;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) => {
      // Holds back the client's ack timeout so the test can fire it.
      if (ms === 10_000) expire ??= fn;
      return realSetTimeout(fn, ms);
    });
    w.fake.ignoreNextOp({ applied });

    const pending = addNote(w, "Silent");
    await until(() => w.fake.ops.length === 1);
    must(expire)();

    expect(await pending).toEqual(added("Silent"));
    w.expectTrip(untouched, day2Notes("Silent"));
    expect(w.fake.ops).toHaveLength(sends);
    await w.expectInSync(KEY);
  });

  // The live service can apply an op and still report a conflict
  it("reads the truth after a conflict that had applied", async () => {
    const w = await world();
    w.fake.conflictNextOp({ applied: true });
    expect(await addNote(w, "Landed")).toEqual(added("Landed"));

    expect(await readTrip(w)).toContain("📝 Landed");
    expect(w.fake.ops).toHaveLength(1);
  });

  const theirs = insertNote(S.food, "Theirs");
  const withTheirs = (t: TripPlan) => void list(t, S.food).push(noteBlock(900, "Theirs\n"));

  it("writes again after losing a simultaneous commit, keeping the winner's edit", async () => {
    const w = await world();
    w.fake.conflictNextOp({ applied: false, winner: theirs });

    expect(await addNote(w, "Lost")).toEqual(added("Lost"));

    w.expectTrip(untouched, (t) => {
      withTheirs(t);
      day2Notes("Lost")(t);
    });
    expect(w.fake.ops).toHaveLength(2);
    await w.expectInSync(KEY);
  });

  it("reads both edits after a conflict that applied during a race", async () => {
    const w = await world();
    w.fake.conflictNextOp({ applied: true, winner: theirs });
    await addNote(w, "Landed");

    const read = await readTrip(w);

    expect(read).toContain("📝 Theirs");
    expect(read).toContain("📝 Landed");
  });

  it("writes again an acked write that the server lost", async () => {
    const w = await world();
    w.fake.loseNextOp();

    expect(await addNote(w, "Acked")).toEqual(added("Acked"));

    w.expectTrip(untouched, day2Notes("Acked"));
    expect(w.fake.ops).toHaveLength(2);
    await w.expectInSync(KEY);
  });

  // With nothing amiss in the log there is no reason to read the trip itself
  it("shows the server's truth after reconnecting when an acked write was stored twice", async () => {
    const w = await world();
    w.fake.storeNextOpTwice();
    expect(await addNote(w, "Acked")).toEqual(added("Acked"));
    // Not expectTrip: the server storing a write twice duplicates its id.
    expect(list(w.fake.trip(KEY), S.day2)).toEqual(["Acked", "Acked"].map(addedNote));

    await w.dropConnections();

    expect((await readTrip(w)).split("📝 Acked")).toHaveLength(3);
    await w.expectInSync(KEY);
  });

  it("adds a whole place when the connection is cut at its second op", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => undefined);
    w.fake.dropOnNextOp({ applied: false });

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 2",
      note: "Go hungry",
    });

    expect(result.isError, result.text).toBe(false);
    const note = { ops: [{ insert: "Go hungry\n" }] };
    w.expectTrip(untouched, (t) => {
      list(t, S.day2).push(newPlaceBlock("Time Out Market", { text: note }));
    });
  });

  // BUG: add-place.ts submits insert, note and times separately; a refusal after the first
  // leaves a bare place behind
  it.fails("add_place with its second op rejected writes all of the place or none", async () => {
    const w = await world();
    w.fake.beforeNextOp(() => undefined);
    w.fake.rejectNextOp();

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 2",
      note: "Go hungry",
    });
    // A client that writes the place in one op never sends the op the fault waits for.
    w.fake.clearFaults();

    // Tolerates the separate trailing-newline bug, so only atomicity is judged here.
    const note = { insert: expect.stringMatching(/^Go hungry\n+$/) as string };
    w.expectTrip(untouched, (t) => {
      if (result.isError) return;
      list(t, S.day2).push(newPlaceBlock("Time Out Market", { text: { ops: [note] } }));
    });
  });

  it("retries a rate-limited op with backoff and applies it once", async () => {
    const w = await world();
    const delays = skipBackoff();
    w.fake.rateLimitNextOps(2);

    expect(await addNote(w, "Eventually")).toEqual(added("Eventually"));

    expect(delays).toEqual([2_000, 4_000]);
    w.expectTrip(untouched, day2Notes("Eventually"));
    await w.expectInSync(KEY);
  });

  it("gives up after three retries, leaving nothing behind", async () => {
    const w = await world();
    const delays = skipBackoff();
    w.fake.rateLimitNextOps(4);

    expect(await addNote(w, "Never")).toEqual({
      isError: true,
      text: "Wanderlog rejected the request (4001): too many requests",
    });

    expect(delays).toEqual([2_000, 4_000, 8_000]);
    w.expectTrip(untouched);
    await expectReadable(w);
  });

  it("holds later writes until a slow ack arrives", async () => {
    const w = await world();
    let release: (() => void) | undefined;
    w.fake.beforeNextOp(() => new Promise<void>((resolve) => (release = resolve)));
    const both = Promise.all([addNote(w, "slow"), addNote(w, "queued")]);
    await until(() => release !== undefined);

    expect(w.fake.ops).toHaveLength(1);
    must(release)();

    expect(await both).toEqual([added("slow"), added("queued")]);
    w.expectTrip(untouched, day2Notes("slow", "queued"));
    await w.expectInSync(KEY);
  });

  // BUG: live and the fake count places themselves; our op does not carry placeCount and
  // apply.ts never derives it, so the cached trip keeps the old count
  it.fails("keeps the cached placeCount in step after add_place", async () => {
    const w = await world();
    await w.call("wanderlog_add_place", { trip_key, place: "market", day: "day 2" });

    const cached = await w.ctx.tripCache.get(KEY);

    expect(cached.placeCount).toBe(w.fake.trip(KEY).placeCount);
  });

  it("adds a place with its note and times as one consistent result", async () => {
    const w = await world();

    const result = await w.call("wanderlog_add_place", {
      trip_key,
      place: "market",
      day: "day 2",
      start_time: "10:00",
    });

    expect(result.isError, result.text).toBe(false);
    w.expectTrip(untouched, (t) => {
      list(t, S.day2).push(newPlaceBlock("Time Out Market", { startTime: "10:00" }));
    });
  });
});

describe("authentication and upstream failures", () => {
  const expired = {
    isError: true,
    text: "Wanderlog session invalid or expired\n\nIn your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app).\n\nNext steps:\n• Ask the user to do this, then restart Claude (or their MCP app).",
  };

  it("refuses every tool with one clear message when the cookie is bad at startup", async () => {
    const w = await world();
    w.fake.expireAuth();

    expect(await w.call("wanderlog_list_trips")).toEqual({
      isError: true,
      text: "Wanderlog did not accept the sign-in cookie, so nothing was done. In your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app). Then restart Claude (or your MCP app).",
    });
  });

  // A lapsed login gets 200 {success: false}; refusals.test.ts covers every tool
  it.each([
    ["wanderlog_list_trips", {}],
    ["wanderlog_get_trip", { trip_key }],
    ["wanderlog_add_note", { trip_key, text: "x" }],
    [
      "wanderlog_create_trip",
      { destination: "x", start_date: "2026-07-01", end_date: "2026-07-01" },
    ],
    ["wanderlog_delete_trip", { trip_key, confirm_title: "Lisbon Getaway" }],
  ])("%s explains an expired cookie", async (tool, args) => {
    const w = await world();
    await w.call("wanderlog_list_trips");
    w.fake.expireAuth();

    expect(await w.call(tool, args)).toEqual(expired);
    w.expectTrip(untouched);
    expect(w.fake.ops).toEqual([]);
  });

  it("explains an expired cookie on a write after the connection drops", async () => {
    const w = await world();
    await addNote(w, "fine");
    w.fake.expireAuth();
    await w.dropConnections();

    expect(await addNote(w, "too late")).toEqual(expired);
    w.expectTrip(untouched, day2Notes("fine"));
  });

  it.each([
    [500, /^Wanderlog server error 500 on GET \/api\/tripPlans\/home\n/],
    [418, /^Unexpected response 418 on GET \/api\/tripPlans\/home$/],
  ])("reports a REST %i and recovers on the next call", async (status, message) => {
    const w = await world();
    w.fake.failNextRequest("/api/tripPlans/home", status);

    const failed = await w.call("wanderlog_list_trips");

    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(message);
    expect((await w.call("wanderlog_list_trips")).isError).toBe(false);
  });
});

describe("frames that arrive together or out of turn", () => {
  it("shows an edit sent in the same packet as the snapshot", async () => {
    const w = await world();
    w.fake.editBehindNextSubscribe(insertNote(S.day2, "Behind"));

    await readTrip(w);
    await w.fake.flush();

    expect(await readTrip(w)).toContain("📝 Behind");
    await w.expectInSync(KEY);
  });

  it("shows an edit sent right behind the snapshot that follows a raced write", async () => {
    const w = await world();
    await readTrip(w);
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, insertNote(S.food, "Theirs"));
    });
    w.fake.editBehindNextSubscribe(insertNote(S.places, "Behind"));

    expect(await addNote(w, "Ours")).toEqual(added("Ours"));
    await w.fake.flush();

    expect(await readTrip(w)).toContain("📝 Behind");
    await w.expectInSync(KEY);
  });

  it("refetches when a later edit overtakes our ack", async () => {
    const w = await world();
    await readTrip(w);
    w.fake.editBeforeNextAck(insertNote(S.food, "Later"));

    expect(await addNote(w, "Ours")).toEqual(added("Ours"));

    expect(w.fake.subscribeCount).toBe(2);
    await w.expectInSync(KEY);
  });

  it("writes after a read that found a gap during a rate-limit wait", async () => {
    const w = await world();
    await readTrip(w);
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) => {
      if (ms !== 2_000) return realSetTimeout(fn, ms);
      w.fake.editAsOtherClient(KEY, insertNote(S.food, "Unheard"), 0);
      w.fake.editAsOtherClient(KEY, insertNote(S.sights, "Heard"));
      void w.fake
        .flush()
        .then(() => readTrip(w))
        .then(fn);
      return realSetTimeout(() => undefined, 0);
    });
    w.fake.rateLimitNextOps(1);

    expect(await addNote(w, "Ours")).toEqual(added("Ours"));

    await w.expectInSync(KEY);
  });
});

describe("a re-read that fails after an accepted write", () => {
  it("is tried once more", async () => {
    const w = await world();
    await readTrip(w);
    const refresh = vi.spyOn(w.ctx.tripCache, "refresh");
    refresh.mockRejectedValueOnce(new Error("socket"));
    w.fake.editBeforeNextAck(insertNote(S.food, "Theirs"));

    expect(await addNote(w, "Ours")).toEqual(added("Ours"));

    expect(refresh).toHaveBeenCalledTimes(2);
    await w.expectInSync(KEY);
  });

  it("gives up after the second try, saying why", async () => {
    const w = await world();
    await readTrip(w);
    const refresh = vi.spyOn(w.ctx.tripCache, "refresh").mockRejectedValue(new Error("socket"));
    w.fake.editBeforeNextAck(insertNote(S.food, "Theirs"));

    const write = submitOp(w.ctx, KEY, (_entry, submit) => submit(insertNote(S.day2, "Ours")));

    await expect(write).rejects.toMatchObject({ code: "reread_failed" });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps the caller's entry current through later writes of the same call", async () => {
    const w = await world();
    await readTrip(w);
    w.fake.editBeforeNextAck(insertNote(S.food, "Theirs"));
    const note = (id: number) => [{ p: notePath(S.day2, 0), li: noteBlock(id, "Mine\n") }];
    const server = () => ({ ...w.fake.trip(KEY), placeCount: 5 });

    await submitOp(w.ctx, KEY, async (entry, submit) => {
      for (const id of [901, 902, 903]) {
        await submit(note(id));
        expect(entry.snapshot).toEqual(server());
        expect(await w.ctx.tripCache.getEntry(KEY)).toBe(entry);
      }
    });

    expect(w.fake.subscribeCount).toBe(2);
    // The geos from the first load are reused
    expect(w.fake.requestsTo(`/api/tripPlans/${KEY}`)).toHaveLength(1);
  });
});

describe("a server that has not caught up with its own ack", () => {
  it("is asked once more, after a moment, at the same version", async () => {
    const w = await world();
    await readTrip(w);
    const delays = skipBackoff([750]);
    w.fake.refuseNextOpsAsAhead();

    expect(await addNote(w, "Ours")).toEqual(added("Ours"));

    expect(delays).toEqual([750]);
    expect(w.fake.ops.map((op) => [op.sentVersion, op.seq])).toEqual([
      [1, 1],
      [1, 1],
    ]);
    w.expectTrip(untouched, day2Notes("Ours"));
    await w.expectInSync(KEY);
  });

  it("is not asked a third time, and the trip is read again", async () => {
    const w = await world();
    await readTrip(w);
    skipBackoff([750]);
    w.fake.refuseNextOpsAsAhead(2);

    const result = await addNote(w, "Ours");

    expect(result).toEqual({
      isError: true,
      text: "Wanderlog rejected the edit (ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT)\n\nCheck the trip with wanderlog_get_trip, and try again if the change is not there.",
    });
    expect(w.fake.ops).toHaveLength(2);
    expect(w.ctx.pool.has(KEY)).toBe(false);
    w.expectTrip(untouched);
  });

  it("stores the edit once when it had been applied although refused", async () => {
    const w = await world();
    await readTrip(w);
    skipBackoff([750]);
    w.fake.refuseNextOpsAsAhead(1, { applied: true });

    expect(await addNote(w, "Ours")).toEqual(added("Ours"));

    w.expectTrip(untouched, day2Notes("Ours"));
    await w.expectInSync(KEY);
  });

  it("does not take our version backwards on an ack for where the first send landed", async () => {
    const w = await world();
    await readTrip(w);
    const client = w.ctx.pool.get(KEY);
    const ops = insertNote(S.places, "Ours");
    await client.submit(ops, 1);
    await w.remoteEdit(KEY, insertNote(S.day2, "Theirs"));

    await client.submit(ops, 1, client.lastSent);

    expect(client.version).toBe(w.fake.version(KEY));
    expect(client.needsRefetch).toBe(true);
    expect(w.fake.version(KEY)).toBe(3);
  });

  it("does not take another editor's op with the same seq for the ack of a resend", async () => {
    const w = await world();
    await readTrip(w);
    const client = w.ctx.pool.get(KEY);
    let release: (() => void) | undefined;
    // The other editor's ops carry seq 1, as our first does
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, insertNote(S.day2, "Theirs"));
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    let settled = false;
    const sent = client
      .submit(insertNote(S.places, "Ours"), 1, { v: 1, seq: 1, src: "an-earlier-session" })
      .then(() => {
        settled = true;
      });
    await until(() => release !== undefined);
    await w.fake.flush();

    expect(settled).toBe(false);
    release?.();
    await sent;
    expect(client.version).toBe(w.fake.version(KEY));
  });

  it("takes the ack of an op resent from a later session", async () => {
    const w = await world();
    await readTrip(w);
    const first = w.ctx.pool.get(KEY);
    const ops = insertNote(S.places, "Ours");
    await first.submit(ops, 1);
    w.ctx.tripCache.invalidate(KEY);
    await readTrip(w);
    const second = w.ctx.pool.get(KEY);

    await second.submit(ops, 1, first.lastSent);

    expect(second.version).toBe(w.fake.version(KEY));
    expect(w.fake.version(KEY)).toBe(2);
  });
});

describe("a snapshot older than a version already heard of", () => {
  const addThenDrop = async () => {
    const w = await world();
    await readTrip(w);
    await addNote(w, "Ours");
    w.ctx.tripCache.invalidate(KEY);
    const delays = skipBackoff([250, 750]);
    return { w, delays };
  };

  it("is asked for again", async () => {
    const { w, delays } = await addThenDrop();
    w.fake.staleNextSnapshots(2);

    await w.ctx.tripCache.get(KEY);

    await w.expectInSync(KEY);
    expect(delays).toEqual([250, 750]);
    expect(w.fake.staleServed).toBe(2);
  });

  it("is used, and said to be old, when nothing newer comes", async () => {
    const { w, delays } = await addThenDrop();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    w.fake.staleNextSnapshots(3);

    expect(await w.ctx.tripCache.get(KEY)).toEqual(w.fake.tripAt(KEY, 1));

    expect(delays).toEqual([250, 750]);
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      "[wanderdog] Wanderlog is still serving an old copy of a trip; using it.",
    );
  });

  it.each<[string, (w: W) => Promise<unknown>]>([
    ["a snapshot we loaded", () => Promise.resolve()],
    // Never delivered, so the next one shows we have missed something
    [
      "an edit that only showed a gap",
      async (w) => {
        await w.remoteEdit(KEY, insertNote(S.places, "Unheard"), 0);
        await w.remoteEdit(KEY, insertNote(S.places, "Heard"));
      },
    ],
  ])("counts %s as heard of", async (_case, arrange) => {
    const w = await world();
    w.fake.editAsOtherClient(KEY, insertNote(S.places, "Before we looked"));
    await readTrip(w);
    await arrange(w);
    w.ctx.tripCache.invalidate(KEY);
    skipBackoff([250, 750]);
    w.fake.staleNextSnapshots(1);

    await w.ctx.tripCache.get(KEY);

    await w.expectInSync(KEY);
    expect(w.fake.staleServed).toBe(1);
  });

  it("counts an edit from someone else as heard of", async () => {
    const w = await world();
    await readTrip(w);
    await w.remoteEdit(KEY, insertNote(S.places, "Theirs"));
    w.ctx.tripCache.invalidate(KEY);
    skipBackoff([250, 750]);
    w.fake.staleNextSnapshots(1);

    await w.ctx.tripCache.get(KEY);

    await w.expectInSync(KEY);
    expect(w.fake.staleServed).toBe(1);
  });
});

describe("a write of several batches", () => {
  it("keeps its client when a gap and a read come between two of them", async () => {
    const w = await world();
    await readTrip(w);

    await submitOp(w.ctx, KEY, async (_entry, submit) => {
      await submit(insertNote(S.places, "First"));
      await w.remoteEdit(KEY, insertNote(S.day2, "Unheard"), 0);
      await w.remoteEdit(KEY, insertNote(S.day2, "Heard"));
      await w.ctx.tripCache.get(KEY);
      await submit(insertNote(S.places, "Second"));
    });

    expect(w.fake.ops).toHaveLength(2);
    await w.expectInSync(KEY);

    // Once the call is over, a gap is repaired as usual
    await w.remoteEdit(KEY, insertNote(S.day2, "Also unheard"), 0);
    await w.remoteEdit(KEY, insertNote(S.day2, "Also heard"));
    await w.ctx.tripCache.get(KEY);
    await w.expectInSync(KEY);
  });

  it("passes on an error that is not Wanderlog's as it is, though part was saved", async () => {
    const w = await world();
    await readTrip(w);
    const bug = new Error("a bug of ours");

    const call = submitOp(w.ctx, KEY, async (_entry, submit) => {
      await submit(insertNote(S.places, "First"));
      vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation(() => {
        throw bug;
      });
      await submit(insertNote(S.places, "Second"));
    });

    await expect(call).rejects.toBe(bug);
  });
});
