import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { describeBlock, twinNote } from "../resolvers/booking.js";
import { retryAdvice } from "../resolvers/retry.js";
import { refuseUnclearPlace, resolvePlaceRef } from "../resolvers/place-ref.js";
import {
  deltaPlainText,
  markdownToDelta,
  NOTE_MARKDOWN_HINT,
  richTextEdit,
  toDelta,
} from "../rich-text.js";
import type { PlaceBlock, RichText } from "../types.js";
import {
  assertBlockAtPath,
  buildNoteReplaceDelta,
  describeTimes,
  findBlockById,
  normalizeNote,
  submitOp,
  validateTimeInputs,
} from "./shared.js";
import { blockName } from "./move-block.js";
import { extractDeltaText } from "./remove-note.js";
import { noteAlreadyReads } from "./section-note.js";
import { errorResult, quoted, runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText, oneLine } from "../guards.js";

export const annotatePlaceInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the place."),
  place: z
    .string()
    .min(1)
    .describe(
      "Natural-language reference to the place. Examples: 'Sensō-ji', 'the hotel', 'Queenstown Gardens on day 2'. Supports ordinals for duplicates: '2nd Starbucks'.",
    ),
  note: z
    .string()
    .optional()
    .describe(
      `Set or replace the inline note on this place. Practical context: transit, tips, timing, what to see. ${NOTE_MARKDOWN_HINT} To keep existing formatting, start from the note as wanderlog_get_trip renders it (Markdown, detailed format, minus the six spaces it indents continuation lines with) and write it back whole.`,
    ),
  start_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe("Set or replace the start time (HH:mm format)."),
  end_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe("Set or replace the end time (HH:mm format)."),
};

export const annotatePlaceDescription = `
Updates an existing place in a Wanderlog trip with an inline note, start/end time, or both.
Use this to enrich places that were already added — set practical context, scheduled times,
or both in one call.

At least one of note, start_time, or end_time must be provided.

The place is resolved by natural-language reference (same syntax as wanderlog_remove_place).
If ambiguous, returns a disambiguation list without making changes.
`.trim();

interface Args {
  trip_key: string;
  place: string;
  note?: string | undefined;
  start_time?: string | undefined;
  end_time?: string | undefined;
}

/** The text `note` is stored as: its last line is a list item only when newline-terminated. */
function writtenText(note: string): string {
  return deltaPlainText(markdownToDelta(`${normalizeNote(note)}\n`));
}

/** A time as stored, if it is one that can be compared with a new one. */
function storedTime(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{2}:\d{2}$/.test(value) ? value : undefined;
}

/** The time window the place will have; refuses one that a single new end leaves empty. */
function newTimes(args: Args, block: Partial<PlaceBlock>, placeName: string) {
  const start = args.start_time ?? storedTime(block.startTime);
  const end = args.end_time ?? storedTime(block.endTime);
  if ((args.start_time || args.end_time) && start && start === end) {
    const [given, kept] = args.start_time ? ["start_time", "end"] : ["end_time", "start"];
    throw new WanderlogValidationError(
      `${given} (${start}) is the ${kept} time already saved on ${placeName}. Nothing was changed.`,
      "Pass both start_time and end_time to set a new window.",
    );
  }
  return { start, end };
}

/** Whether everything given is what the block holds, formatting included. */
function saysAlready(args: Args, block: Partial<PlaceBlock>): boolean {
  if (args.start_time && block.startTime !== args.start_time) return false;
  if (args.end_time && block.endTime !== args.end_time) return false;
  return !args.note || noteAlreadyReads(block.text, args.note);
}

