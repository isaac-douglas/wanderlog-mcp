import { isDeepStrictEqual } from "node:util";
import type { Json0Op } from "./ot/apply.js";
import type { QuillDelta, RichText } from "./types.js";
import { defined } from "./guards.js";

export interface DeltaOp {
  insert?: string | Record<string, unknown> | undefined;
  retain?: number;
  delete?: number;
  attributes?: Record<string, unknown> | undefined;
}

type Attributes = Record<string, unknown>;

/** Formats Quill keeps on a line's trailing newline rather than on its text. */
export const LINE_FORMATS = ["list", "indent"] as const;

/** Tool-description sentence for parameters that take a note. */
export const NOTE_MARKDOWN_HINT =
  "Supports Markdown: **bold**, _italic_, ~~strike~~, <u>underline</u>, [label](https://…) links (bare URLs become links), and lines starting with '- ' or '1. ' as bullet or numbered lists, indented two spaces per level. Escape a literal marker with a backslash.";

const ESCAPABLE = "\\*_~<[]-.";
// The URL may hold parentheses in pairs, as Wikipedia's do
const MARKDOWN_LINK =
  /^\[((?:\\.|[^\]\\])+)\]\(((?:https?:\/\/|mailto:)(?:\([^\s()]*\)|[^\s)])+)\)/;
// No backslash: after a URL it escapes the next character
const BARE_URL = /^https?:\/\/[^\s<>\\]+/;
const URL_TRAILING_PUNCTUATION = /[.,;:!?'"]/;
const LIST_LINE = /^((?: {2})*)(?:[-*] |(\d+)\. )/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Inline formats in nesting order, outermost first, with the markers deltaToMarkdown writes. */
const INLINE_FORMATS: [key: string, open: string, close: string][] = [
  ["bold", "**", "**"],
  ["italic", "_", "_"],
  ["strike", "~~", "~~"],
  ["underline", "<u>", "</u>"],
];

/**
 * Converts the Markdown subset Wanderlog's editor can represent into Quill
 * ops: `**bold**`, `_italic_` or `*italic*`, `~~strike~~`, `<u>underline</u>`,
 * `[label](url)`, bare http(s) URLs as links, and backslash escapes. With
 * `blocks` (the default), a line ending in a newline that starts with `- ` or
 * `1. ` becomes a bullet or numbered list item, indented one level per two
 * leading spaces. Everything else is literal text.
 */
export function markdownToDelta(markdown: string, options: { blocks?: boolean } = {}): DeltaOp[] {
  const ops: DeltaOp[] = [];
  if (options.blocks === false) {
    parseInline(markdown, {}, ops);
    return ops;
  }

  const lines = markdown.split("\n");
  lines.forEach((line, index) => {
    const terminated = index < lines.length - 1;
    const match = terminated ? LIST_LINE.exec(line) : null;
    const format: Attributes = {};
    if (match) {
      format["list"] = match[2] ? "ordered" : "bullet";
      const indent = defined(match[1]).length / 2;
      if (indent > 0) format["indent"] = indent;
    }
    parseInline(match ? line.slice(match[0].length) : line, {}, ops);
    if (terminated) pushInsert(ops, "\n", format);
  });
  return ops;
}

function parseInline(src: string, attrs: Attributes, ops: DeltaOp[]): void {
  let buffer = "";
  const flush = () => {
    if (buffer) pushInsert(ops, buffer, attrs);
    buffer = "";
  };

  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);
    const rest = src.slice(i);

    if (ch === "\\" && i + 1 < src.length && ESCAPABLE.includes(src.charAt(i + 1))) {
      buffer += src.charAt(i + 1);
      i += 2;
      continue;
    }

    const span = matchSpan(src, i, attrs);
    if (span) {
      flush();
      parseInline(src.slice(span.start, span.end), { ...attrs, [span.format]: true }, ops);
      i = span.next;
      continue;
    }

    if (ch === "[" && !attrs["link"]) {
      const match = MARKDOWN_LINK.exec(rest);
      if (match) {
        flush();
        parseInline(defined(match[1]), { ...attrs, link: match[2] }, ops);
        i += match[0].length;
        continue;
      }
    }

    if (ch === "h" && !attrs["link"] && (i === 0 || /[\s(]/.test(src.charAt(i - 1)))) {
      const match = BARE_URL.exec(rest);
      if (match) {
        const url = trimUrl(match[0]);
        flush();
        pushInsert(ops, url, { ...attrs, link: url });
        i += url.length;
        continue;
      }
    }

    buffer += ch;
    i++;
  }
  flush();
}

