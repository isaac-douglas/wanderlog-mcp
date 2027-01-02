import { describe, expect, it } from "vitest";
import { applyOp } from "../../src/ot/apply.ts";
import {
  replaceInDelta,
  deltaOps,
  composeDelta,
  deltaPlainText,
  deltaToMarkdown,
  markdownToDelta,
  NOTE_MARKDOWN_HINT,
} from "../../src/rich-text.ts";
import type { TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";

/** A note as Wanderlog's editor stores it after formatting by hand. */
const handFormattedNote = {
  ops: [
    { insert: "🥾 ~10km / ↗️ 700m\n" },
    { attributes: { bold: true }, insert: "Option A: Aiguillette des Posettes. " },
    { insert: "\n📋 Breiter Rücken.\n\nKomoot: " },
    { insert: "komoot.com", attributes: { link: "https://www.komoot.com/smarttour/36747079" } },
    { insert: "\n" },
  ],
};

describe("markdownToDelta", () => {
  it("leaves plain text as a single insert", () => {
    expect(markdownToDelta("Book two weeks ahead\n")).toEqual([
      { insert: "Book two weeks ahead\n" },
    ]);
  });

  it("turns **bold** into a bold run", () => {
    expect(markdownToDelta("Go **early** please")).toEqual([
      { insert: "Go " },
      { insert: "early", attributes: { bold: true } },
      { insert: " please" },
    ]);
  });

  it("turns [label](url) into a linked run", () => {
    expect(markdownToDelta("GPX: [komoot.com](https://www.komoot.com/smarttour/1)")).toEqual([
      { insert: "GPX: " },
      { insert: "komoot.com", attributes: { link: "https://www.komoot.com/smarttour/1" } },
    ]);
  });

  it("links bare URLs without swallowing trailing punctuation", () => {
    expect(markdownToDelta("See https://example.com/a.")).toEqual([
      { insert: "See " },
      { insert: "https://example.com/a", attributes: { link: "https://example.com/a" } },
      { insert: "." },
    ]);
  });

  it("combines bold and link", () => {
    expect(markdownToDelta("**[Map](https://m.example)**")).toEqual([
      { insert: "Map", attributes: { bold: true, link: "https://m.example" } },
    ]);
  });

  it("keeps escaped and unmatched markers literal", () => {
    expect(deltaPlainText(markdownToDelta("2 \\* 3 = 6, a ** b, [x] done"))).toBe(
      "2 * 3 = 6, a ** b, [x] done",
    );
  });

  it("does not link a URL that is glued to a word", () => {
    expect(markdownToDelta("xhttps://example.com")).toEqual([{ insert: "xhttps://example.com" }]);
  });

  it("reads italic, strike and underline", () => {
    expect(markdownToDelta("_a_ *b* ~~c~~ <u>d</u>")).toEqual([
      { insert: "a", attributes: { italic: true } },
      { insert: " " },
      { insert: "b", attributes: { italic: true } },
      { insert: " " },
      { insert: "c", attributes: { strike: true } },
      { insert: " " },
      { insert: "d", attributes: { underline: true } },
    ]);
  });

  it("nests formats", () => {
    expect(markdownToDelta("***x*** **a _b_**")).toEqual([
      { insert: "x", attributes: { bold: true, italic: true } },
      { insert: " " },
      { insert: "a ", attributes: { bold: true } },
      { insert: "b", attributes: { bold: true, italic: true } },
    ]);
  });

  it("keeps underscores inside words and lone tildes literal", () => {
    expect(markdownToDelta("snake_case_name ~10km")).toEqual([{ insert: "snake_case_name ~10km" }]);
  });

  it("puts list formats on the line's newline", () => {
    expect(markdownToDelta("Packen:\n- Jacke\n  - Mütze\n1. Ticket\n")).toEqual([
      { insert: "Packen:\nJacke" },
      { insert: "\n", attributes: { list: "bullet" } },
      { insert: "Mütze" },
      { insert: "\n", attributes: { list: "bullet", indent: 1 } },
      { insert: "Ticket" },
      { insert: "\n", attributes: { list: "ordered" } },
    ]);
  });

  it("reads list markers only on newline-terminated lines and in block mode", () => {
    expect(markdownToDelta("- a")).toEqual([{ insert: "- a" }]);
    expect(markdownToDelta("- a\n", { blocks: false })).toEqual([{ insert: "- a\n" }]);
  });
});

describe("deltaToMarkdown", () => {
  it("renders bold and links, keeping whitespace outside the markers", () => {
    expect(deltaToMarkdown(handFormattedNote)).toBe(
      "🥾 ~10km / ↗️ 700m\n**Option A: Aiguillette des Posettes.** \n📋 Breiter Rücken.\n\nKomoot: [komoot.com](https://www.komoot.com/smarttour/36747079)\n",
    );
  });

  it("round-trips a hand-formatted note through Markdown", () => {
    const markdown = deltaToMarkdown(handFormattedNote);
    const roundTripped = markdownToDelta(markdown);

    expect(deltaPlainText(roundTripped)).toBe(deltaPlainText(handFormattedNote));
    expect(deltaToMarkdown({ ops: roundTripped })).toBe(markdown);
    // Only whitespace at the edge of a bold run may lose its bold attribute.
    expect(roundTripped).toContainEqual({
      insert: "Option A: Aiguillette des Posettes.",
      attributes: { bold: true },
    });
    expect(roundTripped).toContainEqual(handFormattedNote.ops[3]);
  });

  it("renders a link whose label is its URL as the bare URL", () => {
    const url = "https://example.com/x";
    expect(deltaToMarkdown({ ops: [{ insert: url, attributes: { link: url } }] })).toBe(url);
  });

  it("escapes literal markers so they survive a round trip", () => {
    const delta = { ops: [{ insert: "2 * 3 [approx]\n" }] };
    expect(deltaToMarkdown(delta)).toBe("2 \\* 3 \\[approx\\]\n");
    expect(markdownToDelta(deltaToMarkdown(delta))).toEqual(delta.ops);
  });

  it("renders italic, strike and underline inside bold", () => {
    const delta = {
      ops: [
        { insert: "a", attributes: { bold: true, italic: true } },
        { insert: " " },
        { insert: "b", attributes: { strike: true } },
        { insert: " " },
        { insert: "c", attributes: { underline: true, link: "https://u.example" } },
      ],
    };
    const markdown = deltaToMarkdown(delta);
    expect(markdown).toBe("**_a_** ~~b~~ <u>[c](https://u.example)</u>");
    expect(markdownToDelta(markdown)).toEqual(delta.ops);
  });

  it("uses * for italic inside a word, where _ would not parse", () => {
    const delta = {
      ops: [
        { insert: "Rund" },
        { insert: "wander", attributes: { italic: true } },
        { insert: "weg", attributes: { bold: true } },
      ],
    };
    expect(deltaToMarkdown(delta)).toBe("Rund*wander***weg**");
    expect(markdownToDelta(deltaToMarkdown(delta))).toEqual(delta.ops);
  });

  it("renders lists with indentation and running numbers", () => {
    const delta = {
      ops: [
        { insert: "Tipps\nA" },
        { insert: "\n", attributes: { list: "ordered" } },
        { insert: "A.1" },
        { insert: "\n", attributes: { list: "bullet", indent: 1 } },
        { insert: "B" },
        { insert: "\n", attributes: { list: "ordered" } },
        { insert: "Ende\n" },
      ],
    };
    const markdown = deltaToMarkdown(delta);
    expect(markdown).toBe("Tipps\n1. A\n  - A.1\n2. B\nEnde\n");
    expect(markdownToDelta(markdown)).toEqual(delta.ops);
  });

  it("escapes plain lines and markers that would read back as formatting", () => {
    const delta = { ops: [{ insert: "- kein Punkt\n3. auch nicht\n~~x~~ <u> _y_ a_b\n" }] };
    const markdown = deltaToMarkdown(delta);
    expect(markdown).toBe("\\- kein Punkt\n3\\. auch nicht\n\\~\\~x\\~\\~ \\<u> \\_y\\_ a_b\n");
    expect(markdownToDelta(markdown)).toEqual(delta.ops);
  });

  it("ignores embeds", () => {
    expect(deltaToMarkdown({ ops: [{ insert: { image: "x.png" } }, { insert: "after\n" }] })).toBe(
      "after\n",
    );
  });
});

describe("composeDelta", () => {
  it("keeps formatting outside the edited range", () => {
    const result = composeDelta(handFormattedNote.ops, [{ retain: 2 }, { delete: 5 }]);
    expect(deltaPlainText(result)).toBe(
      deltaPlainText(handFormattedNote.ops).slice(0, 2) +
        deltaPlainText(handFormattedNote.ops).slice(7),
    );
    expect(result).toContainEqual(handFormattedNote.ops[1]);
    expect(result).toContainEqual(handFormattedNote.ops[3]);
  });

  it("inserts formatted text in the middle of a run", () => {
    expect(
      composeDelta(
        [{ insert: "ab\n" }],
        [{ retain: 1 }, { insert: "X", attributes: { bold: true } }],
      ),
    ).toEqual([{ insert: "a" }, { insert: "X", attributes: { bold: true } }, { insert: "b\n" }]);
  });

  it("applies and removes attributes on retain", () => {
    const bolded = composeDelta([{ insert: "abc" }], [{ retain: 2, attributes: { bold: true } }]);
    expect(bolded).toEqual([{ insert: "ab", attributes: { bold: true } }, { insert: "c" }]);
    expect(composeDelta(bolded, [{ retain: 1, attributes: { bold: null } }])).toEqual([
      { insert: "a" },
      { insert: "b", attributes: { bold: true } },
      { insert: "c" },
    ]);
  });

  it("counts an embed as one unit", () => {
    expect(
      composeDelta(
        [{ insert: { image: "x.png" } }, { insert: "ab" }],
        [{ retain: 1 }, { delete: 1 }],
      ),
    ).toEqual([{ insert: { image: "x.png" } }, { insert: "b" }]);
  });
});

describe("applyOp rich-text subtype", () => {
  it("keeps a note's formatting in the cached snapshot", () => {
    const trip = {
      itinerary: {
        sections: [{ id: 1, blocks: [{ id: 2, type: "place", text: handFormattedNote }] }],
      },
    } as unknown as TripPlan;

    const next = applyOp(trip, [
      {
        p: ["itinerary", "sections", 0, "blocks", 0, "text"],
        t: "rich-text",
        o: [{ insert: "NEU " }],
      },
    ]);

    const text = (must(next.itinerary.sections[0]).blocks[0] as { text: { ops: unknown[] } }).text;
    expect(text.ops[0]).toEqual({ insert: "NEU 🥾 ~10km / ↗️ 700m\n" });
    expect(text.ops).toContainEqual(handFormattedNote.ops[1]);
    expect(text.ops).toContainEqual(handFormattedNote.ops[3]);
  });
});

const t = (insert: string, ...formats: string[]) =>
  formats.length
    ? { insert, attributes: Object.fromEntries(formats.map((format) => [format, true])) }
    : { insert };
const linked = (insert: string, link: string) => ({ insert, attributes: { link } });
const listEnd = (list: string, indent?: number) => ({
  insert: "\n",
  attributes: { list, ...(indent && { indent }) },
});

describe("markdownToDelta – exact parses", () => {
  it.each([
    ...["**a", "~~a", "<u>a", "_a", "*a", "a*", "a_", "a\\"],
    ...["****", "~~~~", "<u></u>", "__", "**"],
    ...["a * b * c", "* a*", "*a *", "_ a_", "_a _", "a_b_", "_a_b"],
    ...["[a](ftp://x)"],
  ])("leaves %j literal", (markdown) => {
    expect(markdownToDelta(markdown)).toEqual([{ insert: markdown }]);
  });

  it.each<[string, object[]]>([
    ["**a\\**b**", [t("a**b", "bold")]],
    ["_a\\_ b_", [t("a_ b", "italic")]],
    ["**a***", [t("a", "bold"), t("*")]],
    ["*a **b** c*", [t("a ", "italic"), t("b", "italic", "bold"), t(" c", "italic")]],
    ["*a***", [t("a", "italic"), t("**")]],
    ["(_(x)_)", [t("("), t("(x)", "italic"), t(")")]],
    ["x</u><u>a</u>", [t("x</u>"), t("a", "underline")]],
    ["[a](http://x.io)", [linked("a", "http://x.io")]],
    ["[a](mailto:a@b.co)", [linked("a", "mailto:a@b.co")]],
    ["[x] see [a](https://a.io)", [t("[x] see "), linked("a", "https://a.io")]],
    ["[https://a.io](https://b.io)", [linked("https://a.io", "https://b.io")]],
    ["https://a.io", [linked("https://a.io", "https://a.io")]],
    ["hi http://a.io", [t("hi "), linked("http://a.io", "http://a.io")]],
    ["(https://a.io).", [t("("), linked("https://a.io", "https://a.io"), t(").")]],
  ])("parses %j", (markdown, ops) => {
    expect(markdownToDelta(markdown)).toEqual(ops);
  });

  it("reads bold opening an italic run", () => {
    expect(markdownToDelta("***a** b*")).toEqual([t("a", "italic", "bold"), t(" b", "italic")]);
  });

  it.each<[string, object[]]>([
    ["* a\n", [t("a"), listEnd("bullet")]],
    ["10. a\n", [t("a"), listEnd("ordered")]],
    ["    - a\n", [t("a"), listEnd("bullet", 2)]],
    [" - a\n", [t(" - a\n")]],
    ["a - b\n", [t("a - b\n")]],
  ])("parses the line %j", (markdown, ops) => {
    expect(markdownToDelta(markdown)).toEqual(ops);
  });
});

describe("deltaToMarkdown – exact renders", () => {
  const url = "https://a.io";

  it.each<[string, object[], string]>([
    ["a link spanning a line break", [linked("a\n", url)], `[a](${url})\n`],
    [
      "a list on the first line",
      [t("a"), listEnd("ordered"), t("b"), listEnd("ordered")],
      "1. a\n2. b\n",
    ],
    [
      "numbering after a bullet",
      [t("a"), listEnd("bullet"), t("b"), listEnd("ordered")],
      "- a\n1. b\n",
    ],
    ["bold whitespace", [t("a"), t(" ", "bold"), t("b")], "a b"],
    ["italic after a word", [t("x y"), t("z", "italic")], "x y*z*"],
    ["italic before a word", [t("a", "italic"), t("b")], "*a*b"],
    ["italic between spaces", [t("x "), t("a", "italic"), t(" y")], "x _a_ y"],
    ["bold inside a word", [t("a"), t("b", "bold"), t("c")], "a**b**c"],
    ["a link that is not a string", [{ insert: "a", attributes: { link: true } }], "a"],
    [
      "a labelled link equal to a non-URL",
      [linked("mailto:a@b.co", "mailto:a@b.co")],
      "[mailto:a@b.co](mailto:a@b.co)",
    ],
  ])("renders %s", (_name, ops, markdown) => {
    expect(deltaToMarkdown({ ops })).toBe(markdown);
  });

  it("renders nothing for a missing delta", () => {
    expect([deltaToMarkdown(undefined), deltaToMarkdown({})]).toEqual(["", ""]);
  });
});

describe("deltaPlainText", () => {
  it("joins the text of a delta or its ops, skipping embeds and non-inserts", () => {
    const ops = [{ insert: "a" }, { insert: { image: "x" } }, { retain: 1 }, { insert: "b" }];
    expect([
      deltaPlainText(ops),
      deltaPlainText({ ops }),
      deltaPlainText(undefined),
      deltaPlainText({}),
    ]).toEqual(["ab", "ab", "", ""]);
  });
});

describe("composeDelta – degenerate ops", () => {
  it("emits no empty op for a retain left in a stored document", () => {
    const result = composeDelta([{ insert: "a" }, { retain: 2 }], []);
    expect(result.every((op) => op.insert !== undefined || op.retain !== undefined)).toBe(true);
  });

  it("drops empty ops from the document and the change", () => {
    expect(composeDelta([{ insert: "a" }, {}, { insert: { image: "x" } }], [])).toStrictEqual([
      { insert: "a" },
      { insert: { image: "x" } },
    ]);
    expect(composeDelta([], [{ insert: "" }])).toStrictEqual([]);
    expect(composeDelta([{ insert: "" }], [])).toStrictEqual([]);
    expect(composeDelta([{ insert: "a" }], [{}])).toStrictEqual([{ insert: "a" }]);
  });
});

describe("round trips that once lost text or formatting", () => {
  it("keeps a struck tilde struck", () => {
    const ops = [{ insert: "~", attributes: { strike: true } }];
    expect(markdownToDelta(deltaToMarkdown({ ops }))).toEqual(ops);
  });

  it("reads back italic that ends a bold run in mid-word", () => {
    const ops = [t("a", "bold"), t("b", "bold", "italic")];
    expect(markdownToDelta(deltaToMarkdown({ ops }))).toEqual(ops);
  });

  it("reads back italic ending in an asterisk next to a word", () => {
    const ops = [t("*", "italic"), t("a")];
    expect(markdownToDelta(deltaToMarkdown({ ops }))).toEqual(ops);
  });
});

describe("brackets at the end of a URL", () => {
  const wiki = "https://en.wikipedia.org/wiki/Alfama_(Lisbon)";
  const link = (url: string) => ({ insert: url, attributes: { link: url } });

  it.each<[string, string, object[]]>([
    ["a balanced parenthesis", wiki, [link(wiki)]],
    ["one in a sentence", `${wiki}.`, [link(wiki), { insert: "." }]],
    ["one inside parentheses", `(${wiki})`, [{ insert: "(" }, link(wiki), { insert: ")" }]],
    ["a balanced bracket", "https://a.io/?f[0]", [link("https://a.io/?f[0]")]],
    [
      "one inside square brackets",
      "see https://a.io/x] now",
      [{ insert: "see " }, link("https://a.io/x"), { insert: "] now" }],
    ],
    [
      "punctuation after the surrounding one",
      "(https://a.io/x?).",
      [{ insert: "(" }, link("https://a.io/x"), { insert: "?)." }],
    ],
    [
      "a Markdown link to such a URL",
      `[Alfama](${wiki})`,
      [{ insert: "Alfama", attributes: { link: wiki } }],
    ],
    [
      "a Markdown link with an unmatched opening one",
      "[a](https://a.io/(x)",
      [{ insert: "a", attributes: { link: "https://a.io/(x" } }],
    ],
  ])("keeps or leaves out %s", (_what, markdown, ops) => {
    expect(markdownToDelta(markdown)).toEqual(ops);
  });

  it.each([`[Alfama](${wiki})`, wiki])("reads %s back as written", (markdown) => {
    expect(deltaToMarkdown({ ops: markdownToDelta(markdown) })).toBe(markdown);
  });
});

describe("markers inside a span of the same format, and other literals", () => {
  const italic = (insert: string) => ({ insert, attributes: { italic: true } });
  const bold = (insert: string) => ({ insert, attributes: { bold: true } });

  it.each<[string, string, object[]]>([
    ["underscores inside italic stars", "*a _b_ c*", [italic("a _b_ c")]],
    ["stars inside italic underscores", "_a *b* c_", [italic("a *b* c")]],
    ["a star left after bold", "**a***", [bold("a"), { insert: "*" }]],
    [
      "a URL glued to a word, later in the line",
      "a xhttps://a.io",
      [{ insert: "a xhttps://a.io" }],
    ],
    [
      "a URL inside a link's label",
      "[see https://a.io](https://b.io)",
      [{ insert: "see https://a.io", attributes: { link: "https://b.io" } }],
    ],
  ])("keeps %s", (_what, markdown, ops) => {
    expect(markdownToDelta(markdown)).toEqual(ops);
  });

  it.each([undefined, null, {}])("reads no ops from %j", (value) => {
    expect(deltaOps(value)).toEqual([]);
  });
});

describe("the Markdown hint given to agents", () => {
  it.each(["bold", "italic", "strike", "underline"])("shows %s as it is read", (format) => {
    const example = new RegExp(`(\\*\\*|_|~~|<u>)${format}(\\*\\*|_|~~|</u>)`).exec(
      NOTE_MARKDOWN_HINT,
    );
    expect(markdownToDelta(must(example)[0])).toEqual([
      { insert: format, attributes: { [format]: true } },
    ]);
  });
});

describe("stars, tildes and links inside formatting", () => {
  const wiki = "https://en.wikipedia.org/wiki/Alfama_(Lisbon)";

  it.each([
    ["bold", "**"],
    ["strike", "~~"],
    ["underline", "<u>", "</u>"],
  ])("leaves %s markers as text where the text is %s already", (format, marker, close = marker) => {
    const url = "http://a.io";
    expect(markdownToDelta(`${marker}[${marker}x${close}](${url})${close}`)).toStrictEqual([
      { insert: `${marker}x${close}`, attributes: { [format]: true, link: url } },
    ]);
  });

  it.each<[string, object[]]>([
    ["***a** b*", [t("a", "italic", "bold"), t(" b", "italic")]],
    ["**a*b***", [t("a", "bold"), t("b", "bold", "italic")]],
    ["***a***", [t("a", "bold", "italic")]],
    ["**a * b***", [t("a * b", "bold"), t("*")]],
    ["**a***", [t("a", "bold"), t("*")]],
    [`_[Alfama](${wiki})_`, [{ insert: "Alfama", attributes: { italic: true, link: wiki } }]],
    ["*a\\\\*", [t("a\\", "italic")]],
    ["**a \\* b***", [t("a * b", "bold"), t("*")]],
    ["**a *b c***", [t("a ", "bold"), t("b c", "bold", "italic")]],
    ["***a*** b*", [t("a", "bold", "italic"), t(" b*")]],
    ["***a* b**", [t("a", "bold", "italic"), t(" b", "bold")]],
  ])("reads %j", (markdown, ops) => {
    expect(markdownToDelta(markdown)).toEqual(ops);
  });

  it("writes italic around an underscored URL with stars, which its underscore cannot close", () => {
    const ops = [{ insert: wiki, attributes: { italic: true, link: wiki } }];
    const markdown = deltaToMarkdown({ ops });
    expect(markdown).toBe(`*${wiki}*`);
    expect(markdownToDelta(markdown)).toEqual(ops);
  });

  it("does the same for a plain http URL", () => {
    const url = "http://a.io/x_(y)";
    const ops = [{ insert: url, attributes: { italic: true, link: url } }];
    expect(deltaToMarkdown({ ops })).toBe(`*${url}*`);
  });

  const url = "https://a.io/_x_";
  const label = "https://a.io/\\_x\\_";
  const linked = (text: string) => ({ insert: text, attributes: { link: text } });

  it.each([
    ["", "", url],
    ["(", ")", `(${url})`],
    ["see ", ".", `see ${url}.`],
    ["Map:", "", `Map:[${label}](${url})`],
    ["", "x", `[${label}](${url})x`],
    ["", ".x", `[${label}](${url}).x`],
    ["a(", ")", `a(${url})`],
    ["", ".)", `${url}.)`],
  ])("writes a URL after %j and before %j so that it reads back", (before, after, markdown) => {
    const ops = [{ insert: before }, linked(url), { insert: after }].filter((op) => op.insert);
    expect(deltaToMarkdown({ ops })).toBe(markdown);
    expect(markdownToDelta(markdown)).toStrictEqual(ops);
  });

  it.each(["https://a.io/x.", "https://a.io/a b", "https://a.io/a\\b", "mailto:a@b.io"])(
    "brackets %j, which would not read back bare",
    (link) => {
      expect(deltaToMarkdown({ ops: [linked(link)] })).toMatch(/^\[.*\]\(/);
    },
  );

  const other = "https://b.io";
  const link = (text: string, to = other) => ({ insert: text, attributes: { link: to } });

  it.each<[string, object[], string]>([
    ["a link labelled with another URL", [link(url)], `[${label}](${other})`],
    ["a URL after a link", [link("a "), linked(url)], `[a ](${other})[${label}](${url})`],
    ["a URL before a link", [linked(url), link(" a")], `[${label}](${url})[ a](${other})`],
    [
      "a bold URL before a bold full stop",
      [
        { insert: url, attributes: { link: url, bold: true } },
        { insert: ".", attributes: { bold: true } },
      ],
      `**${url}.**`,
    ],
    [
      "a URL, a full stop and more in bold",
      [linked(url), { insert: "." }, { insert: " b", attributes: { bold: true } }],
      `${url}. **b**`,
    ],
  ])("writes %s", (_name, ops, markdown) => {
    expect(deltaToMarkdown({ ops })).toBe(markdown);
  });

  it("ends a bare URL before the escape of what follows it", () => {
    const markdown = deltaToMarkdown({
      ops: [{ insert: "[see " }, linked("https://a.io/x"), { insert: "]" }],
    });
    expect(markdownToDelta(markdown)).toStrictEqual([
      { insert: "[see " },
      linked("https://a.io/x"),
      { insert: "]" },
    ]);
  });

  // Seeded, so that a failure repeats. Formatted text is trimmed: markers cannot wrap whitespace
  it("reads back every line of formatted text as it was written", () => {
    let seed = 20261223;
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % below;
    };
    const alphabet = "ab1 *_~[]()<>u/\\-.";
    const formats = ["bold", "italic", "strike", "underline"];
    const chars = (ops: { insert?: unknown; attributes?: object | undefined }[]) =>
      ops.flatMap((op) =>
        Array.from(String(op.insert), (ch) => [ch, Object.keys(op.attributes ?? {}).sort()]),
      );
    for (let run = 0; run < 3000; run++) {
      const ops: { insert: string; attributes?: Record<string, unknown> }[] = [];
      for (let segment = 1 + random(3); segment > 0; segment--) {
        let text = Array.from(
          { length: 1 + random(4) },
          () => alphabet[random(alphabet.length)],
        ).join("");
        const attributes: Record<string, unknown> = {};
        for (const format of formats) if (random(4) === 0) attributes[format] = true;
        if (random(6) === 0) attributes["link"] = wiki;
        // A URL as its own label, which may be written bare
        if (random(8) === 0) {
          text = url;
          attributes["link"] = url;
        }
        if (Object.keys(attributes).length > 0) text = text.trim();
        if (text) ops.push({ insert: text, attributes });
      }
      if (random(2) === 0) {
        ops.push({ insert: "\n", attributes: { list: random(2) === 0 ? "bullet" : "ordered" } });
      }
      const markdown = deltaToMarkdown({ ops });
      expect(chars(markdownToDelta(markdown)), markdown).toEqual(chars(ops));
    }
  });
});

describe("stars that do not pair up", () => {
  const italic = (insert: string) => ({ insert, attributes: { italic: true } });

  it("stay as text before an italic word", () => {
    expect(markdownToDelta("***a*")).toEqual([{ insert: "**" }, italic("a")]);
  });

  it("take an escaped star into the italic word that follows them", () => {
    expect(markdownToDelta("***\\**")).toEqual([{ insert: "**" }, italic("*")]);
  });
});

describe("a bare link that an edit glues letters to, after a named link", () => {
  it("is no longer linked at all, as it no longer reads as a URL", () => {
    const url = "http://x.io";
    const document = [{ insert: url, attributes: { link: url } }, { insert: "\n" }];

    const named = `[abc](https://y.example)zz${url}`;
    const change = replaceInDelta(document, 0, url.length, named);

    expect(composeDelta(document, change)).toEqual([
      { insert: "abc", attributes: { link: "https://y.example" } },
      { insert: `zz${url}\n` },
    ]);
  });
});
