import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogNotFoundError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import type { NoteBlock, RichText, TripPlan } from "../types.js";
import { isChecklistBlock, isPlaceBlock } from "../types.js";
import { type DeltaOp, deltaOps, markdownToDelta, richTextEdit } from "../rich-text.js";
import { findDaySectionByDate, submitOp } from "./shared.js";
import { extractDeltaText } from "./remove-note.js";
import { errorResult, runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined } from "../guards.js";

export const editNoteInputSchema = {
  trip_key: z.string().min(1).describe("The trip to edit."),
  old_text: z
    .string()
    .min(1)
    .describe(
      "Substring to find and replace (case-insensitive). Matches the visible text, without Markdown markers.",
    ),
  new_text: z
    .string()
    .describe(
      "Replacement text. Supports inline Markdown: **bold**, _italic_, ~~strike~~, <u>underline</u> and [label](https://…) links. To change list formatting, rewrite the whole note instead.",
    ),
  day: z
    .string()
    .optional()
    .describe(
      "Optional day to search. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. Omit to search the entire trip.",
    ),
};

export const editNoteDescription = `
Edits note content in a Wanderlog trip by finding and replacing a substring.

Searches across freestanding notes, place annotations, and checklist titles and items.
The match is case-insensitive. If exactly one match is found, the replacement is made in place.
If no matches are found, an error is returned. If multiple matches are found, a numbered list
of previews is returned — call again with a more specific substring.

Use the optional 'day' filter to limit the search to a specific day.
`.trim();

interface Args {
  trip_key: string;
  old_text: string;
  new_text: string;
  day?: string | undefined;
}

interface RichTextTarget {
  kind: "rich-text";
  label: string;
  preview: string;
  sectionIndex: number;
  blockIndex: number;
  fieldPath: (string | number)[];
  stored: RichText | undefined;
  offset: number;
  matchedLen: number;
  /** How often the query occurs in this one field; only a single one may be edited. */
  occurrences: number;
  crossesBoundary: boolean;
}

interface PlainTarget {
  kind: "plain";
  label: string;
  preview: string;
  sectionIndex: number;
  blockIndex: number;
  fieldPath: (string | number)[];
  oldValue: string;
  offset: number;
  matchedLen: number;
  /** How often the query occurs in this one field; only a single one may be edited. */
  occurrences: number;
}

export type EditTarget = RichTextTarget | PlainTarget;

/** Stands for an image or other embed: nothing a caller would search for. */
const EMBED = "\uFFFC";

