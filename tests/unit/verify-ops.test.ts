import { describe, expect, it } from "vitest";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { reanchorOps, verifyOps, type Verdict } from "../../src/ot/verify.ts";
import type { TripPlan } from "../../src/types.ts";

const doc = (value: object) => value as TripPlan;
const item = (id: number, extra: object = {}) => ({ id, ...extra });
const trip = (...items: object[]) => doc({ title: "T", list: items });
const [a, b, c, x] = [item(1), item(2), item(3), item(9)];

const add: Json0Op[] = [{ p: ["list", 1], li: x }];
const remove: Json0Op[] = [{ p: ["list", 0], ld: a }];
const move: Json0Op[] = [{ p: ["list", 0], lm: 2 }];
const rename: Json0Op[] = [{ p: ["title"], od: "T", oi: "New" }];
const note = (text: string) => item(1, { text: { ops: [{ insert: `${text}\n` }] } });
const type: Json0Op[] = [{ p: ["list", 0, "text"], t: "rich-text", o: [{ insert: "a" }] }];

describe("verifyOps", () => {
  it.each<[string, TripPlan, Json0Op[], TripPlan, Verdict]>([
    ["an insert that is there", trip(a), add, trip(a, x), "present"],
    ["an insert among others' changes", trip(a), add, trip(c, x, b), "present"],
    ["an insert that is not there", trip(a), add, trip(a, c), "missing"],
    ["an insert stored twice", trip(a), add, trip(a, x, x), "duplicated"],
    ["a removal that happened", trip(a, b), remove, trip(c, b), "present"],
    ["a removal that did not", trip(a, b), remove, trip(a, b, c), "missing"],
    ["a move that happened", trip(a, b, c), move, trip(b, x, c, a), "present"],
    ["a move that did not", trip(a, b, c), move, trip(a, x, b, c), "missing"],
    ["a move beside another one", trip(a, b, c), move, trip(c, b, a), "unclear"],
    ["a move of an item since removed", trip(a, b, c), move, trip(b, c), "present"],
    ["a field that was set", trip(a), rename, doc({ title: "New", list: [] }), "present"],
    ["a field left as it was", trip(a), rename, trip(a), "missing"],
    ["a field set to something else", trip(a), rename, doc({ title: "Theirs" }), "unclear"],
    ["a note edit that happened", trip(note("b")), type, trip(note("ab"), x), "present"],
    ["a note edit that did not", trip(note("b")), type, trip(note("b")), "missing"],
    [
      "an edit beside another field's",
      trip(note("b")),
      type,
      trip(
        item(1, {
          text: { ops: [{ insert: "ab\n" }] },
          startTime: "09:00",
        }),
      ),
      "present",
    ],
    ["a note edit on a removed item", trip(note("b")), type, trip(), "unclear"],
    ["an edit of a list that is gone", trip(a), add, doc({ title: "T" }), "unclear"],
    ["a field of an object that is gone", trip(note("b")), type, doc({ list: "junk" }), "unclear"],
    ["one change of two", trip(a), [...add, ...rename], trip(a, x), "unclear"],
    ["ops that change nothing", trip(a), [], trip(b), "present"],
  ])("judges %s", (_case, before, ops, now, verdict) => {
    expect(verifyOps(before, ops, now)).toBe(verdict);
  });

  // A list of strings has no ids to follow
  it("compares a list without ids as a whole", () => {
    const before = doc({ keys: ["a"] });
    const ops = [{ p: ["keys", 1], li: "b" }];
    expect(verifyOps(before, ops, doc({ keys: ["a", "b"] }))).toBe("present");
    expect(verifyOps(before, ops, doc({ keys: ["a"] }))).toBe("missing");
  });

  // Items without an id cannot be told apart, so a list of them is one value
  it.each<[string, unknown[]]>([
    ["objects without ids", [{ n: 1 }]],
    ["nulls", [null]],
  ])("compares a list of %s as a whole", (_case, rows) => {
    const before = doc({ rows });
    const ops = [{ p: ["rows", 1], li: { n: 2 } }];
    expect(verifyOps(before, ops, before)).toBe("missing");
    expect(verifyOps(before, ops, doc({ rows: [...rows, { n: 2 }] }))).toBe("present");
  });

  it.each<[string, TripPlan, Json0Op]>([
    ["a list into text", trip(a), { p: ["list"], od: [a], oi: "junk" }],
    ["text into a list", doc({ list: "junk" }), { p: ["list"], od: "junk", oi: [a] }],
    ["an object into nothing", doc({ o: { k: 1 } }), { p: ["o"], od: { k: 1 }, oi: null }],
    ["nothing into an object", doc({ o: null }), { p: ["o"], od: null, oi: { k: 1 } }],
  ])("judges an op that turns %s", (_case, before, op) => {
    expect(verifyOps(before, [op], before)).toBe("missing");
    expect(verifyOps(before, [op], applyOp(before, [op]))).toBe("present");
  });

  it("follows items with text ids", () => {
    const before = doc({ list: [] });
    const ops = [{ p: ["list", 0], li: { id: "q" } }];
    expect(verifyOps(before, ops, doc({ list: [{ id: "q", more: 1 }] }))).toBe("present");
  });
});

