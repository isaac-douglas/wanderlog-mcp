import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogNotFoundError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import type { NoteBlock, RichText, Section, TripPlan } from "../types.js";
import { isChecklistBlock, isPlaceBlock } from "../types.js";
import {
  deltaOps,
  deltaPlainText,
  quillText,
  replaceInDelta,
  richTextEdit,
  toDelta,
} from "../rich-text.js";
import { findDaySectionByDate, headingLabel, submitOp } from "./shared.js";
import { errorResult, quoted, runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined, titleText, oneLine } from "../guards.js";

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
      "Replacement text. Supports inline Markdown: **bold**, _italic_, ~~strike~~, <u>underline</u> and [label](https://…) links. New text takes the formatting where the change starts, so plain text never removes formatting: to do that, or to change list formatting, rewrite the note (wanderlog_remove_note then wanderlog_add_note; wanderlog_annotate_place for a place). To change a link's target, pass [text](url). Text added after bold or italic words quoted in old_text continues their formatting. Added text joins a link only if old_text starts in that link: quote the plain text before it to stay out.",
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

const flatten = (text: string): string => text.replace(/\n/g, " ").trim();

/** At most sixty characters of a note, around `offset` when the start would not show it. */
function previewText(delta: RichText | undefined, offset: number, matchedLen: number): string {
  const text = quillText(deltaOps(delta));
  const start = offset + matchedLen > 57 ? Math.max(0, offset - 20) : 0;
  const cut = start + 60 < text.trimEnd().length;
  const shown = text.slice(start, cut ? start + 57 : undefined).replaceAll("\uFFFC", "");
  return `${start > 0 ? "…" : ""}${flatten(shown)}${cut ? "…" : ""}`;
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

function matchInDelta(delta: RichText | undefined, query: string) {
  return findMatch(quillText(deltaOps(delta)), query);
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
            preview: `Note: "${previewText(delta, m.offset, m.matchedLen)}"`,
            sectionIndex: si,
            blockIndex: bi,
            fieldPath: [...blockBase, "text"],
            stored: delta,
            offset: m.offset,
            matchedLen: m.matchedLen,
            occurrences: m.occurrences,
          });
        }
      } else if (isPlaceBlock(block)) {
        const delta = block.text;
        if (delta) {
          const m = matchInDelta(delta, query);
          if (m) {
            targets.push({
              kind: "rich-text",
              label: `"${oneLine(block.place.name)}" annotation`,
              preview: `"${oneLine(block.place.name)}" annotation: "${previewText(delta, m.offset, m.matchedLen)}"`,
              sectionIndex: si,
              blockIndex: bi,
              fieldPath: [...blockBase, "text"],
              stored: delta,
              offset: m.offset,
              matchedLen: m.matchedLen,
              occurrences: m.occurrences,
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
            preview: `Checklist title: "${previewText(toDelta([{ insert: title }]), inTitle.offset, inTitle.matchedLen)}"`,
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
              preview: `Checklist item: "${previewText(item.text, m.offset, m.matchedLen)}"`,
              sectionIndex: si,
              blockIndex: bi,
              fieldPath: [...blockBase, "items", ii, "text"],
              stored: item.text,
              offset: m.offset,
              matchedLen: m.matchedLen,
              occurrences: m.occurrences,
            });
          }
        }
      }
    }
  }

  return targets;
}

/** The list or day whose own note holds `query`: not a block, so not edited here. */
function sectionWithNote(trip: TripPlan, query: string, day?: string): Section | undefined {
  const only = day ? resolveDay(trip, day).id : undefined;
  return trip.itinerary.sections.find(
    (section) =>
      (only === undefined || section.id === only) && matchInDelta(section.text, query) !== null,
  );
}

function ownNoteElsewhere(query: string, section: Section): WanderlogValidationError {
  const isDay = section.mode === "dayPlan";
  const where = isDay ? `day ${String(section.date)}` : `"${headingLabel(section)}"`;
  const tool = isDay ? "wanderlog_rename_day" : "wanderlog_update_section";
  return new WanderlogValidationError(
    `"${query}" is in the own note of ${where}, which wanderlog_edit_note does not change. Nothing was changed.`,
    `Rewrite that note with ${tool} and its "note" parameter.`,
  );
}

/** The ops that make the edit; none when the note already reads that way. */
function editOps(target: EditTarget, newText: string): Json0Op[] {
  if (target.kind === "rich-text") {
    const { stored, offset, matchedLen } = target;
    const change = replaceInDelta(deltaOps(stored), offset, matchedLen, newText);
    return change.length === 0 ? [] : [richTextEdit(target.fieldPath, stored, change)];
  }
  const { fieldPath, oldValue, offset, matchedLen } = target;
  const newValue = oldValue.slice(0, offset) + newText + oldValue.slice(offset + matchedLen);
  return newValue === oldValue ? [] : [{ p: fieldPath, od: oldValue, oi: newValue }];
}

/** What to do when the caller meant to change formatting and nothing changed. */
function formattingAdvice(target: EditTarget): string {
  if (target.kind === "plain") return "";
  const kept = " Plain new_text keeps the formatting and links that are there";
  const retarget = " To change a link's target, pass [text](url).";
  if (target.label === "checklist item") {
    return `${kept}, and no tool can remove them from a checklist item.${retarget}`;
  }
  const tool =
    target.label === "note"
      ? "wanderlog_remove_note and then wanderlog_add_note"
      : "wanderlog_annotate_place";
  return `${kept}; to remove them, rewrite it with ${tool}.${retarget}`;
}

/** The edited field's words as they now stand. */
function readField(trip: TripPlan, target: EditTarget): string {
  let value: unknown = trip;
  for (const key of target.fieldPath) value = (value as Record<string | number, unknown>)[key];
  return target.kind === "plain" ? (value as string) : deltaPlainText(value as RichText);
}

export async function editNote(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const targets = findEditTargets(trip, args.old_text, args.day);
      if (targets.length === 0) {
        const own = sectionWithNote(trip, args.old_text, args.day);
        if (own) throw ownNoteElsewhere(args.old_text, own);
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
      const ops = editOps(target, args.new_text);
      if (ops.length === 0) {
        return {
          response: textResult(
            `Nothing changed: the ${target.label} in "${titleText(trip.title)}" already reads that way.${formattingAdvice(target)}`,
          ),
        };
      }
      await submit(ops);
      return {
        targetLabel: target.label,
        tripTitle: titleText(trip.title),
        reads: readField(entry.snapshot, target),
      };
    });
    if ("response" in result) return result.response;

    // Nearly always whole: cut short, a change near the end would read as no change
    const oldPreview = quoted(args.old_text);
    const newPreview = quoted(args.new_text || "(empty)");
    return textResult(
      `Updated ${result.targetLabel} in "${result.tripTitle}". Changed "${oldPreview}" → "${newPreview}". It now reads: "${quoted(result.reads)}"`,
    );
  });
}