/**
 * A URL without what follows it in a sentence. A closing bracket stays when the
 * URL opens it, and goes when it closes something around the URL.
 */
function trimUrl(url: string): string {
  const last = url.slice(-1);
  const opener = last === ")" ? "(" : last === "]" ? "[" : undefined;
  const closesOutside = opener !== undefined && url.split(last).length > url.split(opener).length;
  return closesOutside || URL_TRAILING_PUNCTUATION.test(last) ? trimUrl(url.slice(0, -1)) : url;
}

interface Span {
  format: string;
  start: number;
  end: number;
  next: number;
}

/** The formatted span opening at `i`, if its markers close; `start`/`end` bound the inner text. */
function matchSpan(src: string, i: number, attrs: Attributes): Span | null {
  const span = (format: string, open: number, end: number, close: number): Span | null =>
    end > i + open ? { format, start: i + open, end, next: end + close } : null;
  const next = src[i + 1];

  if (src.startsWith("**", i) && !attrs["bold"]) {
    let close = findClosing(src, i + 2, (j) => src.startsWith("**", j));
    // `***a** b*`: the italic opens first and holds the bold.
    if (src[i + 2] === "*" && starRun(src, close) === 2) {
      const outer = findClosing(src, i + 1, (j, escaped) => closesStarItalic(src, j, escaped));
      if (outer > close) return { format: "italic", start: i + 1, end: outer, next: outer + 1 };
    }
    // `***x***` and `**a*b***`: the italic inside closes on the first of three stars.
    if (src[close + 2] === "*" && opensItalicInside(src.slice(i + 2, close))) close++;
    return span("bold", 2, close, 2);
  }
  if (src[i] === "*" && !attrs["italic"] && next !== undefined && !/[\s*]/.test(next)) {
    const close = findClosing(src, i + 1, (j, escaped) => closesStarItalic(src, j, escaped));
    return span("italic", 1, close, 1);
  }
  if (src[i] === "_" && !attrs["italic"] && next !== undefined && !/\s/.test(next)) {
    if (i > 0 && WORD_CHAR.test(src.charAt(i - 1))) return null;
    const close = findClosing(
      src,
      i + 1,
      (j) =>
        src[j] === "_" &&
        !/\s/.test(src.charAt(j - 1)) &&
        (j + 1 >= src.length || !WORD_CHAR.test(src.charAt(j + 1))),
    );
    return span("italic", 1, close, 1);
  }
  if (src.startsWith("~~", i) && !attrs["strike"]) {
    return span(
      "strike",
      2,
      findClosing(src, i + 2, (j) => src.startsWith("~~", j)),
      2,
    );
  }
  if (src.startsWith("<u>", i) && !attrs["underline"]) {
    return span(
      "underline",
      3,
      findClosing(src, i + 3, (j) => src.startsWith("</u>", j)),
      4,
    );
  }
  return null;
}

/** A run of two stars is bold inside the italic; one or three closes it. */
function closesStarItalic(src: string, j: number, afterEscape: boolean): boolean {
  if (src[j] !== "*" || starRun(src, j) === 2) return false;
  // An escaped star is text, which a closing marker may follow
  return afterEscape || !/[\s*]/.test(src.charAt(j - 1));
}

/** Whether a single star in a bold run's text is waiting for its partner. */
function opensItalicInside(inner: string): boolean {
  // Escaped stars are text, and so is a star with a space on both sides
  const markers = inner.replace(/\\./g, "").replace(/(?<=\s)\*(?=\s)/g, "");
  return markers.split("*").length % 2 === 0;
}

function starRun(src: string, from: number): number {
  let end = from;
  while (src[end] === "*") end++;
  return end - from;
}

