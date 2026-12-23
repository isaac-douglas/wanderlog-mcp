import { KEY, lisbonTrip, noteBlock, placeBlock, S, text } from "../support/trips.ts";
import {
  blockPath,
  checklist,
  failed,
  ok,
  sentOps,
  toolWorld,
  type ToolWorld,
} from "../support/tool-world.ts";
import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { Block, TripPlan } from "../../src/types.ts";
import { editNote, findEditTargets } from "../../src/tools/edit-note.ts";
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
// findEditTargets — note blocks
// ---------------------------------------------------------------------------

describe("findEditTargets — note blocks", () => {
  it("finds a note block by substring", () => {
    const trip = fresh(mixedBlocksTrip);
    const results = findEditTargets(trip, "nakamise");
    expect(results).toHaveLength(1);
    expect(must(results[0]).kind).toBe("rich-text");
    expect(must(results[0]).preview).toContain("Note:");
    expect(must(results[0]).preview).toContain("Nakamise");
  });

  it("is case-insensitive", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "SUNSCREEN");
    expect(results).toHaveLength(1);
  });

  it("returns empty array for no match", () => {
    const trip = fresh(checklistTrip);
    expect(findEditTargets(trip, "xyz_impossible")).toHaveLength(0);
  });

  it("returns correct fieldPath for note block", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "sunscreen");
    expect(results).toHaveLength(1);
    const target = must(results[0]);
    expect(target.fieldPath).toContain("text");
    expect(target.fieldPath).toContain("blocks");
  });

  it("records correct offset for note match", () => {
    const trip = fresh(mixedBlocksTrip);
    const results = findEditTargets(trip, "Check out the");
    expect(results).toHaveLength(1);
    const target = must(results[0]);
    expect(target.offset).toBe(0);
    expect(target.matchedLen).toBe("Check out the".length);
  });

  it("detects cross-boundary match (span two ops)", () => {
    const trip = fresh(mixedBlocksTrip);
    // "Check out the Nakamise" spans op[0] ("Check out the ") and op[1] ("Nakamise...")
    const results = findEditTargets(trip, "Check out the Nakamise");
    expect(results).toHaveLength(1);
    const target = must(results[0]);
    if (target.kind !== "rich-text") throw new Error("expected rich-text");
    expect(target.crossesBoundary).toBe(true);
  });

  it("does not flag as cross-boundary when match is within one op", () => {
    const trip = fresh(mixedBlocksTrip);
    const results = findEditTargets(trip, "Nakamise shopping street");
    expect(results).toHaveLength(1);
    const target = must(results[0]);
    if (target.kind !== "rich-text") throw new Error("expected rich-text");
    expect(target.crossesBoundary).toBe(false);
  });

  it("filters by day", () => {
    const trip = fresh(checklistTrip);
    const onDay1 = findEditTargets(trip, "sunscreen", "day 1");
    expect(onDay1).toHaveLength(1);
    const onDay2 = findEditTargets(trip, "sunscreen", "day 2");
    expect(onDay2).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// findEditTargets — place annotations
// ---------------------------------------------------------------------------

describe("findEditTargets — place annotations", () => {
  it("finds place annotation text", () => {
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
                id: 50,
                type: "place",
                place: {
                  name: "Sensō-ji",
                  place_id: "ChIJyyy",
                  geometry: { location: { lat: 35.71, lng: 139.79 } },
                },
                text: { ops: [{ insert: "Arrive before 9am to avoid crowds.\n" }] },
              },
            ],
          },
        ],
      },
    };
    const results = findEditTargets(trip, "avoid crowds");
    expect(results).toHaveLength(1);
    expect(must(results[0]).kind).toBe("rich-text");
    expect(must(results[0]).preview).toContain("Sensō-ji");
    expect(must(results[0]).label).toContain("Sensō-ji");
  });

  it("skips place blocks with no text annotation", () => {
    const trip = fresh(checklistTrip);
    // Park Güell has no text annotation
    const results = findEditTargets(trip, "Park");
    expect(results).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// findEditTargets — checklist blocks
// ---------------------------------------------------------------------------

describe("findEditTargets — checklist blocks", () => {
  it("finds checklist title", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "Packing list");
    expect(results).toHaveLength(1);
    expect(must(results[0]).kind).toBe("plain");
    expect(must(results[0]).label).toBe("checklist title");
    expect(must(results[0]).preview).toContain("Packing list");
  });

  it("finds checklist item text", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "Book tickets online");
    expect(results).toHaveLength(1);
    expect(must(results[0]).kind).toBe("rich-text");
    expect(must(results[0]).label).toBe("checklist item");
  });

  it("finds checklist item case-insensitively", () => {
    const trip = fresh(checklistTrip);
    expect(findEditTargets(trip, "PACK COMFORTABLE")).toHaveLength(1);
  });

  it("plain target stores correct oldValue and offset", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "Packing");
    expect(results).toHaveLength(1);
    const target = must(results[0]);
    if (target.kind !== "plain") throw new Error("expected plain");
    expect(target.oldValue).toBe("Packing list");
    expect(target.offset).toBe(0);
    expect(target.matchedLen).toBe("Packing".length);
  });
});

