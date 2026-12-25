import { addedNote, KEY, lisbonTrip, S } from "../support/trips.ts";
import { blockPath, ok, sentOps, toolWorld } from "../support/tool-world.ts";
import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { WanderlogError } from "../../src/errors.ts";
import { addNote, addNoteInputSchema } from "../../src/tools/add-note.ts";
import type { TripPlan } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { must } from "../support/must.ts";

function makeFakeContext(trip: TripPlan): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
} {
  const submittedOps: Json0Op[][] = [];
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };
  const ctx = {
    userId: 3656632,
    pool: {
      get: () => ({
        isSubscribed: true,
        version: 1,
        submit(ops: Json0Op[]) {
          submittedOps.push(ops);
          return Promise.resolve();
        },
      }),
    },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;
  return { ctx, submittedOps };
}

describe("addNoteInputSchema", () => {
  const base = { trip_key: "T", text: "Remember the tickets" };

  it("accepts zero, one, or both targets", () => {
    expect(addNoteInputSchema.safeParse(base).success).toBe(true);
    expect(addNoteInputSchema.safeParse({ ...base, day: "day 1" }).success).toBe(true);
    expect(addNoteInputSchema.safeParse({ ...base, section: "Notes" }).success).toBe(true);
    expect(addNoteInputSchema.safeParse({ ...base, day: "day 1", section: "Notes" }).success).toBe(
      true,
    );
  });

  it("rejects empty target strings", () => {
    expect(addNoteInputSchema.safeParse({ ...base, day: "" }).success).toBe(false);
    expect(addNoteInputSchema.safeParse({ ...base, section: "" }).success).toBe(false);
  });
});

describe("addNote section targeting", () => {
  it("defaults to Places to visit when no target is provided", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "No target",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("places to visit");
    expect(must(submittedOps[0]?.[0]).p).toEqual(["itinerary", "sections", 1, "blocks", 1]);
  });

  it("lets section override day when both targets are provided", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "Two targets",
      day: "day 1",
      section: "Notes",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain('section "Notes"');
    expect(must(submittedOps[0]?.[0]).p).toEqual(["itinerary", "sections", 0, "blocks", 0]);
  });

  it("adds a note to a named undated section case-insensitively", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "Keep passport copies here",
      section: "notes",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain('section "Notes"');
    expect(submittedOps).toHaveLength(1);
    expect(submittedOps[0]).toHaveLength(1);
    expect(must(submittedOps[0])[0]).toMatchObject({
      p: ["itinerary", "sections", 0, "blocks", 0],
      li: { type: "note", text: { ops: [{ insert: "Keep passport copies here\n" }] } },
    });
  });

  it("cannot leave a blank note when a follow-up submit would fail", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const client = (
      ctx.pool as unknown as { get: () => { submit: (ops: Json0Op[]) => Promise<void> } }
    ).get();
    const submitOnce = client.submit;
    (ctx.pool as unknown as { get: () => unknown }).get = () => ({
      ...client,
      async submit(ops: Json0Op[]) {
        if (submittedOps.length > 0) throw new WanderlogError("WebSocket closed", "ws_closed");
        await submitOnce(ops);
      },
    });

    const result = await addNote(ctx, { trip_key: "T", text: "Bring cash", day: "day 1" });

    expect(result.isError).toBeUndefined();
    const entry = await ctx.tripCache.getEntry("T");
    const note = must(entry.snapshot.itinerary.sections[2]?.blocks.at(-1));
    expect(note).toMatchObject({ type: "note", text: { ops: [{ insert: "Bring cash\n" }] } });
  });

  it("adds a note to Places to visit when explicitly targeted", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "General trip reminder",
      section: "Places to visit",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain('section "Places to visit"');
    expect(must(submittedOps[0]?.[0]).p).toEqual(["itinerary", "sections", 1, "blocks", 1]);
  });

  it("rejects an unknown section without submitting operations", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "Unknown destination",
      section: "Does not exist",
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain('Section "Does not exist" not found');
    expect(submittedOps).toHaveLength(0);
  });

  it("allows a non-dayPlan section even when it has a date", async () => {
    const trip = structuredClone(checklistTrip);
    must(trip.itinerary.sections[0]).date = "2026-06-01";
    const { ctx, submittedOps } = makeFakeContext(trip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "Keep this in Notes",
      section: "Notes",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain('section "Notes"');
    expect(must(submittedOps[0]?.[0]).p).toEqual(["itinerary", "sections", 0, "blocks", 0]);
  });

  it("rejects a dayPlan section even when it has no date", async () => {
    const trip = structuredClone(checklistTrip);
    must(trip.itinerary.sections[2]).date = null;
    const { ctx, submittedOps } = makeFakeContext(trip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "Use the day target instead",
      section: "Arrival day",
    });

    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("is a dated section");
    expect(must(result.content[0]).text).toContain('"day" parameter');
    expect(submittedOps).toHaveLength(0);
  });

  it("preserves day targeting", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await addNote(ctx, {
      trip_key: "T",
      text: "Day-level reminder",
      day: "day 1",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("day 2026-06-01");
    expect(must(submittedOps[0]?.[0]).p).toEqual(["itinerary", "sections", 2, "blocks", 3]);
  });
});

