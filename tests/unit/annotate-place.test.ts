import { vi } from "vitest";
import { startWorld } from "../support/harness.ts";
import { KEY, lisbonTrip, placeBlock, S } from "../support/trips.ts";
import {
  blockPath,
  failed,
  ok,
  sentOps,
  toolWorld,
  type ToolWorld,
} from "../support/tool-world.ts";
import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { extractDeltaText } from "../../src/tools/remove-note.ts";
import { buildNoteReplaceDelta, quillLength } from "../../src/tools/shared.ts";
import type { QuillDelta, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";

/** A one-day trip holding a single place whose note starts as `note`. */
function makeCtx(note: string) {
  const place = {
    id: 202,
    type: "place" as const,
    place: { name: "Le Bistrot des Bleus", place_id: "bistrot" },
    text: { ops: [{ insert: note }] },
  };
  const trip = {
    title: "Annotate trip",
    itinerary: {
      sections: [
        {
          id: 10,
          type: "normal",
          mode: "dayPlan",
          heading: "",
          date: "2099-01-01",
          blocks: [place],
        },
      ],
    },
  } as unknown as TripPlan;

  const entry = { snapshot: trip, version: 1, geos: [] };
  const client = {
    isSubscribed: true,
    version: 1,
    submit() {
      this.version++;
      return Promise.resolve();
    },
  };
  const ctx = {
    pool: { get: () => client },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;

  const currentDelta = () =>
    (must(entry.snapshot.itinerary.sections[0]?.blocks[0]) as { text?: QuillDelta }).text;
  const currentNote = () => extractDeltaText(currentDelta());

  return { ctx, currentNote, currentDelta };
}

const annotate = (ctx: AppContext, note: string) =>
  annotatePlace(ctx, { trip_key: "trip", place: "Le Bistrot des Bleus", note });

describe("annotatePlace note replacement", () => {
  it("replaces an existing note instead of appending to it", async () => {
    const { ctx, currentNote } = makeCtx("NOT YET BOOKED — call to reserve\n");

    const result = await annotate(ctx, "BOOKED — 19:30, confirmation on file");

    expect(result.isError).toBeFalsy();
    expect(currentNote()).toBe("BOOKED — 19:30, confirmation on file\n");
  });

  it("sets a note on a place that has none", async () => {
    const { ctx, currentNote } = makeCtx("\n");

    await annotate(ctx, "Book two weeks ahead");

    expect(currentNote()).toBe("Book two weeks ahead\n");
  });

  it("does not duplicate the note when the same annotation is sent twice", async () => {
    const { ctx, currentNote } = makeCtx("\n");

    await annotate(ctx, "Book two weeks ahead");
    await annotate(ctx, "Book two weeks ahead");

    expect(currentNote()).toBe("Book two weeks ahead\n");
  });

  it("keeps a single trailing newline across repeated replacements", async () => {
    const { ctx, currentNote } = makeCtx("first\n");

    await annotate(ctx, "second");
    await annotate(ctx, "third");

    expect(currentNote()).toBe("third\n");
  });

  it("replaces a multi-line note in full", async () => {
    const { ctx, currentNote } = makeCtx("line one\nline two\nline three\n");

    await annotate(ctx, "single replacement line");

    expect(currentNote()).toBe("single replacement line\n");
  });

  it("writes Markdown bold and links as formatted runs", async () => {
    const { ctx, currentDelta } = makeCtx("old\n");

    const result = await annotate(
      ctx,
      "**Option A**\nGPX: [komoot.com](https://www.komoot.com/smarttour/1)",
    );

    expect(result.isError).toBeFalsy();
    expect(currentDelta()?.ops).toEqual([
      { insert: "Option A", attributes: { bold: true } },
      { insert: "\nGPX: " },
      { insert: "komoot.com", attributes: { link: "https://www.komoot.com/smarttour/1" } },
      { insert: "\n" },
    ]);
  });

  it("writes a list over a list, ending in the right line format", async () => {
    const { ctx, currentDelta } = makeCtx("old\n");

    await annotate(ctx, "- a\n  - b");
    await annotate(ctx, "**Neu**\n1. x");

    expect(currentDelta()?.ops).toEqual([
      { insert: "Neu", attributes: { bold: true } },
      { insert: "\nx" },
      { insert: "\n", attributes: { list: "ordered" } },
    ]);
  });
});

describe("buildNoteReplaceDelta", () => {
  it("deletes the existing text and keeps the trailing newline", () => {
    expect(buildNoteReplaceDelta({ ops: [{ insert: "old\n" }] }, "new")).toEqual([
      { delete: 3 },
      { insert: "new" },
    ]);
  });

  it("emits no delete when the note is empty", () => {
    expect(buildNoteReplaceDelta({ ops: [{ insert: "\n" }] }, "new")).toEqual([{ insert: "new" }]);
  });

  it("adds a trailing newline when the existing text has none", () => {
    expect(buildNoteReplaceDelta({ ops: [{ insert: "old" }] }, "new")).toEqual([
      { delete: 3 },
      { insert: "new\n" },
    ]);
  });

  it("handles an absent text field", () => {
    expect(buildNoteReplaceDelta(undefined, "new")).toEqual([{ insert: "new\n" }]);
  });

  it("gives the kept newline the new last line's list format", () => {
    expect(buildNoteReplaceDelta({ ops: [{ insert: "old\n" }] }, "- a\n- b")).toEqual([
      { delete: 3 },
      { insert: "a" },
      { insert: "\n", attributes: { list: "bullet" } },
      { insert: "b" },
      { retain: 1, attributes: { list: "bullet" } },
    ]);
  });

  it("clears a list format the kept newline no longer needs", () => {
    const existing = {
      ops: [{ insert: "a" }, { insert: "\n", attributes: { list: "bullet", indent: 1 } }],
    };
    expect(buildNoteReplaceDelta(existing, "plain")).toEqual([
      { delete: 1 },
      { insert: "plain" },
      { retain: 1, attributes: { list: null, indent: null } },
    ]);
  });

  it("does not double the newline when the note already ends in one", () => {
    expect(buildNoteReplaceDelta({ ops: [{ insert: "old\n" }] }, "new\n")).toEqual([
      { delete: 3 },
      { insert: "new" },
    ]);
  });

  it("deletes an embed along with the text around it", () => {
    // 4 + 1 (embed) + 5 = 10 units; the trailing newline stays, so 9 go.
    // Counting plain-text characters deleted 8 and left "e" behind.
    const existing = {
      ops: [{ insert: "Old " }, { insert: { image: "k" } }, { insert: "note\n" }],
    };
    expect(buildNoteReplaceDelta(existing, "New")).toEqual([{ delete: 9 }, { insert: "New" }]);
  });
});

describe("quillLength", () => {
  it("counts characters for text", () => {
    expect(quillLength({ ops: [{ insert: "abc" }, { insert: "de\n" }] })).toBe(6);
  });

  it("counts an embed as one unit", () => {
    const withEmbed = { ops: [{ insert: "a" }, { insert: { image: "k" } }, { insert: "b\n" }] };
    expect(extractDeltaText(withEmbed)).toBe("ab\n");
    expect(quillLength(withEmbed)).toBe(4);
  });

  it("is zero for an absent or empty delta", () => {
    expect(quillLength(undefined)).toBe(0);
    expect(quillLength({ ops: [] })).toBe(0);
  });
});

describe("annotatePlace through the server", () => {
  const call = (w: ToolWorld, args: Record<string, unknown>) =>
    w.call("wanderlog_annotate_place", { trip_key: KEY, place: "Belem Tower", ...args });
  const reply = (suffix = "") => ok(`Updated Belem Tower in "Lisbon Getaway".${suffix}`);
  const belem = (field: string) => blockPath(S.day1, 0, field);

  it("replaces the note and both times, naming what it replaced as od", async () => {
    const w = await toolWorld();

    const result = await call(w, { note: "Go early", start_time: "10:00", end_time: "11:00" });

    expect(result).toEqual(reply(' Time: 10:00–11:00. Note: "Go early"'));
    expect(sentOps(w)).toEqual([
      [{ p: belem("text"), t: "rich-text", o: [{ delete: 18 }, { insert: "Go early" }] }],
      [
        { p: belem("startTime"), oi: "10:00", od: "14:00" },
        { p: belem("endTime"), oi: "11:00", od: "15:00" },
      ],
    ]);
  });

  it("sends no od for times the place did not have", async () => {
    const w = await toolWorld();

    await call(w, { place: "Castle", start_time: "10:00", end_time: "11:00" });

    expect(sentOps(w)).toStrictEqual([
      [
        { p: blockPath(S.places, 0, "startTime"), oi: "10:00" },
        { p: blockPath(S.places, 0, "endTime"), oi: "11:00" },
      ],
    ]);
  });

  it("changes only start_time when only it is given", async () => {
    const w = await toolWorld();
    expect(await call(w, { start_time: "08:00" })).toEqual(reply(" Time: 08:00–15:00."));
    expect(sentOps(w)).toEqual([[{ p: belem("startTime"), oi: "08:00", od: "14:00" }]]);
  });

  it("changes only end_time when only it is given", async () => {
    const w = await toolWorld();

    const result = await call(w, { end_time: "18:00" });

    expect(result).toEqual(reply(" Time: 14:00–18:00."));
    expect(sentOps(w)).toEqual([[{ p: belem("endTime"), oi: "18:00", od: "15:00" }]]);
  });

  it.each([
    ["x".repeat(60), "x".repeat(60)],
    ["y".repeat(500), "y".repeat(500)],
    [`${"y".repeat(250)}middle${"z".repeat(250)}`, `${"y".repeat(250)}…${"z".repeat(250)}`],
  ])("quotes back a note of %j", async (note, preview) => {
    const w = await toolWorld();
    expect(await call(w, { note })).toEqual(reply(` Note: "${preview}"`));
  });

  it("accepts a note given with trailing blank lines", async () => {
    const w = await toolWorld();
    expect((await call(w, { note: "Early\n\n" })).isError).toBe(false);
  });

  it("annotates a block that is not a place", async () => {
    const w = await toolWorld();

    const result = await call(w, { place: "the flight", note: "Seat 3A" });

    expect(result.isError).toBe(false);
    expect(result.text).toContain('Note: "Seat 3A"');
    expect(sentOps(w).map((ops) => ops.map((op) => op.p))).toEqual([
      [blockPath(S.flights, 0, "text")],
    ]);
  });

  it("does not show a block id in the reply", async () => {
    const w = await toolWorld();
    const result = await call(w, { place: "the flight", note: "Seat 3A" });
    expect(result.text).toContain("Updated TP202 flight in");
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "end_time at the stored start",
      { end_time: "14:00", note: "x" },
      "end_time (14:00) is the start time",
    ],
    ["start_time at the stored end", { start_time: "15:00" }, "start_time (15:00) is the end time"],
  ])("refuses a single %s", async (_what, args, problem) => {
    const w = await toolWorld();
    expect(await call(w, args)).toEqual(
      failed(
        `${problem} already saved on Belem Tower. Nothing was changed.\n\nPass both start_time and end_time to set a new window.`,
      ),
    );
    expect(sentOps(w)).toEqual([]);
  });

  it.each<[Record<string, unknown>, string, string]>([
    [{ end_time: "10:00" }, "14:00", "10:00"],
    [{ start_time: "16:00" }, "16:00", "15:00"],
    [{ start_time: "22:00", end_time: "01:00" }, "22:00", "01:00"],
  ])("takes %j as running overnight, and says so", async (args, start, end) => {
    const w = await toolWorld();
    const result = await call(w, args);
    expect(result.isError).toBe(false);
    expect(result.text).toContain(
      `Time: ${start}–${end} (ends ${end} the next day; if that's not meant, change it).`,
    );
  });

  it.each([
    [{ start_time: "08:00" }, "08:00"],
    [{ end_time: "09:00" }, "ends 09:00"],
  ])("shows %j alone on a place with no times", async (args, times) => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_annotate_place", {
      trip_key: KEY,
      place: "Castle",
      ...args,
    });
    expect(result.text).toContain(`Time: ${times}.`);
  });

  it("moves the whole window when both are given, past the stored one", async () => {
    const w = await toolWorld();
    const result = await call(w, { start_time: "16:00", end_time: "17:00" });
    expect(result.text).toContain("Time: 16:00–17:00.");
  });

  it("asks for something to change", async () => {
    const w = await toolWorld();
    expect(await call(w, {})).toEqual(
      failed("At least one of note, start_time, or end_time must be provided"),
    );
    expect(w.fake.subscribeCount).toBe(0);
  });

  it("says how to recover when nothing matches", async () => {
    const w = await toolWorld();
    expect(await call(w, { place: "Louvre", note: "x" })).toEqual(
      failed(
        'No place matching "Louvre" found in "Lisbon Getaway"\n\nCheck the place name or use wanderlog_get_trip to see what\'s in the itinerary.\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "lisbontripkey" to see all places.',
      ),
    );
    expect(sentOps(w)).toEqual([]);
  });

  it("lists where each duplicate is and changes nothing", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(placeBlock(901, "Castle"));
    must(trip.itinerary.sections[S.food]).blocks.push(placeBlock(902, "Castle"));
    must(trip.itinerary.sections[S.sights]).blocks.push(placeBlock(903, "Castle"));
    must(trip.itinerary.sections[S.sights]).heading = "";
    const w = await toolWorld(trip);

    const result = await call(w, { place: "Castle", note: "x" });

    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      'Multiple places match "Castle":\n  1. Castle (Places to visit)\n  2. Castle (Food)\n  3. Castle (untitled)\n  4. Castle (day 2026-05-04)\n\nRetry with a more specific reference or an ordinal prefix (e.g. "1st Castle").',
    );
    expect(sentOps(w)).toEqual([]);
  });

  it.each<Record<string, unknown>>([
    { note: "Go early" },
    { start_time: "10:00" },
    { end_time: "16:00" },
  ])("does not report success when %j did not take", async (args) => {
    // The write is acked but our snapshot never receives it
    const w = await toolWorld();
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation(() => undefined);
    expect(await call(w, args)).toEqual(failed("Updated place fields could not be verified"));
  });

  it("does not report success when the place is gone after the write", async () => {
    const w = await toolWorld();
    const { snapshot } = await w.ctx.tripCache.getEntry(KEY);
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation(() => {
      must(snapshot.itinerary.sections[S.day1]).blocks.shift();
    });
    expect(await call(w, { start_time: "10:00" })).toEqual(
      failed("Updated place could not be verified"),
    );
  });

  it("does not write times to a place removed after its note", async () => {
    const w = await toolWorld();
    const { snapshot } = await w.ctx.tripCache.getEntry(KEY);
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation(() => {
      must(snapshot.itinerary.sections[S.day1]).blocks.shift();
    });
    expect(await call(w, { note: "x", start_time: "10:00" })).toEqual(
      failed("Place moved or was removed"),
    );
    expect(sentOps(w)).toHaveLength(1);
  });

  it.each(["start_time", "end_time"])("asks for %s as HH:mm", async (field) => {
    const w = await toolWorld();
    for (const value of ["9:00", "x09:00", "09:000"]) {
      const result = await call(w, { [field]: value });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("must be HH:mm");
    }
  });

  it("refuses an empty trip_key or place", async () => {
    const w = await startWorld();
    for (const args of [{ trip_key: "" }, { place: "" }]) {
      const result = await w.call("wanderlog_annotate_place", {
        trip_key: KEY,
        place: "x",
        ...args,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Input validation error");
    }
  });
});

describe("a stored time that is not a time", () => {
  // Never trust a block's shape: this one would read as 09:00 if turned into text
  it("is not shown as one in the reply", async () => {
    const trip = lisbonTrip();
    const castle = must(trip.itinerary.sections[S.places]?.blocks[0]);
    Object.assign(castle, { startTime: ["09:00"] });
    const w = await startWorld(trip);

    const result = await w.call("wanderlog_annotate_place", {
      trip_key: KEY,
      place: "Castle",
      end_time: "11:00",
    });

    expect(result.text).toBe('Updated Castle in "Lisbon Getaway". Time: ends 11:00.');
  });
});