// ---------------------------------------------------------------------------
// editNote handler
// ---------------------------------------------------------------------------

describe("editNote", () => {
  it("returns not-found when no match", async () => {
    const { ctx } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "xyz_no_match",
      new_text: "replacement",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("not found");
  });

  it("returns ambiguous list when multiple matches", async () => {
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "placeList",
            heading: "Notes",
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
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "book",
      new_text: "reserve",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("matches 2 notes");
    expect(submittedOps).toHaveLength(0);
  });

  it("edits a note block with rich-text op", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "sunscreen",
      new_text: "Neutrogena SPF 50",
    });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("Updated note");
    expect(must(result.content[0]).text).toContain("sunscreen");
    expect(must(result.content[0]).text).toContain("Neutrogena SPF 50");
    expect(submittedOps).toHaveLength(1);
    const op = must(submittedOps[0])[0] as { t: string; o: unknown[] };
    expect(op.t).toBe("rich-text");
    const deltaOps = op.o as Record<string, unknown>[];
    expect(deltaOps.some((d) => "delete" in d)).toBe(true);
    expect(deltaOps.some((d) => d["insert"] === "Neutrogena SPF 50")).toBe(true);
  });

  it("edits a checklist title with plain oi/od op", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "Packing list",
      new_text: "Pre-trip checklist",
    });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("checklist title");
    expect(submittedOps).toHaveLength(1);
    const op = must(submittedOps[0])[0] as { od: unknown; oi: unknown };
    expect(op.od).toBe("Packing list");
    expect(op.oi).toBe("Pre-trip checklist");
  });

  it("edits a checklist item with rich-text op", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "Book tickets online",
      new_text: "Buy tickets at the gate",
    });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("checklist item");
    expect(submittedOps).toHaveLength(1);
    const op = must(submittedOps[0])[0] as { t: string };
    expect(op.t).toBe("rich-text");
  });

  it("rejects cross-boundary match with clear error", async () => {
    const { ctx, submittedOps } = makeFakeContext(mixedBlocksTrip);
    // "Check out the Nakamise" spans two ops
    const result = await editNote(ctx, {
      trip_key: "hxziqupjjlmrfrxw",
      old_text: "Check out the Nakamise",
      new_text: "Visit the",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("formatting boundary");
    expect(submittedOps).toHaveLength(0);
  });

  it("respects day filter", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "sunscreen",
      new_text: "sunblock",
      day: "day 2",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("not found");
    expect(submittedOps).toHaveLength(0);
  });

  it("retains text before match (offset > 0)", async () => {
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
            blocks: [{ id: 10, type: "note", text: { ops: [{ insert: "Please book early.\n" }] } }],
          },
        ],
      },
    };
    const { ctx, submittedOps } = makeFakeContext(trip);
    await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "book",
      new_text: "reserve",
    });
    expect(submittedOps).toHaveLength(1);
    const deltaOps = (must(submittedOps[0])[0] as { o: Record<string, unknown>[] }).o;
    // Should have a retain for "Please " prefix
    expect(deltaOps[0]).toMatchObject({ retain: "Please ".length });
    expect(deltaOps.some((d) => d["insert"] === "reserve")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Place-ref normalization (Feature 3) — tested via resolvePlaceRef
// ---------------------------------------------------------------------------

describe("place-ref punctuation normalization", () => {
  it("matches hyphenated canonical name against unhyphenated ref", async () => {
    const { resolvePlaceRef } = await import("../../src/resolvers/place-ref.ts");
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
                id: 1,
                type: "place",
                place: {
                  name: "Roppongi Hills - Tokyo City View",
                  place_id: "ChIJabc",
                  geometry: { location: { lat: 35.66, lng: 139.73 } },
                },
              },
            ],
          },
        ],
      },
    };
    const result = resolvePlaceRef(trip, "Roppongi Hills Tokyo City View");
    expect(result.kind).toBe("unique");
  });

  it("still matches exact hyphenated name", async () => {
    const { resolvePlaceRef } = await import("../../src/resolvers/place-ref.ts");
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
                id: 1,
                type: "place",
                place: {
                  name: "Roppongi Hills - Tokyo City View",
                  place_id: "ChIJabc",
                  geometry: { location: { lat: 35.66, lng: 139.73 } },
                },
              },
            ],
          },
        ],
      },
    };
    const result = resolvePlaceRef(trip, "Roppongi Hills - Tokyo City View");
    expect(result.kind).toBe("unique");
  });
});