function previewText(text: string): string {
  const flat = text.replace(/\n/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 57)}…` : flat;
}

/** Lower case, one code point at a time, with each one's offset in `text`. */
function foldCase(text: string): { folded: string; offsets: Map<number, number> } {
  let folded = "";
  let offset = 0;
  // Where a folded character starts, the offset it came from
  const offsets = new Map<number, number>([[0, 0]]);
  for (const char of text) {
    // A final sigma is the same letter as the others
    folded += char.toLowerCase().replace("ς", "σ");
    offset += char.length;
    offsets.set(folded.length, offset);
  }
  return { folded, offsets };
}

/**
 * Where `query` occurs in `text`, ignoring case, in offsets into `text`: "İ"
 * lower-cases to two units, so offsets in a lower-cased copy are not those.
 */
function findMatch(
  text: string,
  query: string,
): { offset: number; matchedLen: number; occurrences: number } | null {
  const { folded, offsets } = foldCase(text);
  const needle = foldCase(query).folded;
  const matches: { offset: number; matchedLen: number }[] = [];
  for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + 1)) {
    const start = offsets.get(at);
    const end = offsets.get(at + needle.length);
    // Both ends must fall between characters, not inside what one folded to
    if (start !== undefined && end !== undefined) {
      matches.push({ offset: start, matchedLen: end - start });
    }
  }
  const [first] = matches;
  return first ? { ...first, occurrences: matches.length } : null;
}

function matchInDelta(
  delta: RichText | undefined,
  query: string,
): { offset: number; matchedLen: number; occurrences: number; crossesBoundary: boolean } | null {
  const boundaries: number[] = [];
  let plainText = "";
  for (const op of deltaOps(delta)) {
    boundaries.push(plainText.length);
    // An embed takes one Quill position, so it must take one here
    if (typeof op.insert === "string") plainText += op.insert;
    else if (op.insert !== undefined) plainText += EMBED;
  }
  const match = findMatch(plainText, query);
  if (!match) return null;
  const matchEnd = match.offset + match.matchedLen;
  const crossesBoundary = boundaries.some((b) => b > match.offset && b < matchEnd);
  return { ...match, crossesBoundary };
}

export function findEditTargets(trip: TripPlan, query: string, day?: string): EditTarget[] {
  const sections = trip.itinerary.sections;
  const targets: EditTarget[] = [];
  let sectionIndices: number[];
  if (day) {
    const resolved = resolveDay(trip, day);
    const found = findDaySectionByDate(trip, resolved.date);
    if (!found) return [];
    sectionIndices = [found.index];
  } else {
    sectionIndices = Array.from({ length: sections.length }, (_, i) => i);
  }

  for (const si of sectionIndices) {
    const section = defined(sections[si]);
    for (const [bi, block] of section.blocks.entries()) {
      const blockBase: (string | number)[] = ["itinerary", "sections", si, "blocks", bi];

      if (block.type === "note") {
        const delta = (block as NoteBlock).text;
        const m = matchInDelta(delta, query);
        if (m) {
          targets.push({
            kind: "rich-text",
            label: "note",
            preview: `Note: "${previewText(extractDeltaText(delta))}"`,
            sectionIndex: si,
            blockIndex: bi,
            fieldPath: [...blockBase, "text"],
            stored: delta,
            offset: m.offset,
            matchedLen: m.matchedLen,
            occurrences: m.occurrences,
            crossesBoundary: m.crossesBoundary,
          });
        }
      } else if (isPlaceBlock(block)) {
        const delta = block.text;
        if (delta) {
          const m = matchInDelta(delta, query);
          if (m) {
            targets.push({
              kind: "rich-text",
              label: `"${block.place.name}" annotation`,
              preview: `"${block.place.name}" annotation: "${previewText(extractDeltaText(delta))}"`,
              sectionIndex: si,
              blockIndex: bi,
              fieldPath: [...blockBase, "text"],
              stored: delta,
              offset: m.offset,
              matchedLen: m.matchedLen,
              occurrences: m.occurrences,
              crossesBoundary: m.crossesBoundary,
            });
          }
        }
      } else if (isChecklistBlock(block)) {
        const cb = block;
        // Checklist title (plain string)
        const title = cb.title ?? "";
        const inTitle = findMatch(title, query);
        if (inTitle) {
          targets.push({
            kind: "plain",
            label: "checklist title",
            preview: `Checklist title: "${previewText(title)}"`,
            sectionIndex: si,
            blockIndex: bi,
            fieldPath: [...blockBase, "title"],
            oldValue: title,
            ...inTitle,
          });
        }
        // Checklist items
        for (const [ii, item] of cb.items.entries()) {
          const m = matchInDelta(item.text, query);
          if (m) {
            targets.push({
              kind: "rich-text",
              label: "checklist item",
              preview: `Checklist item: "${previewText(extractDeltaText(item.text))}"`,
              sectionIndex: si,
              blockIndex: bi,
              fieldPath: [...blockBase, "items", ii, "text"],
              stored: item.text,
              offset: m.offset,
              matchedLen: m.matchedLen,
              occurrences: m.occurrences,
              crossesBoundary: m.crossesBoundary,
            });
          }
        }
      }
    }
  }

  return targets;
}

export async function editNote(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const targets = findEditTargets(trip, args.old_text, args.day);
      if (targets.length === 0) {
        throw new WanderlogNotFoundError("Note", args.old_text);
      }
      if (targets.length > 1) {
        const lines = targets
          .slice(0, 5)
          .map((target, index) => `  ${String(index + 1)}. ${target.preview}`)
          .join("\n");
        const suffix = targets.length > 5 ? `\n  (${String(targets.length - 5)} more…)` : "";
        return {
          response: errorResult(
            `"${args.old_text}" matches ${String(targets.length)} notes:\n${lines}${suffix}\n\nCall again with a more specific substring to identify the one you want.`,
          ),
        };
      }
      const target = defined(targets[0]);
      if (target.occurrences > 1) {
        return {
          response: errorResult(
            `"${args.old_text}" occurs ${String(target.occurrences)} times in one ${target.label}, and nothing was changed:\n  ${target.preview}\n\nCall again with a longer substring, including some of the text around the one you mean.`,
          ),
        };
      }
      if (target.kind === "rich-text" && target.crossesBoundary) {
        return {
          response: errorResult(
            `Cannot replace "${args.old_text}": the match crosses a formatting boundary (e.g. a link or bold section). Use a more specific substring that stays within one formatting run.`,
          ),
        };
      }
      let ops: Json0Op[];
      if (target.kind === "rich-text") {
        const change: DeltaOp[] = [];
        if (target.offset > 0) change.push({ retain: target.offset });
        change.push({ delete: target.matchedLen });
        if (args.new_text) change.push(...markdownToDelta(args.new_text, { blocks: false }));
        ops = [richTextEdit(target.fieldPath, target.stored, change)];
      } else {
        const newValue =
          target.oldValue.slice(0, target.offset) +
          args.new_text +
          target.oldValue.slice(target.offset + target.matchedLen);
        ops = [{ p: target.fieldPath, od: target.oldValue, oi: newValue }];
      }
      await submit(ops);
      return { targetLabel: target.label, tripTitle: trip.title };
    });
    if ("response" in result) return result.response;

    const oldPreview = previewText(args.old_text);
    const newPreview = previewText(args.new_text || "(empty)");
    return textResult(
      `Updated ${result.targetLabel} in "${result.tripTitle}". Changed "${oldPreview}" → "${newPreview}".`,
    );
  });
}