describe("reanchorOps", () => {
  const section = (id: number, ...blocks: object[]) => ({ id, blocks });
  const plan = (...sections: object[]) => doc({ sections });
  const inSection = (op: object, ...rest: (string | number)[]) =>
    ({ ...op, p: ["sections", 0, "blocks", ...rest] }) as Json0Op;

  it.each<[string, TripPlan, Json0Op[], TripPlan, (string | number)[][]]>([
    [
      "an append to the end of the grown list, in the section's new place",
      plan(section(1, a)),
      [inSection({ li: x }, 1)],
      plan(section(2), section(1, b, c, a)),
      [["sections", 1, "blocks", 3]],
    ],
    [
      "a field of the block it has just appended",
      plan(section(1, a)),
      [inSection({ li: x }, 1), inSection({ oi: ["k"] }, 1, "imageKeys")],
      plan(section(1, a, b)),
      [
        ["sections", 0, "blocks", 2],
        ["sections", 0, "blocks", 2, "imageKeys"],
      ],
    ],
    [
      "a removal to where its item has moved",
      plan(section(1, a, b)),
      [inSection({ ld: b }, 1)],
      plan(section(1, c, x, b)),
      [["sections", 0, "blocks", 2]],
    ],
    [
      "a move in an untouched list",
      plan(section(1, a, b)),
      [inSection({ lm: 1 }, 0)],
      plan(section(3), section(1, a, b)),
      [["sections", 1, "blocks", 0]],
    ],
    [
      "an edit of an untouched block that has moved",
      plan(section(1, a)),
      [inSection({ oi: "09:00" }, 0, "startTime")],
      plan(section(1, b, a)),
      [["sections", 0, "blocks", 1, "startTime"]],
    ],
  ])("rewrites %s", (_case, before, ops, now, paths) => {
    const moved = reanchorOps(before, ops, now);
    expect(moved).toEqual(ops.map((op, i) => ({ ...op, p: paths[i] })));
    expect(verifyOps(now, moved ?? [], applyOp(now, moved ?? []))).toBe("present");
  });

  it.each<[string, TripPlan, Json0Op, TripPlan]>([
    ["its section was removed", plan(section(1, a)), inSection({ li: x }, 1), plan(section(2))],
    [
      "it inserts between items of a list that changed",
      plan(section(1, a, b)),
      inSection({ li: x }, 1),
      plan(section(1, a, c, b)),
    ],
    [
      "it moves within a list that changed",
      plan(section(1, a, b)),
      inSection({ lm: 1 }, 0),
      plan(section(1, a, b, c)),
    ],
    [
      "the item to remove was edited",
      plan(section(1, a)),
      inSection({ ld: a }, 0),
      plan(section(1, item(1, { startTime: "09:00" }))),
    ],
    [
      "the item to remove is gone",
      plan(section(1, a)),
      inSection({ ld: a }, 0),
      plan(section(1, b)),
    ],
    [
      "the block to edit was changed",
      plan(section(1, a)),
      inSection({ oi: "09:00" }, 0, "startTime"),
      plan(section(1, item(1, { startTime: "10:00" }))),
    ],
    [
      "it replaces an item of a list that changed",
      plan(section(1, a)),
      inSection({ ld: a, li: x }, 0),
      plan(section(1, a, b)),
    ],
    [
      "the list to append to is no longer a list",
      plan(section(1, a)),
      inSection({ li: x }, 1),
      doc({ sections: [{ id: 1, blocks: "junk" }] }),
    ],
    [
      "it removes from a list without ids that changed elsewhere",
      doc({ sections: [{ id: 1, blocks: [1, 2] }] }),
      inSection({ ld: 1 }, 0),
      doc({ sections: [{ id: 1, blocks: [1, 3] }] }),
    ],
  ])("refuses when %s", (_case, before, op, now) => {
    expect(reanchorOps(before, [op], now)).toBeUndefined();
  });

  it("keeps the index in a list without ids only while it is unchanged", () => {
    const before = doc({ rows: [{ n: [1] }] });
    const ops = [{ p: ["rows", 0, "n", 0], ld: 1 }];
    expect(reanchorOps(before, ops, before)).toEqual(ops);
    expect(reanchorOps(before, ops, doc({ rows: [{ n: [2] }] }))).toBeUndefined();
  });
});

describe("a note stored as a bare list of runs", () => {
  const list = (last: string) => [{ insert: "Gate " }, { insert: last }];
  const runs = (last: string) => doc({ text: list(last) });
  const edit: Json0Op[] = [{ p: ["text"], od: list("B2\n"), oi: list("C7\n") }];

  it("is judged missing while a later run still reads as before", () => {
    expect(verifyOps(runs("B2\n"), edit, runs("B2\n"))).toBe("missing");
  });
});

describe("a removal of something another editor has since changed", () => {
  it("is judged not to have happened", () => {
    const before = trip(a, b);
    expect(verifyOps(before, remove, trip(item(1, { startTime: "09:00" }), b))).toBe("missing");
  });
});

describe("reanchorOps when what held the change is gone", () => {
  it.each<[string, TripPlan, Json0Op, TripPlan]>([
    [
      "the list holding the item",
      trip(item(1, { done: false })),
      { p: ["list", 0, "done"], od: false, oi: true },
      doc({ title: "T" }),
    ],
    [
      "an object two levels up",
      doc({ budget: { amount: { value: 1 } } }),
      { p: ["budget", "amount", "value"], od: 1, oi: 2 },
      doc({}),
    ],
  ])("gives up on %s", (_case, before, op, now) => {
    expect(reanchorOps(before, [op], now)).toBeUndefined();
  });
});
