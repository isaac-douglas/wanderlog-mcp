import { KEY, lisbonTrip, noteBlock, S } from "../support/trips.ts";
import {
  blockPath,
  failed,
  ok,
  sentOps,
  toolWorld,
  type ToolWorld,
} from "../support/tool-world.ts";
import { vi } from "vitest";
import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { TripPlan } from "../../src/types.ts";
import { extractPlainText, findNoteMatches, removeNote } from "../../src/tools/remove-note.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";
import { must } from "../support/must.ts";

function fresh(trip: TripPlan): TripPlan {
  return structuredClone(trip);
}

function makeFakeContext(trip: TripPlan): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
  invalidateCount: { value: number };
} {
  const submittedOps: Json0Op[][] = [];
  const invalidateCount = { value: 0 };
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };

  const ctx = {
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
      get: () => Promise.resolve(entry.snapshot),
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => {
        invalidateCount.value++;
      },
    },
  } as unknown as AppContext;

  return { ctx, submittedOps, invalidateCount };
}

// ---------------------------------------------------------------------------
// extractPlainText
// ---------------------------------------------------------------------------

describe("extractPlainText", () => {
  it("joins all insert strings from delta ops", () => {
    const block = {
      id: 1,
      type: "note" as const,
      text: {
        ops: [
          { insert: "Check out the " },
          { insert: "Nakamise shopping street", attributes: { link: "https://example.com" } },
          { insert: " before heading to the temple.\n" },
        ],
      },
    };
    expect(extractPlainText(block)).toBe(
      "Check out the Nakamise shopping street before heading to the temple.\n",
    );
  });

  it("skips embed ops (non-string inserts)", () => {
    const block = {
      id: 1,
      type: "note" as const,
      text: {
        ops: [
          { insert: "Before " },
          { insert: { image: "https://example.com/img.jpg" } as unknown as string },
          { insert: "after\n" },
        ],
      },
    };
    expect(extractPlainText(block)).toBe("Before after\n");
  });

  it("handles unicode checkbox characters and brackets", () => {
    const block = {
      id: 1,
      type: "note" as const,
      text: {
        ops: [
          { insert: "☑ Pre-departure checklist\n" },
          { insert: "[ ] Book Pokemon Cafe Tokyo\n" },
          { insert: "[ ] opens 31 days ahead, sells out in minutes\n" },
        ],
      },
    };
    const text = extractPlainText(block);
    expect(text).toContain("☑");
    expect(text.toLowerCase()).toContain("pre-departure checklist");
    expect(text.toLowerCase()).toContain("book pokemon cafe tokyo");
    expect(text.toLowerCase()).toContain("opens 31 days ahead");
  });

  it("returns empty string for missing text", () => {
    expect(extractPlainText({ id: 1, type: "note" as const })).toBe("");
  });

  it("returns empty string for empty ops array", () => {
    expect(extractPlainText({ id: 1, type: "note" as const, text: { ops: [] } })).toBe("");
  });
});

// ---------------------------------------------------------------------------
// findNoteMatches
// ---------------------------------------------------------------------------

