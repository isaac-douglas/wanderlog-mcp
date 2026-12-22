import { describe, expect, it } from "vitest";
import { applyStrict, rebase, type Component } from "../../support/json0-document.ts";

// The fake is the oracle for every other e2e test, so its strictness is tested too.
const doc = {
  title: "Trip",
  list: ["a", "b"],
  text: { ops: [{ insert: "hello\n" }] },
};

describe("fake server's op validation", () => {
  it.each<[string, Component]>([
    ["wrong od", { p: ["title"], od: "Other", oi: "New" }],
    ["od of a missing key", { p: ["nope"], od: "x" }],
    ["oi over an existing key without od", { p: ["title"], oi: "New" }],
    ["wrong ld", { p: ["list", 0], ld: "b" }],
    ["li past the end", { p: ["list", 3], li: "c" }],
    ["lm past the end", { p: ["list", 0], lm: 2 }],
    ["missing parent", { p: ["budget", "expenses", 0], li: {} }],
    ["unknown op shape", { p: ["title"], r: "x" }],
    ["delta past the text", { p: ["text"], t: "rich-text", o: [{ delete: 7 }] }],
    ["unknown subtype", { p: ["text"], t: "nope", o: [] }],
  ])("rejects %s", (_name, component) => {
    expect(() => applyStrict(doc, [component])).toThrow(/^Invalid op/);
  });

  it("applies a batch all-or-nothing", () => {
    const ops = [
      { p: ["list", 0], ld: "a" },
      { p: ["list", 0], ld: "a" },
    ];
    expect(() => applyStrict(doc, ops)).toThrow("ld does not match");
    expect(doc.list).toEqual(["a", "b"]);
  });

  it("composes rich text and rebases a stale insert past an earlier one", () => {
    const mine = [{ p: ["list", 1], li: "mine" }];
    const theirs = [{ p: ["list", 0], li: "theirs" }];
    expect(applyStrict(applyStrict(doc, theirs), rebase(mine, theirs)).list).toEqual([
      "theirs",
      "a",
      "mine",
      "b",
    ]);
    const edit = [{ p: ["text"], t: "rich-text", o: [{ retain: 5 }, { insert: "!" }] }];
    expect(applyStrict(doc, edit).text).toEqual({ ops: [{ insert: "hello!\n" }] });
  });
});
