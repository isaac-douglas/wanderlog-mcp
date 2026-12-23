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

describe("replaceInDelta – punctuation and partial edits around a bare URL", () => {
  const a = "https://a.example/tram";
  const menu = "http://foo.com/menu";

  it.each<[string, DeltaOp[], string, string, DeltaOp[]]>([
    ["a full stop after it", [url(a), t("\n")], a, `${a}.`, [url(a), t(".\n")]],
    ["a full stop quoted with its end", [url(a), t("\n")], "tram", "tram.", [url(a), t(".\n")]],
    [
      "a comma before the next word",
      [url(a), t(" x\n")],
      `${a} x`,
      `${a}, x`,
      [url(a), t(", x\n")],
    ],
    [
      "a bracket closing the text around it",
      [t("("), url(a), t("\n")],
      a,
      `${a})`,
      [t("("), url(a), t(")\n")],
    ],
    [
      "a new scheme on part of it",
      [url(menu), t("\n")],
      "http://foo.com",
      "https://foo.com",
      [url("https://foo.com/menu"), t("\n")],
    ],
    [
      "a new scheme quoted with the words before",
      [t("at "), url(menu), t("\n")],
      "at http://foo.com",
      "at https://foo.com",
      [t("at "), url("https://foo.com/menu"), t("\n")],
    ],
    [
      "words replacing its end",
      [url(a), t("\n")],
      "tram",
      "bus (closed)",
      [url("https://a.example/bus"), t(" (closed)\n")],
    ],
    [
      "a change starting before it",
      [t("at "), url(menu), t("\n")],
      "at http:",
      "on https:",
      [t("on "), url("https://foo.com/menu"), t("\n")],
    ],
    ["words replacing its start", [url(a), t("\n")], "https:", "see", [t("see//a.example/tram\n")]],
    ["words before it", [url(a), t("\n")], a, `see ${a}`, [t("see "), url(a), t("\n")]],
    ["text glued on after it", [url(a), t(" x\n")], " x", "/x", [url(a), t("/x\n")]],
    [
      "a second URL",
      [url(a), t("\n")],
      a,
      `${a} and https://b.example.`,
      [url(a), t(" and "), url("https://b.example"), t(".\n")],
    ],
    [
      "the words between two of them",
      [url(a), t(" or "), url(menu), t("\n")],
      "tram or http",
      "bus, https",
      [url("https://a.example/bus"), t(", "), url("https://foo.com/menu"), t("\n")],
    ],
    [
      "a labelled link typed into it",
      [url(a), t("\n")],
      "tram",
      "[x](https://b.example)",
      [url("https://a.example/"), link("x", "https://b.example"), t("\n")],
    ],
    [
      "another label, when its target ends in a slash",
      [link("https://a.io", "https://a.io/"), t("\n")],
      "a.io",
      "b.io",
      [url("https://b.io"), t("\n")],
    ],
    [
      "words after it, when its target ends in a slash",
      [link("https://a.io", "https://a.io/"), t("\n")],
      "https://a.io",
      "https://a.io, then",
      [link("https://a.io", "https://a.io/"), t(", then\n")],
    ],
    [
      "a label given to it that ends as it did",
      [url(a), t("\n")],
      a,
      `[tram](${a})`,
      [link("tram", a), t("\n")],
    ],
    [
      "a label given to it that starts as it did",
      [url(a), t("\n")],
      a,
      `[https](${a})`,
      [link("https", a), t("\n")],
    ],
    [
      "a change running from one into the next",
      [url(a), t(" "), url(menu), t("\n")],
      "tram h",
      "bus h",
      [url("https://a.example/bus"), t(" "), url(menu), t("\n")],
    ],
  ])("links only the URL after %s", (_what, document, old, markdown, expected) => {
    expect(edit(document, old, markdown)).toEqual(expected);
  });

  it("changes nothing for the same URL whose target ends in a slash", () => {
    const document = [link("https://a.io", "https://a.io/")];
    expect(replaceInDelta(document, 0, 12, "https://a.io")).toEqual([]);
  });
});

describe("replaceInDelta – which line a new line break ends like", () => {
  const items = [t("a"), bullet, t("b\n")];

  it.each<[string, string, DeltaOp[]]>([
    ["the first changed line's", "x\ny", [t("x"), bullet, t("y\n")]],
    ["not an unchanged earlier one's", "a\nx\ny", [t("a"), bullet, t("x\ny\n")]],
  ])("is %s", (_what, markdown, expected) => {
    expect(edit(items, "a\nb", markdown)).toEqual(expected);
  });
});