/** `closesAt` is also told whether the character before `j` was escaped. */
function findClosing(
  src: string,
  from: number,
  closesAt: (j: number, afterEscape: boolean) => boolean,
): number {
  let escaped: number | undefined;
  for (let j = from; j < src.length; j++) {
    if (src[j] === "\\") {
      j++;
      escaped = j;
      continue;
    }
    // A link's address is not prose: markers in it close nothing
    const link = MARKDOWN_LINK.exec(src.slice(j));
    if (link) {
      j += link[0].length - 1;
      continue;
    }
    if (closesAt(j, escaped === j - 1)) return j;
  }
  return -1;
}

function pushInsert(ops: DeltaOp[], text: string, attrs: Attributes): void {
  const attributes = Object.keys(attrs).length > 0 ? attrs : undefined;
  pushOp(ops, attributes ? { insert: text, attributes } : { insert: text });
}

/** Appends an op, merging it into the previous one when both are same-attribute text inserts. */
function pushOp(ops: DeltaOp[], op: DeltaOp): void {
  const last = ops.at(-1);
  if (
    last &&
    typeof last.insert === "string" &&
    typeof op.insert === "string" &&
    isDeepStrictEqual(last.attributes ?? {}, op.attributes ?? {})
  ) {
    last.insert += op.insert;
    return;
  }
  ops.push(op.attributes ? { ...op, attributes: { ...op.attributes } } : { ...op });
}

/**
 * The ops of stored rich text or of a rich-text payload, which come as a bare
 * array or as `{ops: [...]}`. Everything that reads either goes through here.
 */
export function deltaOps(value: unknown): DeltaOp[] {
  if (Array.isArray(value)) return value as DeltaOp[];
  // Junk under `ops` is passed on, so that the formatter still reports the block as malformed
  return (value as { ops?: DeltaOp[] } | null | undefined)?.ops ?? [];
}

export function isRichText(value: unknown): boolean {
  return (
    Array.isArray(value) || Array.isArray((value as { ops?: unknown } | null | undefined)?.ops)
  );
}

export function toDelta(value: unknown): QuillDelta {
  return { ops: deltaOps(value) };
}

/** `ops` wrapped the way `stored` is, so that writing it back keeps the field's shape. */
export function inShapeOf(stored: unknown, ops: DeltaOp[]): RichText {
  return Array.isArray(stored) ? ops : { ops };
}

/**
 * The op that applies `change` to the rich text at `path`. A rich-text subtype
 * op leaves `{ops}` behind, so a field stored as a bare array is replaced whole.
 */
export function richTextEdit(path: Json0Op["p"], stored: unknown, change: DeltaOp[]): Json0Op {
  return Array.isArray(stored)
    ? { p: path, od: stored, oi: composeDelta(deltaOps(stored), change) }
    : { p: path, t: "rich-text", o: change };
}

export function deltaPlainText(delta: RichText | DeltaOp[] | undefined): string {
  return deltaOps(delta)
    .map((op) => (typeof op.insert === "string" ? op.insert : ""))
    .join("");
}

interface Segment {
  text: string;
  attributes: Attributes;
  /** A link written as its URL alone. */
  bare?: boolean;
}
interface Line {
  segments: Segment[];
  format?: Attributes;
}

/**
 * Renders a note as the Markdown markdownToDelta reads, so it can be read,
 * edited and written back without losing its formatting. Embeds, and indents
 * on lines that aren't list items, have no Markdown form and are dropped.
 */