describe("findNoteMatches", () => {
  it("returns empty array when no notes match", () => {
    const trip = fresh(checklistTrip);
    const result = findNoteMatches(trip, "xyz_impossible_match");
    expect(result).toHaveLength(0);
  });

  it("finds a matching note case-insensitively", () => {
    const trip = fresh(checklistTrip);
    const result = findNoteMatches(trip, "SUNSCREEN");
    expect(result).toHaveLength(1);
    expect(must(result[0]).plainText).toContain("sunscreen");
  });

  it("finds notes with multi-op rich-text deltas (mixed-blocks fixture)", () => {
    const trip = fresh(mixedBlocksTrip);
    const result = findNoteMatches(trip, "nakamise");
    expect(result).toHaveLength(1);
    expect(must(result[0]).plainText).toContain("Nakamise");
  });

  it("returns correct sectionIndex and blockIndex", () => {
    const trip = fresh(checklistTrip);
    const result = findNoteMatches(trip, "sunscreen");
    expect(result).toHaveLength(1);
    const { sectionIndex, blockIndex } = must(result[0]);
    const section = must(trip.itinerary.sections[sectionIndex]);
    const block = must(section.blocks[blockIndex]);
    expect(block.type).toBe("note");
  });

  it("filters by day when day is specified", () => {
    const trip = fresh(checklistTrip);
    // The sunscreen note is on 2026-06-01 (day 1)
    const onDay1 = findNoteMatches(trip, "sunscreen", "day 1");
    expect(onDay1).toHaveLength(1);

    const onDay2 = findNoteMatches(trip, "sunscreen", "day 2");
    expect(onDay2).toHaveLength(0);
  });

  it("returns multiple matches when substring is broad", () => {
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "placeList",
            heading: "Places to visit",
            date: null,
            blocks: [
              { id: 10, type: "note", text: { ops: [{ insert: "Book the restaurant early\n" }] } },
              { id: 11, type: "note", text: { ops: [{ insert: "Book tickets online\n" }] } },
            ],
          },
        ],
      },
    };
    const result = findNoteMatches(trip, "book");
    expect(result).toHaveLength(2);
  });

  it("finds notes with unicode checkboxes via substring match", () => {
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "dayPlan",
            heading: "",
            date: "2026-06-01",
            blocks: [
              {
                id: 99,
                type: "note",
                text: {
                  ops: [
                    { insert: "☑ Pre-departure checklist\n" },
                    { insert: "[ ] Book Pokemon Cafe Tokyo\n" },
                    { insert: "[ ] opens 31 days ahead, sells out in minutes\n" },
                  ],
                },
              },
            ],
          },
        ],
      },
    };
    expect(findNoteMatches(trip, "Pre-departure checklist")).toHaveLength(1);
    expect(findNoteMatches(trip, "Book Pokemon Cafe Tokyo")).toHaveLength(1);
    expect(findNoteMatches(trip, "opens 31 days ahead, sells out in minutes")).toHaveLength(1);
  });

  it("ignores non-note blocks", () => {
    const trip = fresh(checklistTrip);
    // "Park" is a place name, not a note — should not match
    const result = findNoteMatches(trip, "Park Güell");
    expect(result).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// removeNote handler
// ---------------------------------------------------------------------------

describe("removeNote", () => {
  it("returns not-found error when no notes match", async () => {
    const { ctx } = makeFakeContext(checklistTrip);
    const result = await removeNote(ctx, {
      trip_key: "checklisttripkey",
      text: "xyz_no_match_at_all",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("not found");
  });

  it("removes the matching note and returns confirmation", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await removeNote(ctx, {
      trip_key: "checklisttripkey",
      text: "sunscreen",
    });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("Removed note");
    expect(must(result.content[0]).text).toContain("sunscreen");
    expect(submittedOps).toHaveLength(1);
    // The op must be an ld (list delete) — never expose raw paths in the response
    const op = must(submittedOps[0])[0] as { p: unknown[]; ld: unknown };
    expect(op.ld).toBeDefined();
    expect((op.ld as { type: string }).type).toBe("note");
  });

  it("returns ambiguous list when multiple notes match", async () => {
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "placeList",
            heading: "Places to visit",
            date: null,
            blocks: [
              { id: 10, type: "note", text: { ops: [{ insert: "Book the restaurant early\n" }] } },
              { id: 11, type: "note", text: { ops: [{ insert: "Book tickets online\n" }] } },
            ],
          },
        ],
      },
    };
    const { ctx, submittedOps } = makeFakeContext(trip);
    const result = await removeNote(ctx, { trip_key: "checklisttripkey", text: "book" });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("matches 2 notes");
    expect(must(result.content[0]).text).toContain("Book the restaurant");
    expect(must(result.content[0]).text).toContain("Book tickets");
    expect(submittedOps).toHaveLength(0);
  });

  it("respects day filter in handler", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    // sunscreen note is on day 1 — filtering by day 2 should give not-found
    const result = await removeNote(ctx, {
      trip_key: "checklisttripkey",
      text: "sunscreen",
      day: "day 2",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("not found");
    expect(submittedOps).toHaveLength(0);
  });
});

describe("removeNote through the server", () => {
  const remove = (w: ToolWorld, text: string, day?: string) =>
    w.call("wanderlog_remove_note", { trip_key: KEY, text, ...(day ? { day } : {}) });

  /** Day 2 holds these notes. */
  function withNotes(...values: string[]) {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(
      ...values.map((value, i) => noteBlock(900 + i, `${value}\n`)),
    );
    return trip;
  }
  const more = "Call again with a more specific substring to identify the one you want.";

  it.each([
    ["z".repeat(60), "z".repeat(60)],
    [`z\n${"z".repeat(59)}`, `z ${"z".repeat(55)}…`],
  ])("removes the whole note %j and previews it", async (value, preview) => {
    const trip = withNotes(value);
    const w = await toolWorld(trip);

    expect(await remove(w, "zz")).toEqual(ok(`Removed note "${preview}" from "Lisbon Getaway".`));
    expect(sentOps(w)).toEqual([[{ p: blockPath(S.day2, 0), ld: noteBlock(900, `${value}\n`) }]]);
  });

  it.each([
    [5, ""],
    [6, "\n  (1 more…)"],
  ])("lists at most five of %i matches", async (count, suffix) => {
    const names = ["a", "b", "c", "d", "e", "f"].slice(0, count);
    const w = await toolWorld(withNotes(...names.map((n) => `zz ${n}`)));
    const lines = names
      .slice(0, 5)
      .map((n, i) => `  ${String(i + 1)}. "zz ${n}"`)
      .join("\n");

    expect(await remove(w, "zz")).toEqual(
      failed(`"zz" matches ${String(count)} notes:\n${lines}${suffix}\n\n${more}`),
    );
    expect(sentOps(w)).toEqual([]);
  });

  it("searches only the day asked for", async () => {
    const w = await toolWorld(withNotes("zz here"));
    expect(await remove(w, "zz", "day 1")).toEqual(failed("Note 'zz' not found"));
    expect((await remove(w, "zz", "day 2")).isError).toBe(false);
  });

  it("leaves text on places alone", async () => {
    const w = await toolWorld();
    expect(await remove(w, "Buy tickets")).toEqual(failed("Note 'Buy tickets' not found"));
    expect(sentOps(w)).toEqual([]);
  });

  it("does not report success if the note is still there", async () => {
    const w = await toolWorld();
    vi.spyOn(w.ctx.tripCache, "applyLocalOp").mockImplementation(() => undefined);
    expect(await remove(w, "tram 15")).toEqual(failed("Removed note is still present"));
  });

  it.each<Record<string, unknown>>([{ trip_key: "" }, { text: "" }])("refuses %j", async (args) => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_remove_note", {
      trip_key: KEY,
      text: "tram",
      ...args,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