describe("replaceInDelta – links that are not a bare URL's", () => {
  const a = "https://a.example/tram";
  const b = "https://b.example";

  it.each<[string, DeltaOp[], string, string, DeltaOp[]]>([
    [
      "a mail link written as its own address",
      [link("mailto:a@b.co", "mailto:a@b.co"), t("\n")],
      "b.co",
      "c.co",
      [link("mailto:a@c.co", "mailto:a@b.co"), t("\n")],
    ],
    [
      "a label that is a URL other than its target",
      [link("https://a.io"), t("\n")],
      "a.io",
      "b.io",
      [link("https://b.io"), t("\n")],
    ],
    [
      "a labelled link between two URLs",
      [url(a), t(" "), link("museum"), t(" "), url(b), t("\n")],
      "museum",
      "tower",
      [url(a), t(" "), link("tower"), t(" "), url(b), t("\n")],
    ],
    [
      "a labelled link directly after a URL",
      [url(a), link("museum"), t("\n")],
      "museum",
      "tower",
      [url(a), link("tower"), t("\n")],
    ],
    [
      "a label whose text runs on into a URL",
      [link("Tate"), t(" "), url(a), t("\n")],
      "Tate htt",
      "Louvre x",
      [link("Louvre x"), t("ps://a.example/tram\n")],
    ],
  ])("leaves %s as a label", (_what, document, old, markdown, expected) => {
    expect(edit(document, old, markdown)).toEqual(expected);
  });

  it("keeps a typed label apart from a typed URL", () => {
    expect(edit([url(a), t("\n")], "tram", `[x](https://n.example) ${b}`)).toEqual([
      url("https://a.example/"),
      link("x", "https://n.example"),
      t(" "),
      url(b),
      t("\n"),
    ]);
  });
});

describe("replaceInDelta – the ops for a URL that changes", () => {
  const menu = "http://foo.com/menu";
  const next = "https://foo.com/menu";

  it("retargets what is kept in one op each side, and stops there", () => {
    expect(
      replaceInDelta([t("at "), url(menu), t(" daily\n")], 3, 14, "https://foo.com"),
    ).toStrictEqual([
      { retain: 3 },
      { delete: 14 },
      { insert: "https://foo.com", attributes: { link: next } },
      { retain: 5, attributes: { link: next } },
    ]);
  });

  it("writes no retain before a change at the start", () => {
    expect(replaceInDelta([url(menu)], 7, 3, "bar")).toStrictEqual([
      { retain: 7, attributes: { link: "http://bar.com/menu" } },
      { delete: 3 },
      { insert: "bar", attributes: { link: "http://bar.com/menu" } },
      { retain: 9, attributes: { link: "http://bar.com/menu" } },
    ]);
  });

  it("removes a link with null, and leaves text that had none alone", () => {
    expect(replaceInDelta([url(menu), t(" x\n")], 0, 5, "see ")).toStrictEqual([
      { delete: 5 },
      { insert: "see " },
      { retain: 14, attributes: { link: null } },
    ]);
  });
});

describe("replaceInDelta – a URL the edit does not change", () => {
  const map = "https://maps.x/y";
  const dc = "https://en.wikipedia.org/wiki/Washington,_D.C.";

  it.each<[string, DeltaOp[], string, string, DeltaOp[]]>([
    [
      "text glued on after it",
      [url(map), t(" (closed)\n")],
      " (closed)",
      "—closed",
      [url(map), t("—closed\n")],
    ],
    [
      "a change after its final full stop",
      [t("See "), url(dc), t(" is\n")],
      " is",
      ", is",
      [t("See "), url(dc), t(", is\n")],
    ],
    [
      "words replaced before an emoji against it",
      [t("Go 📍"), url(map), t(" now\n")],
      `Go 📍${map}`,
      `Visit 📍${map}`,
      [t("Visit 📍"), url(map), t(" now\n")],
    ],
    [
      "a label replaced against it",
      [t("Map:"), url(map), t("\n")],
      `Map:${map}`,
      `Karte:${map}`,
      [t("Karte:"), url(map), t("\n")],
    ],
    [
      "a change before it, keeping its final full stop",
      [t("See "), url(dc), t("\n")],
      `See ${dc}`,
      `Read ${dc}`,
      [t("Read "), url(dc), t("\n")],
    ],
    [
      "a change before it, without retyping it",
      [t("a "), bold("b "), url(dc), t("\n")],
      `a b ${dc}`,
      `z b ${dc}`,
      [t("z "), bold("b "), url(dc), t("\n")],
    ],
  ])("keeps its link through %s", (_what, document, old, markdown, expected) => {
    expect(edit(document, old, markdown)).toEqual(expected);
  });
});

describe("replaceInDelta – a link with stray punctuation", () => {
  it("is still retargeted by label", () => {
    const stray = "https://a.io/x.";
    expect(edit([link("here", stray), t("\n")], "here", "[here](https://a.io/x)")).toEqual([
      link("here", "https://a.io/x"),
      t("\n"),
    ]);
  });
});

describe("replaceInDelta – what is typed right against a URL", () => {
  const map = "https://maps.x/y";

  it("keeps its link when only the character before it changes", () => {
    expect(edit([t("See "), url(map), t("\n")], `See ${map}`, `See:${map}`)).toEqual([
      t("See:"),
      url(map),
      t("\n"),
    ]);
  });

  it("unlinks it when the match starts with it, as typing that would", () => {
    expect(edit([url(map), t("\n")], map, `x${map}`)).toEqual([t(`x${map}\n`)]);
  });
});
