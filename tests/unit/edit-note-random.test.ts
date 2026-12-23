import { isDeepStrictEqual } from "node:util";
import richText from "rich-text";
import { describe, expect, it } from "vitest";
import { deltaPlainText, markdownToDelta, type DeltaOp } from "../../src/rich-text.ts";
import { editNote } from "../../src/tools/edit-note.ts";
import { must } from "../support/must.ts";
import { toolContext } from "../support/tool-context.ts";
import { KEY, lisbonTrip, S } from "../support/trips.ts";

/**
 * Random edits of random formatted notes through edit_note, checked against
 * what any edit must leave alone. A failure names its seed: put it in `seeds`
 * to run that case alone.
 */
const seeds = Array.from({ length: 1500 }, (_, i) => i + 1);

const reference = richText.type as { apply(doc: unknown, delta: unknown): { ops: DeltaOp[] } };

type Attributes = Record<string, unknown>;
interface Unit {
  text: string;
  attributes: Attributes;
}
type Random = <T>(from: readonly T[]) => T;

/** mulberry32, picking from a list. */
function seeded(seed: number): Random {
  let state = seed;
  return <T>(from: readonly T[]) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from[((t ^ (t >>> 14)) >>> 0) % from.length] as T;
  };
}

const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
const words = ["tram", "Café", "e\u0301t", "😀", "İst", "ß", "ΟΔΟΣ", " ", " ", "a", "b", "A"];
const punctuation = ["10", "👩‍👩‍👧", "x_y", "(z)", ".", ",", ")", "\r"];
const urls = [
  "https://a.example/tram",
  "http://foo.com/menu",
  "https://w.org/A_(b)",
  "https://w.org/D.C.",
];
const EMBED = "￼";

const phrase = (random: Random, most: number) =>
  upTo(random(upTo(most)) + 1)
    .map(() => random([...words, ...punctuation]))
    .join("");

/** Text runs with formats and links, bare URLs and embeds, in lines of several kinds. */
function document(random: Random): DeltaOp[] {
  const ops: DeltaOp[] = [];
  for (const line of upTo(random([1, 2, 3, 4]))) {
    for (let runs = random([1, 2, 3, 4]) - (line ? 1 : 0); runs > 0; runs--) {
      const kind = random(upTo(10));
      if (kind === 0) ops.push({ insert: { image: "k" } });
      else if (kind === 1) {
        const url = random(urls);
        const against = random(["", "", "", "📍", "Map:"]);
        if (against) ops.push({ insert: against });
        ops.push({ insert: url, attributes: { link: url } }, { insert: random([" ", " (x)"]) });
      } else {
        const attributes: Attributes = {
          ...(random([true, false, false]) && { bold: true }),
          ...(random([true, false, false, false]) && { italic: true }),
          ...(random([true, false, false, false]) && { link: "https://labelled.example/" }),
          ...(random([true, false, false, false, false, false]) && { color: "red" }),
        };
        const insert = phrase(random, 5);
        ops.push(Object.keys(attributes).length ? { insert, attributes } : { insert });
      }
    }
    const format = random([undefined, undefined, { list: "bullet" }, { header: 2 }]);
    ops.push(format ? { insert: "\n", attributes: format } : { insert: "\n" });
  }
  return ops;
}

const units = (ops: DeltaOp[]): Unit[] =>
  ops.flatMap((op) => {
    const attributes = op.attributes ?? {};
    return typeof op.insert === "string"
      ? op.insert.split("").map((text) => ({ text, attributes }))
      : [{ text: EMBED, attributes }];
  });
const textOf = (list: Unit[]) => list.map((unit) => unit.text).join("");

