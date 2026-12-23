import { describe, expect, it } from "vitest";
import { composeDelta, quillText, replaceInDelta, type DeltaOp } from "../../src/rich-text.ts";

const t = (insert: string): DeltaOp => ({ insert });
const bold = (insert: string): DeltaOp => ({ insert, attributes: { bold: true } });
const link = (insert: string, href = "https://m.example"): DeltaOp => ({
  insert,
  attributes: { link: href },
});
const url = (href: string): DeltaOp => link(href, href);
const bullet: DeltaOp = { insert: "\n", attributes: { list: "bullet" } };
const image: DeltaOp = { insert: { image: "k" } };

/** The document after the first `old` in it is replaced with `markdown`. */
function edit(document: DeltaOp[], old: string, markdown: string): DeltaOp[] {
  const text = document.map((op) => (typeof op.insert === "string" ? op.insert : "￼")).join("");
  return composeDelta(document, replaceInDelta(document, text.indexOf(old), old.length, markdown));
}

describe("replaceInDelta – formatting of the replacement", () => {
  it.each<[string, DeltaOp[], string, string, DeltaOp[]]>([
    ["inside a bold run", [bold("old town"), t("\n")], "old", "new", [bold("new town"), t("\n")]],
    [
      "inside a link",
      [link("the museum"), t("\n")],
      "museum",
      "tower",
      [link("the tower"), t("\n")],
    ],
    [
      "across the start of a link, from plain text",
      [t("see "), link("map"), t("\n")],
      "see map",
      "open it",
      [t("open it\n")],
    ],
    [
      "across the end of a link",
      [link("map"), t(" now\n")],
      "map now",
      "plan",
      [link("plan"), t("\n")],
    ],
    [
      "leaving the unchanged words around it as they were",
      [t("Visit "), link("Tate"), t(" at 10\n")],
      "Visit Tate at 10",
      "Visit Tate at 11",
      [t("Visit "), link("Tate"), t(" at 11\n")],
    ],
    [
      "leaving an unchanged bold ending as it was",
      [t("an old "), bold("tram"), t("\n")],
      "old tram",
      "new tram",
      [t("an new "), bold("tram"), t("\n")],
    ],
    [
      "adding words after a link it matched whole",
      [link("museum"), t("\n")],
      "museum",
      "museum shop",
      [link("museum shop"), t("\n")],
    ],
    [
      "adding words before a link it matched whole",
      [link("museum"), t("\n")],
      "museum",
      "the museum",
      [link("the museum"), t("\n")],
    ],
    [
      "adding words after plain text that runs into a link",
      [t("see "), link("map"), t("\n")],
      "see map",
      "see map today",
      [t("see "), link("map"), t(" today\n")],
    ],
    [
      "adding words after bold text",
      [t("a "), bold("big"), t(" dog\n")],
      "a big",
      "a big red",
      [t("a "), bold("big red"), t(" dog\n")],
    ],
    [
      "given its own formatting",
      [bold("old"), t("\n")],
      "old",
      "[new](https://n.example)",
      [{ insert: "new", attributes: { bold: true, link: "https://n.example" } }, t("\n")],
    ],
    [
      "adding formatting to the same words",
      [t("old town\n")],
      "old",
      "**old**",
      [bold("old"), t(" town\n")],
    ],
    ["deleting across runs", [t("a "), bold("b"), t(" c\n")], "a b ", "", [t("c\n")]],
    [
      "without splitting a character outside the BMP",
      [bold("😀"), t(" x\n")],
      "😀 x",
      "😁 x",
      [bold("😁"), t(" x\n")],
    ],
    [
      "after an embed",
      [image, bold("noon"), t("\n")],
      "noon",
      "one",
      [image, bold("one"), t("\n")],
    ],
    ["from a line's newline", [t("a"), bullet, t("b\n")], "\nb", " c", [t("a c\n")]],
    [
      "with a line break inside a list item",
      [t("x foo bar"), bullet],
      "foo",
      "a\nb",
      [t("x a"), bullet, t("b bar"), bullet],
    ],
    [
      "with a line break on a plain line below a list",
      [t("a"), bullet, t("bc\n")],
      "c",
      "x\ny",
      [t("a"), bullet, t("bx\ny\n")],
    ],
    [
      "from the run it starts in, not the unchanged one before",
      [t("a "), bold("b"), t("\n")],
      "a b",
      "a c",
      [t("a "), bold("c"), t("\n")],
    ],
    [
      "inserting inside a link the match began before",
      [t("see "), link("museum"), t("\n")],
      "see museum",
      "see muse-um",
      [t("see "), link("muse-um"), t("\n")],
    ],
    ["with a line break and no newline after it", [t("ab")], "b", "c\nd", [t("ac\nd")]],
  ])("%s", (_what, document, old, markdown, expected) => {
    expect(edit(document, old, markdown)).toEqual(expected);
  });

  it("changes nothing when the words are the same", () => {
    expect(replaceInDelta([bold("old town\n")], 0, 3, "old")).toEqual([]);
    expect(replaceInDelta([bold("old town\n")], 0, 3, "**old**")).toEqual([]);
  });

  it("has no text for an op that inserts nothing", () => {
    expect(quillText([{ retain: 2 }, t("a"), image])).toBe("a￼");
  });

  it("counts no position for an op that inserts nothing", () => {
    expect(replaceInDelta([{ retain: 2 }, t("ab\n")], 1, 1, "c")).toEqual([
      { retain: 1 },
      { delete: 1 },
      { insert: "c" },
    ]);
  });

  it("adds a repeat of the words it replaces", () => {
    expect(edit([t("ha\n")], "ha", "haha")).toEqual([t("haha\n")]);
  });

  it("deletes nothing for a pure insertion", () => {
    expect(replaceInDelta([t("tram\n")], 0, 4, "tram 15")).toStrictEqual([
      { retain: 4 },
      { insert: " 15" },
    ]);
  });

  it.each<[string, DeltaOp[], string, string, DeltaOp[]]>([
    ["after a link", [t("a "), link("b")], "a b", "a b c", [t("a "), link("b"), t(" c")]],
    [
      "inside a URL",
      [url("https://a.example/tram")],
      "tram",
      "trams",
      [url("https://a.example/trams")],
    ],
  ])("edits text that ends the document %s", (_what, document, old, markdown, expected) => {
    expect(edit(document, old, markdown)).toEqual(expected);
  });

  it("sends only the part that differs", () => {
    expect(replaceInDelta([t("tram 15 goes\n")], 0, 7, "bus 15")).toEqual([
      { delete: 4 },
      { insert: "bus" },
    ]);
  });
});