export function deltaToMarkdown(delta: RichText | undefined): string {
  const lines: Line[] = [{ segments: [] }];
  for (const op of deltaOps(delta)) {
    if (typeof op.insert !== "string") continue;
    const attributes = op.attributes ?? {};
    op.insert.split("\n").forEach((part, index) => {
      if (index > 0) {
        defined(lines.at(-1)).format = attributes;
        lines.push({ segments: [] });
      }
      if (part) defined(lines.at(-1)).segments.push({ text: part, attributes });
    });
  }

  const counters: number[] = [];
  return lines
    .map((line) => {
      // Next to `~~`, even a lone tilde would merge into the markers
      const struck = line.segments.some((s) => s.attributes["strike"] === true);
      for (const [index, segment] of line.segments.entries()) {
        segment.bare = readsAsBareLink(line.segments, index);
      }
      let text = renderInline(line.segments, 0, struck);
      const list = line.format?.["list"];
      if (list === "bullet" || list === "ordered") {
        const indent = typeof line.format?.["indent"] === "number" ? line.format["indent"] : 0;
        counters.length = indent + 1;
        counters[indent] = list === "ordered" ? (counters[indent] ?? 0) + 1 : 0;
        text = `${"  ".repeat(indent)}${list === "ordered" ? `${String(counters[indent])}.` : "-"} ${text}`;
      } else {
        counters.length = 0;
        text = escapeLineStart(text);
      }
      return line.format ? `${text}\n` : text;
    })
    .join("");
}