describe("addNote through the server", () => {
  it.each([
    ["x".repeat(60), "x".repeat(60)],
    ["y".repeat(500), "y".repeat(500)],
    [`${"y".repeat(250)}middle${"z".repeat(250)}`, `${"y".repeat(250)}…${"z".repeat(250)}`],
  ])("writes %j in one op and quotes it back", async (value, preview) => {
    const w = await toolWorld();

    const result = await w.call("wanderlog_add_note", {
      trip_key: KEY,
      text: value,
      day: "day 2",
    });

    expect(result).toEqual(ok(`Added note "${preview}" to day 2026-05-04 in "Lisbon Getaway".`));
    expect(sentOps(w)).toEqual([[{ p: blockPath(S.day2, 0), li: addedNote(value) }]]);
  });

  it("appends to Places to visit by default", async () => {
    const w = await toolWorld();

    const result = await w.call("wanderlog_add_note", { trip_key: KEY, text: "Hi" });

    expect(result).toEqual(ok('Added note "Hi" to places to visit in "Lisbon Getaway".'));
    expect(sentOps(w)).toEqual([[{ p: blockPath(S.places, 2), li: addedNote("Hi") }]]);
  });

  it("fails before reading the trip when the user is unknown", async () => {
    const { ctx } = makeFakeContext(checklistTrip);
    delete ctx.userId;
    const result = await addNote(ctx, { trip_key: "T", text: "x" });
    expect(result).toEqual({
      content: [{ type: "text", text: "User ID not available — auth probe has not completed" }],
      isError: true,
    });
  });

  it.each(["trip_key", "text", "day", "section"])("refuses an empty %s", async (field) => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_add_note", { trip_key: KEY, text: "x", [field]: "" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
    expect(sentOps(w)).toEqual([]);
  });

  it("says a note belongs on a day, not on the day's section", async () => {
    const w = await toolWorld();
    const { snapshot } = await w.ctx.tripCache.getEntry(KEY);
    must(snapshot.itinerary.sections[S.day1]).heading = "Arrival";

    const result = await w.call("wanderlog_add_note", {
      trip_key: KEY,
      text: "x",
      section: "Arrival",
    });

    expect(result).toEqual({
      isError: true,
      text: 'Section "Arrival" is a dated section. Use the "day" parameter to add a note to an itinerary day.',
    });
  });

  it("does not call a heading two lists share missing", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.sights]).heading = "Food";
    const w = await toolWorld(trip);

    const result = await w.call("wanderlog_add_note", {
      trip_key: KEY,
      text: "x",
      section: "Food",
    });

    expect(result).toEqual({
      isError: true,
      text: 'Section "Food" is ambiguous: 2 sections have that heading. Nothing was added.\n\nNo tool can tell them apart. Ask the user to rename one in Wanderlog and retry, or add to another list, or to a day with "day".',
    });
    w.expectTrip(w.before);
  });
});