describe("replaceInDelta – a bare URL", () => {
  const a = "https://a.example/tram";
  const document = [t("at "), url(a), t(" daily\n")];

  it.each<[string, string, string, DeltaOp[]]>([
    [
      "follows a correction inside it",
      "tram",
      "bus",
      [t("at "), url("https://a.example/bus"), t(" daily\n")],
    ],
    ["follows an extension", a, `${a}/15`, [t("at "), url(`${a}/15`), t(" daily\n")]],
    ["follows a cut", "/tram", "", [t("at "), url("https://a.example"), t(" daily\n")]],
    [
      "is replaced by another",
      a,
      "https://b.example",
      [t("at "), url("https://b.example"), t(" daily\n")],
    ],
    ["goes when plain words replace all of it", a, "the stop", [t("at the stop daily\n")]],
    [
      "does not spread to words added after it",
      a,
      `${a} (closed)`,
      [t("at "), url(a), t(" (closed) daily\n")],
    ],
    [
      "follows a correction in its middle",
      "example",
      "sample",
      [t("at "), url("https://a.sample/tram"), t(" daily\n")],
    ],
    [
      "takes in an extension quoted with the words before it",
      `at ${a}`,
      `at ${a}/15`,
      [t("at "), url(`${a}/15`), t(" daily\n")],
    ],
    ["goes with it when it is deleted", `${a} `, "", [t("at daily\n")]],
  ])("%s", (_what, old, markdown, expected) => {
    expect(edit(document, old, markdown)).toEqual(expected);
  });

  it("keeps the other formatting while it follows", () => {
    const boldUrl = { insert: a, attributes: { link: a, bold: true } };
    expect(edit([boldUrl, t("\n")], "tram", "bus")).toEqual([
      {
        insert: "https://a.example/bus",
        attributes: { link: "https://a.example/bus", bold: true },
      },
      t("\n"),
    ]);
  });
});