/** A new_text, and the text it should leave in the note. */
function replacement(random: Random, old: string): { markdown: string; plain: string } {
  // What it reads as: two markers in one can be formatting ("_y x_")
  const same = (text: string) => ({
    markdown: text,
    plain: deltaPlainText(markdownToDelta(text, { blocks: false })),
  });
  const points = Array.from(old);
  const cut = random(upTo(points.length + 1));
  const [head, tail] = [points.slice(0, cut).join(""), points.slice(cut).join("")];
  const word = random(["cat", "Dog 9", "😀q"]);
  return random([
    () => same(""),
    () => same(old),
    () => same(old + phrase(random, 2)),
    () => same(phrase(random, 2) + old),
    () => same(phrase(random, 2) + tail),
    () => same(head + phrase(random, 2) + tail),
    () => same(old + random([".", ",", ")", "/x"])),
    () => ({ markdown: `**${word}** z`, plain: `${word} z` }),
    () => ({ markdown: `[${word}](https://new.example/q_(r)) i`, plain: `${word} i` }),
    () =>
      same(random([...urls, "https://", "https:", phrase(random, 3) + "\n" + phrase(random, 2)])),
  ])();
}

const withoutLink = ({ text, attributes }: Unit) => {
  const rest = { ...attributes };
  delete rest["link"];
  return { text, attributes: rest };
};

/**
 * Unchanged, except that the link on part of a bare URL may follow the URL, and
 * that where the match takes in part of one, text run onto it joins it.
 */
function untouched(before: Unit, after: Unit | undefined, grows: boolean): boolean {
  if (isDeepStrictEqual(before, after)) return true;
  const { link } = before.attributes;
  return (
    after !== undefined &&
    (typeof link === "string" ? urls.includes(link) : grows && link === undefined) &&
    isDeepStrictEqual(withoutLink(before), withoutLink(after))
  );
}

/** Runs of one link, as [text, link]. */
function links(list: Unit[]): [string, string][] {
  const runs: [string, string][] = [];
  let open: unknown;
  for (const { text, attributes } of list) {
    const { link } = attributes;
    const last = runs.at(-1);
    if (typeof link === "string") {
      if (last && open === link) last[0] += text;
      else runs.push([text, link]);
    }
    open = link;
  }
  return runs;
}