export async function annotatePlace(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    validateTimeInputs(args.start_time, args.end_time);
    if (!args.note && !args.start_time && !args.end_time) {
      throw new WanderlogValidationError(
        "At least one of note, start_time, or end_time must be provided",
      );
    }

    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      refuseUnclearPlace(entry.snapshot, args.place);
      const resolved = resolvePlaceRef(entry.snapshot, args.place);
      if (resolved.kind === "none") {
        throw new WanderlogError(
          `No place matching "${args.place}" found in "${titleText(entry.snapshot.title)}"`,
          "place_ref_not_found",
          {
            hint: "Check the place name or use wanderlog_get_trip to see what's in the itinerary.",
            followUps: [
              `Call wanderlog_get_trip with trip_key "${args.trip_key}" to see all places.`,
            ],
          },
        );
      }
      if (resolved.kind === "ambiguous") {
        const { notes, advice } = retryAdvice(
          entry.snapshot,
          resolved.candidates,
          args.place,
          (ref) => resolvePlaceRef(entry.snapshot, ref),
        );
        const lines = resolved.candidates.map((c, i) => {
          const name = describeBlock(c.block);
          const loc = c.section.date
            ? `day ${c.section.date}`
            : oneLine(c.section.heading || "untitled");
          return `  ${String(i + 1)}. ${name} (${loc})${String(notes[i])}`;
        });
        return {
          response: errorResult(
            `Multiple places match "${args.place}":\n${lines.join("\n")}\n\n${advice ?? `Retry with a more specific reference or an ordinal prefix (e.g. "1st ${args.place}").`}`,
          ),
        };
      }

      const blockId = resolved.match.block.id;
      const placeName = blockName(resolved.match.block);
      // Read before the edit, which makes it differ from its twins
      const twins = twinNote(entry.snapshot, resolved.match.block);
      const times = newTimes(args, resolved.match.block as Partial<PlaceBlock>, placeName);

      if (saysAlready(args, resolved.match.block as Partial<PlaceBlock>)) {
        return {
          response: textResult(
            `Nothing changed: ${placeName} in "${titleText(entry.snapshot.title)}" already has that ${args.note ? "note" : "time"}.`,
          ),
        };
      }

      if (args.note) {
        const current = findBlockById(entry.snapshot, blockId);
        if (!current) throw new WanderlogError("Place moved or was removed", "stale_target");
        const target = assertBlockAtPath(
          entry.snapshot,
          current.sectionIndex,
          current.blockIndex,
          blockId,
        );
        const path = [
          "itinerary",
          "sections",
          current.sectionIndex,
          "blocks",
          current.blockIndex,
          "text",
        ];
        const stored = (target as { text?: RichText }).text;
        const change = buildNoteReplaceDelta(toDelta(stored), args.note);
        const textOps: Json0Op[] = [richTextEdit(path, stored, change)];
        await submit(textOps);
      }

      if (args.start_time || args.end_time) {
        const current = findBlockById(entry.snapshot, blockId);
        if (!current) throw new WanderlogError("Place moved or was removed", "stale_target");
        const block = assertBlockAtPath(
          entry.snapshot,
          current.sectionIndex,
          current.blockIndex,
          blockId,
        );
        const blockPath = [
          "itinerary",
          "sections",
          current.sectionIndex,
          "blocks",
          current.blockIndex,
        ];
        const timeOps: Json0Op[] = [];
        const existingBlock = block as Partial<PlaceBlock>;
        if (args.start_time) {
          const op: Json0Op = { p: [...blockPath, "startTime"], oi: args.start_time };
          if ("startTime" in existingBlock) op.od = existingBlock.startTime;
          timeOps.push(op);
        }
        if (args.end_time) {
          const op: Json0Op = { p: [...blockPath, "endTime"], oi: args.end_time };
          if ("endTime" in existingBlock) op.od = existingBlock.endTime;
          timeOps.push(op);
        }
        await submit(timeOps);
      }

      const updated = findBlockById(entry.snapshot, blockId)?.block;
      if (!updated) {
        throw new WanderlogError("Updated place could not be verified", "stale_target");
      }
      const record = updated as Partial<PlaceBlock>;
      // Equality, not `includes`: an appended note still contains the new text.
      const noteText = normalizeNote(extractDeltaText(record.text));
      if (
        !entry.othersChanged &&
        ((args.note && noteText !== normalizeNote(writtenText(args.note))) ||
          (args.start_time && record.startTime !== args.start_time) ||
          (args.end_time && record.endTime !== args.end_time))
      ) {
        throw new WanderlogError("Updated place fields could not be verified", "stale_target");
      }
      return { placeName, times, twins, tripTitle: titleText(entry.snapshot.title) };
    });
    if ("response" in result) return result.response;

    const parts = [`Updated ${result.placeName} in "${result.tripTitle}".${result.twins}`];
    if (args.start_time || args.end_time) {
      parts.push(`Time: ${describeTimes(result.times.start, result.times.end)}.`);
    }
    if (args.note) {
      parts.push(`Note: "${quoted(args.note)}"`);
    }
    return textResult(parts.join(" "));
  });
}