/** Whether a link reads back from its URL alone, among the text around it. */
function readsAsBareLink(segments: Segment[], index: number): boolean {
  const segment = defined(segments[index]);
  const { text, attributes } = segment;
  if (attributes["link"] !== text || BARE_URL.exec(text)?.[0] !== text) return false;
  if (trimUrl(text) !== text) return false;

  // A URL is only looked for after a space or a bracket, and runs to the next
  // space. Markers and link syntax written between count as part of the text
  const before = segments[index - 1];
  const opens =
    !before ||
    (!before.attributes["link"] &&
      (/\s$/.test(before.text) || (before.text.endsWith("(") && addsNone(before, segment))));
  const after = segments[index + 1];
  const rest = segments.slice(index + 1).map((s) => s.text);
  const ends =
    !after ||
    (!after.attributes["link"] &&
      (/^\s/.test(after.text) ||
        (addsNone(after, segment) && /^[.,;:!?'")\]]*(?:\s|$)/.test(rest.join("")))));
  return opens && ends;
}

/** Whether `a` has no inline format that `b` lacks, so no marker of its own parts them. */
function addsNone(a: Segment, b: Segment): boolean {
  return INLINE_FORMATS.every(([key]) => a.attributes[key] !== true || b.attributes[key] === true);
}

function renderInline(segments: Segment[], level: number, struck: boolean): string {
  const format = INLINE_FORMATS[level];
  if (!format) return segments.map((s) => renderText(s, struck)).join("");

  const [key, open, close] = format;
  const groups: { on: boolean; segments: Segment[] }[] = [];
  for (const segment of segments) {
    // Whitespace alone can't carry markers: `** **` would not parse back.
    const on = segment.attributes[key] === true && segment.text.trim() !== "";
    const last = groups.at(-1);
    if (last?.on === on) last.segments.push(segment);
    else groups.push({ on, segments: [segment] });
  }
  const inners = groups.map((group) => renderInline(group.segments, level + 1, struck));
  return groups
    .map((group, index) => {
      const inner = defined(inners[index]);
      if (!group.on) return inner;
      // `_` doesn't open or close next to a letter (snake_case), `*` does.
      const touchesWord =
        WORD_CHAR.test(inners[index - 1]?.at(-1) ?? "") ||
        WORD_CHAR.test(inners[index + 1]?.[0] ?? "");
      // Nor past a URL: the `_` in Alfama_(Lisbon) would close it
      const star = touchesWord || /https?:\/\/[^\s\]]*_/.test(inner);
      return key === "italic" && star ? wrap(inner, "*", "*") : wrap(inner, open, close);
    })
    .join("");
}

function renderText(segment: Segment, struck: boolean): string {
  const link =
    typeof segment.attributes["link"] === "string" ? segment.attributes["link"] : undefined;
  if (!link) return escapeMarkdown(segment.text, struck);
  if (segment.text === link && segment.bare === true) return link;
  return `[${escapeMarkdown(segment.text, struck)}](${link})`;
}

function escapeMarkdown(text: string, struck: boolean): string {
  return text
    .replace(/[\\*[\]]/g, "\\$&")
    .replace(struck ? /~/g : /~(?=~)|(?<=~)~/g, "\\~")
    .replace(/<(?=\/?u>)/g, "\\<")
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_");
}

/** Escapes a plain line that would otherwise read back as a list item. */
function escapeLineStart(text: string): string {
  const match = LIST_LINE.exec(text);
  if (!match) return text;
  // Everything before the marker's last character and its space
  const at = match[0].length - 2;
  return `${text.slice(0, at)}\\${text.slice(at)}`;
}

/** Keeps surrounding whitespace outside the markers — `** x**` would not parse back. */
function wrap(text: string, open: string, close: string): string {
  return text.replace(
    /^(\s*)([\s\S]*?)(\s*)$/,
    (_match, lead: string, body: string, trail: string) => `${lead}${open}${body}${close}${trail}`,
  );
}

/** The length of an insert: an embed counts as one. */
function opLength(op: DeltaOp): number {
  return typeof op.insert === "string" ? op.insert.length : 1;
}

/** Walks a document's insert ops, handing out pieces of at most `max` units. */
class InsertIterator {
  private index = 0;
  private offset = 0;

  constructor(private readonly ops: DeltaOp[]) {}

  hasNext(): boolean {
    return this.index < this.ops.length;
  }

  next(max: number): DeltaOp {
    const op = defined(this.ops[this.index]);
    const remaining = opLength(op) - this.offset;
    const take = Math.min(remaining, max);
    let piece: DeltaOp;
    if (typeof op.insert === "string") {
      piece = { insert: op.insert.slice(this.offset, this.offset + take) };
    } else {
      piece = { insert: op.insert };
    }
    if (op.attributes) piece.attributes = { ...op.attributes };
    if (take === remaining) {
      this.index++;
      this.offset = 0;
    } else {
      this.offset += take;
    }
    return piece;
  }
}

function applyAttributes(piece: DeltaOp, change: Attributes | undefined): DeltaOp {
  if (!change) return piece;
  // A null in the change removes that attribute
  const merged: Attributes = Object.fromEntries(
    Object.entries({ ...piece.attributes, ...change }).filter(([key]) => change[key] !== null),
  );
  return Object.keys(merged).length > 0
    ? { insert: piece.insert, attributes: merged }
    : { insert: piece.insert };
}

/**
 * Quill Delta compose of a document (inserts only) with a change. Keeps
 * attributes and embeds intact, so formatting survives in the cached snapshot.
 */
export function composeDelta(document: DeltaOp[], change: DeltaOp[]): DeltaOp[] {
  const result: DeltaOp[] = [];
  // A document is all inserts; a retain or delete left in a stored one holds no text
  const iterator = new InsertIterator(
    document.filter((op) => op.insert !== undefined && op.insert !== ""),
  );

  for (const op of change) {
    if (op.insert !== undefined) {
      if (opLength(op) > 0) pushOp(result, { insert: op.insert, attributes: op.attributes });
    } else if (typeof op.delete === "number") {
      let left = op.delete;
      while (left > 0 && iterator.hasNext()) left -= opLength(iterator.next(left));
    } else if (typeof op.retain === "number") {
      let left = op.retain;
      while (left > 0 && iterator.hasNext()) {
        const piece = iterator.next(left);
        left -= opLength(piece);
        pushOp(result, applyAttributes(piece, op.attributes));
      }
    }
  }
  while (iterator.hasNext()) pushOp(result, iterator.next(Number.POSITIVE_INFINITY));

  return result.map((op) => (op.attributes === undefined ? { insert: op.insert } : op));
}

/** Stands for an image or other embed: nothing a caller would search for. */
const EMBED = "\uFFFC";

interface Unit {
  text: string;
  attributes: Attributes;
}

/** A document character by character, an embed counting as one. */
function units(ops: DeltaOp[]): Unit[] {
  return ops.flatMap((op) => {
    const attributes = op.attributes ?? {};
    if (typeof op.insert === "string") {
      return Array.from(op.insert, (text) => ({ text, attributes }));
    }
    return op.insert === undefined ? [] : [{ text: EMBED, attributes }];
  });
}

const textOf = (list: Unit[]): string => list.map((unit) => unit.text).join("");

/** The document's text with offsets in Quill units, as a rich-text op counts them. */
export function quillText(ops: DeltaOp[]): string {
  return textOf(units(ops));
}

/** Whether keeping `old` gives the character every format `next` asks for. */
function keeps(old: Unit | undefined, next: Unit | undefined, typed: Set<Unit>): boolean {
  if (!next || old?.text !== next.text) return false;
  return Object.entries(next.attributes).every(([key, value]) => {
    const stored = old.attributes[key];
    // A bare URL as typed asks for no more than a target that differs by a
    // slash, or by the punctuation typing would leave off
    return (
      stored === value ||
      stored === `${String(value)}/` ||
      (typed.has(next) && typeof stored === "string" && trimUrl(stored) === value)
    );
  });
}

/** The index of the unit at `offset` of the text. */
function unitAt(list: Unit[], offset: number): number {
  let index = 0;
  for (let at = 0; at < offset; index++) at += defined(list[index]).text.length;
  return index;
}

/** A link written as its own URL, give or take a closing slash on the target. */
interface UrlRun {
  start: number;
  end: number;
  text: string;
  link: string;
}

function urlRuns(list: Unit[]): UrlRun[] {
  const runs: UrlRun[] = [];
  let start = 0;
  list.forEach((unit, index) => {
    const { link } = unit.attributes;
    if (list[index + 1]?.attributes["link"] === link) return;
    const end = index + 1;
    const text = textOf(list.slice(start, end));
    if ((link === text || link === `${text}/`) && BARE_URL.exec(text)?.[0] === text) {
      runs.push({ start, end, text, link });
    }
    start = end;
  });
  return runs;
}

// Where markdownToDelta would link one: at the start, or after a space or "("
const URL_IN_TEXT = /(?<![^\s(])https?:\/\/[^\s<>]+/g;

/** The formats each unit of `segment` should have so that exactly its URLs are linked. */
function linkUrls(segment: Unit[], fixed: Set<Unit>, runs: UrlRun[]): Attributes[] {
  // Text under a link of its own is no part of a URL around it
  const text = segment.map((unit) => (fixed.has(unit) ? " ".repeat(unit.text.length) : unit.text));
  const found = Array.from(text.join("").matchAll(URL_IN_TEXT), (match) => {
    const trimmed = trimUrl(match[0]);
    // A URL the edit left as it was stays as stored: closing slash on the
    // target, punctuation of its own at the end, and all
    const run = runs.find(
      (each) => match[0].startsWith(each.text) && trimUrl(each.text) === trimmed,
    );
    const url = run?.text ?? trimmed;
    return { start: match.index, end: match.index + url.length, link: run?.link ?? url };
  });
  let at = 0;
  return segment.map((unit) => {
    const offset = at;
    at += unit.text.length;
    if (fixed.has(unit)) return unit.attributes;
    const rest = { ...unit.attributes };
    delete rest["link"];
    const url = found.find((each) => offset >= each.start && offset < each.end);
    return url ? { ...rest, link: url.link } : rest;
  });
}

/**
 * The change that replaces `length` units at `start` with `markdown`. Words
 * left unchanged at either end are not touched, so they keep their formatting;
 * what differs takes the formatting of the text where it starts, under any of
 * its own. Where a link written as its own URL is edited, what is then a URL is
 * linked and the rest is not. Returns no ops when nothing would change.
 */
export function replaceInDelta(
  document: DeltaOp[],
  start: number,
  length: number,
  markdown: string,
): DeltaOp[] {
  const all = units(document);
  const first = unitAt(all, start);
  const old = all.slice(first, unitAt(all, start + length));
  const next = units(markdownToDelta(markdown, { blocks: false }));

  // The units of the URLs typed bare, which ask for a link only by being URLs
  const typed = new Set(urlRuns(next).flatMap((run) => next.slice(run.start, run.end)));
  const shorter = Math.min(old.length, next.length);
  let head = 0;
  while (keeps(old[head], next[head], typed)) head++;
  let tail = 0;
  while (tail < shorter - head && keeps(old.at(-1 - tail), next.at(-1 - tail), typed)) tail++;

  const from = first + head;
  const to = first + old.length - tail;
  const replacement = next.slice(head, next.length - tail);
  if (from === to && replacement.length === 0) return [];

  const runs = urlRuns(all);
  const runOver = (index: number) => runs.find((run) => run.start <= index && index < run.end);

  // A pure insertion has nothing it replaces, so it continues what is before it
  const source = from === to && from > first ? from - 1 : from;
  const inherited = inheritedFormats(all, source, first, from);
  if (runOver(source)) delete inherited["link"];

  // A new line break ends a line like the one it splits, as Enter does in the editor
  const lineFormats = all.slice(from).find((unit) => unit.text === "\n")?.attributes ?? {};
  // Units under a link given by label, which no URL rule overrides
  const labelled = new Set<Unit>();
  const asked = (unit: Unit | undefined) => !!unit && "link" in unit.attributes && !typed.has(unit);
  old.slice(0, head).forEach((unit, index) => {
    if (asked(next[index])) labelled.add(unit);
  });
  old.slice(old.length - tail).forEach((unit, index) => {
    if (asked(next[next.length - tail + index])) labelled.add(unit);
  });
  const added = replacement.map((unit) => {
    if (unit.text === "\n") return { text: unit.text, attributes: lineFormats };
    const merged = { text: unit.text, attributes: { ...inherited, ...unit.attributes } };
    if ("link" in merged.attributes && !typed.has(unit)) labelled.add(merged);
    return merged;
  });

  // Read along with the new text: what is left of a URL on either side, and the
  // rest of the match, so that what was quoted after the change can join it
  const runAt = (at: number) => runs.find((run) => run.start < at && at <= run.end);
  // A URL that ends before the match is none of the edit's business
  const before = runAt(from);
  const headStart = before && first < before.end ? before.start : from;
  const reach = first + old.length;
  const kept = all.slice(to, runAt(reach)?.end ?? reach);
  kept.forEach((unit, index) => {
    const run = runOver(to + index);
    // Nor is one that the change stops short of, unless the match starts with it
    const apart = !run || (run.start >= to && run.start > first);
    if ("link" in unit.attributes && apart) labelled.add(unit);
  });
  const linked = linkUrls([...all.slice(headStart, from), ...added, ...kept], labelled, runs);

  const change: DeltaOp[] = [];
  // Text passed over unchanged, not yet written: at the end it needs no op
  let skipped = textOf(all.slice(0, headStart)).length;
  const flush = () => {
    if (skipped > 0) change.push({ retain: skipped });
    skipped = 0;
  };
  // Keeps a unit, giving it the link it should now have: null removes one
  const keep = (unit: Unit, attributes: Attributes) => {
    const link = attributes["link"] ?? null;
    if (link === (unit.attributes["link"] ?? null)) {
      skipped += unit.text.length;
      return;
    }
    const last = change.at(-1);
    if (skipped === 0 && last?.retain !== undefined && last.attributes?.["link"] === link) {
      last.retain += unit.text.length;
      return;
    }
    flush();
    change.push({ retain: unit.text.length, attributes: { link } });
  };
  all.slice(headStart, from).forEach((unit, index) => {
    keep(unit, defined(linked[index]));
  });
  flush();
  if (to > from) change.push({ delete: textOf(all.slice(from, to)).length });
  added.forEach((unit, index) => {
    pushInsert(change, unit.text, defined(linked[from - headStart + index]));
  });
  kept.forEach((unit, index) => {
    keep(unit, defined(linked[from - headStart + added.length + index]));
  });
  return change;
}

/** The formats of `all[source]` that new text continues. */
function inheritedFormats(all: Unit[], source: number, first: number, from: number): Attributes {
  const unit = all[source];
  if (!unit || unit.text === "\n") return {};
  const inherited = { ...unit.attributes };
  // A link does not grow past its own end unless the match began inside it
  const { link } = inherited;
  if (all[first]?.attributes["link"] !== link && all[from]?.attributes["link"] !== link) {
    delete inherited["link"];
  }
  return inherited;
}