/** What is wrong with the edit that `seed` makes, if anything. */
async function problem(seed: number): Promise<string | undefined> {
  const random = seeded(seed);
  const ops = document(random);
  const before = units(ops);
  const text = textOf(before);

  // A stretch of the text, not splitting a surrogate pair or taking in an embed
  const points = Array.from(text);
  // Some take in a whole URL along with what is just before and after it
  const starts = points.flatMap((_, at) =>
    points.slice(at, at + 4).join("") === "http" ? at : [],
  );
  const around = starts.length > 0 && random([true, false, false, false]) ? random(starts) : -1;
  const first =
    around < 0 ? random(upTo(points.length)) : Math.max(0, around - random([0, 1, 2, 4]));
  const length =
    around < 0 ? random(upTo(random([12, 12, 12, 40]))) + 1 : around - first + random([22, 25, 30]);
  const taken = points.slice(first, first + length);
  const old = taken.join("");
  if (old.includes(EMBED)) return undefined;
  const start = points.slice(0, first).join("").length;
  const end = start + old.length;
  const { markdown, plain } = replacement(random, old);

  const bare = random([true, false]);
  const stored = bare ? ops : { ops };
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.day2]).blocks = [
    { id: 900, type: "note", text: stored as { ops: DeltaOp[] } },
  ];
  const tool = toolContext(trip);
  const query = old.replace(/[a-z]/g, (c) => random([c, c.toUpperCase()]));
  const result = await editNote(tool.ctx, {
    trip_key: KEY,
    old_text: query,
    new_text: markdown,
    day: "day 2",
  });

  const context = () => JSON.stringify({ ops, old: query, new: markdown, bare, result });
  const fail = (what: string) => `${what}: ${context()}`;
  const reply = must(result.content[0]).text;
  if (result.isError) {
    const fold = (value: string) => value.toLowerCase().replaceAll("ς", "σ");
    const found = fold(text).indexOf(fold(old));
    const again = fold(text).includes(fold(old), found + 1);
    return reply.includes("occurs") && again ? undefined : fail("refused");
  }
  if (reply.startsWith("Nothing changed")) {
    return tool.submitted.length === 0 && old === plain ? undefined : fail("not a no-op");
  }

  const op = must(must(tool.submitted[0])[0]);
  if (bare && !(isDeepStrictEqual(op.od, ops) && Array.isArray(op.oi))) return fail("shape");
  const written = bare ? (op.oi as DeltaOp[]) : reference.apply({ ops }, op.o).ops;
  const block = must(must(tool.snapshot().itinerary.sections[S.day2]).blocks[0]);
  const cached = (block as { text: unknown }).text;
  const after = units(written);
  if (
    !isDeepStrictEqual(
      units(bare ? (cached as DeltaOp[]) : (cached as { ops: DeltaOp[] }).ops),
      after,
    )
  ) {
    return fail("cache differs from the server");
  }

  if (textOf(after) !== text.slice(0, start) + plain + text.slice(end)) return fail("wrong text");
  const shift = after.length - before.length;
  const grows = before
    .slice(start, end)
    .some((unit) => urls.includes(unit.attributes["link"] as string));
  const outside = before.every((unit, at) => {
    if (at < start) return untouched(unit, after[at], grows);
    return at < end || untouched(unit, after[at + shift], grows);
  });
  if (!outside) return fail("changed text outside the match");

  if (markdown === plain) {
    let head = 0;
    while (head < old.length && old[head] === plain[head]) head++;
    let tail = 0;
    while (
      tail < Math.min(old.length, plain.length) - head &&
      old.at(-1 - tail) === plain.at(-1 - tail)
    )
      tail++;
    // A URL among the words left at the end, with a change before it, keeps its link
    // (Not where the match cuts a second URL short, which retypes all before it)
    const last = before[end - 1]?.attributes["link"];
    const cuts = urls.includes(last as string) && before[end]?.attributes["link"] === last;
    const relinked =
      !cuts &&
      before.slice(start, end).some((unit, at) => {
        const { link } = unit.attributes;
        if (at <= 0 || at < old.length - tail || !urls.includes(link as string)) return false;
        let from = start + at;
        while (before[from - 1]?.attributes["link"] === link) from--;
        const to = from + (link as string).length;
        const whole = from > start && from >= end - tail && to <= end;
        return whole && after[start + at + shift]?.attributes["link"] !== link;
      });
    if (relinked) return fail("changed the link of a URL the edit left as it was");
    if (plain.includes("http")) return undefined;
    const kept = before.slice(start, end).every((unit, at) => {
      if (at < head) return untouched(unit, after[start + at], grows);
      return at < old.length - tail || untouched(unit, after[start + at + shift], grows);
    });
    // A surrogate pair is kept or replaced whole, so its first half may differ
    if (!kept && !/[\ud800-\udfff]/.test(old + plain)) return fail("unchanged ends reformatted");
  }

  // A URL's link covers exactly the URL, unless two of the same were run together
  // A URL that old_text has no part of is stored as it was
  const moved = before.some((unit, at) => {
    const { link } = unit.attributes;
    if (typeof link !== "string" || !urls.includes(link)) return false;
    let from = at;
    let to = at + 1;
    while (before[from - 1]?.attributes["link"] === link) from--;
    while (before[to]?.attributes["link"] === link) to++;
    if (textOf(before.slice(from, to)) !== link || (from < end && to > start)) return false;
    return !isDeepStrictEqual(unit, after[at < start ? at : at + shift]);
  });
  if (moved) return fail("changed the link of a URL outside the match");
  const punctuated = links(after).find(
    ([, link]) => /^https?:.*[.,!?;:]$/.test(link) && !urls.includes(link),
  );
  if (punctuated) return fail(`punctuation in link ${JSON.stringify(punctuated)}`);

  const split = links(after).find(
    ([run, link]) =>
      urls.some((url) => link.startsWith(must(url.split("//")[0]))) &&
      !link.includes(".example/q") &&
      !link.startsWith("https://labelled.") &&
      run.replaceAll(link, "") !== "",
  );
  if (split) return fail(`stale link ${JSON.stringify(split)}`);
  if (
    after.some(
      ({ text: c, attributes }) => c === "\n" && ["bold", "link"].some((key) => key in attributes),
    )
  ) {
    return fail("inline format on a line break");
  }
  return undefined;
}

describe("edit_note on random notes", () => {
  // Room for coverage and mutation instrumentation on a busy machine
  it(
    "replaces only what it was asked to, and leaves no stale link",
    { timeout: 30_000 },
    async () => {
      for (const seed of seeds) {
        expect(await problem(seed), `seed ${String(seed)}`).toBeUndefined();
      }
    },
  );
});