describe("editNote through the server", () => {
  const edit = (w: ToolWorld, old_text: string, new_text: string, day?: string) =>
    w.call("wanderlog_edit_note", { trip_key: KEY, old_text, new_text, ...(day ? { day } : {}) });
  const updated = (what: string, from: string, to: string) =>
    ok(`Updated ${what} in "Lisbon Getaway". Changed "${from}" → "${to}".`);
  const delta = (section: number, block: number, o: object[]) => ({
    p: blockPath(section, block, "text"),
    t: "rich-text",
    o,
  });

  it.each<[string, string, string, object, string]>([
    [
      "the middle of a note",
      "TRAM 15",
      "bus",
      delta(S.day1, 1, [{ retain: 5 }, { delete: 7 }, { insert: "bus" }]),
      "note",
    ],
    [
      "the start of a place annotation, without a retain",
      "Buy tickets",
      "_Book_",
      delta(S.day1, 0, [{ delete: 11 }, { insert: "Book", attributes: { italic: true } }]),
      '"Belem Tower" annotation',
    ],
    [
      "text away entirely",
      " online",
      "",
      delta(S.day1, 0, [{ retain: 11 }, { delete: 7 }]),
      '"Belem Tower" annotation',
    ],
    [
      "a checklist item",
      "transit",
      "- metro",
      {
        p: blockPath(S.day1, 3, "items", 0, "text"),
        t: "rich-text",
        o: [{ retain: 4 }, { delete: 7 }, { insert: "- metro" }],
      },
      "checklist item",
    ],
    [
      "part of a checklist title",
      "ONE",
      "1",
      { p: blockPath(S.day1, 3, "title"), od: "Day one", oi: "Day 1" },
      "checklist title",
    ],
    [
      "the middle of a checklist title",
      "y o",
      "Y O",
      { p: blockPath(S.day1, 3, "title"), od: "Day one", oi: "DaY One" },
      "checklist title",
    ],
  ])("edits %s", async (_what, from, to, op, label) => {
    const w = await toolWorld();

    expect(await edit(w, from, to)).toEqual(updated(label, from.trim(), to || "(empty)"));
    expect(sentOps(w)).toEqual([[op]]);
  });

  it("shortens long and multi-line text in the reply", async () => {
    const trip = lisbonTrip();
    const long = `${"a".repeat(30)}\n${"b".repeat(40)}`;
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(900, `${long}\n`));
    const w = await toolWorld(trip);

    expect(await edit(w, long, "c".repeat(60))).toEqual(
      updated("note", `${"a".repeat(30)} ${"b".repeat(26)}…`, "c".repeat(60)),
    );
  });

  it("previews each match, flattened and cut at sixty characters", async () => {
    const trip = lisbonTrip();
    const day = must(trip.itinerary.sections[S.day2]);
    day.blocks.push(
      noteBlock(900, `zz ${"n".repeat(57)}\n`),
      noteBlock(901, `zz ${"n".repeat(58)}\n`),
      placeBlock(902, "Kiosk", { text: text("zz one\nzz two\n") }),
      checklist(903, "zz title", ["zz item"]),
      checklist(904, undefined, ["zz last"]),
    );
    const w = await toolWorld(trip);

    const result = await edit(w, "zz", "x");

    expect(result).toEqual(
      failed(
        `"zz" matches 6 notes:\n  1. Note: "zz ${"n".repeat(57)}"\n  2. Note: "zz ${"n".repeat(54)}…"\n  3. "Kiosk" annotation: "zz one zz two"\n  4. Checklist title: "zz title"\n  5. Checklist item: "zz item"\n  (1 more…)\n\nCall again with a more specific substring to identify the one you want.`,
      ),
    );
    expect(sentOps(w)).toEqual([]);
  });

  it("lists exactly five matches without a remainder line", async () => {
    const trip = lisbonTrip();
    const day = must(trip.itinerary.sections[S.day2]);
    for (let i = 0; i < 5; i++) day.blocks.push(noteBlock(900 + i, `zz ${String(i)}\n`));
    const w = await toolWorld(trip);

    const lines = [0, 1, 2, 3, 4]
      .map((i) => `  ${String(i + 1)}. Note: "zz ${String(i)}"`)
      .join("\n");
    expect(await edit(w, "zz", "x")).toEqual(
      failed(
        `"zz" matches 5 notes:\n${lines}\n\nCall again with a more specific substring to identify the one you want.`,
      ),
    );
  });

  it("searches only the day asked for", async () => {
    const w = await toolWorld();
    expect(await edit(w, "tram", "bus", "day 2")).toEqual(failed("Note 'tram' not found"));
    expect(await edit(w, "tram 15", "bus 15", "day 1")).toEqual(
      updated("note", "tram 15", "bus 15"),
    );
  });

  const bolded = [
    { insert: "see " },
    { insert: "map", attributes: { bold: true } },
    { insert: "\n" },
  ];

  it.each<[string, object[], string, boolean]>([
    ["ends where bold begins", bolded, "see ", false],
    ["starts where bold begins", bolded, "map", false],
    ["spans the start of bold", bolded, "e map", true],
    ["follows an embed", [{ insert: { image: "k" } }, { insert: "see map\n" }], "see map", false],
  ])("knows whether a match that %s crosses a run", (_what, ops, query, crosses) => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push({ id: 900, type: "note", text: { ops } });
    expect(findEditTargets(trip, query, "day 2")).toMatchObject([{ crossesBoundary: crosses }]);
  });

  it("tolerates text that is missing", () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(
      { id: 900, type: "note" },
      { id: 901, type: "note", text: {} },
      { id: 902, type: "checklist", items: [{ id: 1 }] },
      { id: 903, type: "divider" },
    );
    expect(findEditTargets(trip, "Stryker", "day 2")).toEqual([]);
  });

  it.each(["object", "Stryker"])("does not find %j inside an embedded image", (query) => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push({
      id: 900,
      type: "note",
      text: { ops: [{ insert: { image: "k" } }, { insert: "see map\n" }] },
    });
    expect(findEditTargets(trip, query, "day 2")).toEqual([]);
  });

  it("keeps a replacement's line breaks and dashes literal rather than making a list", async () => {
    const w = await toolWorld();

    await edit(w, "tram 15", "- metro\nor bus");

    expect(sentOps(w)).toEqual([
      [delta(S.day1, 1, [{ retain: 5 }, { delete: 7 }, { insert: "- metro\nor bus" }])],
    ]);
  });

  it.each<[string, Block, string, string]>([
    ["in a note", noteBlock(900, "zz then ZZ\n"), "note", 'Note: "zz then ZZ"'],
    ["that overlap", noteBlock(900, "zzz\n"), "note", 'Note: "zzz"'],
    [
      "in a checklist title",
      checklist(900, "zz or zz", []),
      "checklist title",
      'Checklist title: "zz or zz"',
    ],
  ])("does not pick one of two matches %s", async (_what, block, label, preview) => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(block);
    const w = await toolWorld(trip);

    const result = await edit(w, "zz", "x");

    expect(result).toEqual(
      failed(
        `"zz" occurs 2 times in one ${label}, and nothing was changed:\n  ${preview}\n\nCall again with a longer substring, including some of the text around the one you mean.`,
      ),
    );
    expect(sentOps(w)).toEqual([]);
  });

  it("replaces the right characters after a dotted capital I", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(900, "İstanbul tour\n"));
    const w = await toolWorld(trip);

    await edit(w, "tour", "walk");

    expect(sentOps(w)).toEqual([
      [delta(S.day2, 0, [{ retain: 9 }, { delete: 4 }, { insert: "walk" }])],
    ]);
  });

  it.each([
    ["a query holding the dotted capital itself", "İstanbul tour\n", "İSTANBUL", 0, 8],
    ["a final sigma", "ΟΔΟΣ ΑΘΗΝΑΣ\n", "οδος", 0, 4],
    ["a character outside the BMP before it", "😀 İ tour\n", "tour", 5, 4],
  ])("measures the match in the stored text for %s", (_what, value, query, offset, matchedLen) => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(900, value));
    expect(findEditTargets(trip, query, "day 2")).toMatchObject([{ offset, matchedLen }]);
  });

  it.each(["i", "\u0307stanbul"])("does not match %j, half of a dotted capital", (query) => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(900, "İstanbul\n"));
    expect(findEditTargets(trip, query, "day 2")).toEqual([]);
  });

  it("replaces the right part of a checklist title after a dotted capital I", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks.push(checklist(900, "İstanbul tour", []));
    const w = await toolWorld(trip);

    await edit(w, "tour", "walk");

    expect(sentOps(w)).toEqual([
      [{ p: blockPath(S.day2, 0, "title"), od: "İstanbul tour", oi: "İstanbul walk" }],
    ]);
  });

  it.each<Record<string, unknown>>([{ trip_key: "" }, { old_text: "" }])(
    "refuses %j",
    async (args) => {
      const w = await toolWorld();
      const result = await w.call("wanderlog_edit_note", {
        trip_key: KEY,
        old_text: "tram",
        new_text: "bus",
        ...args,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Input validation error");
    },
  );
});
