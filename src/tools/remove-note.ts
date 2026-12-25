import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogNotFoundError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import { deltaPlainText } from "../rich-text.js";
import type { NoteBlock, RichText, TripPlan } from "../types.js";
import { findDaySectionByDate, submitOp } from "./shared.js";
import { errorResult, runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined, titleText, holding, cannotPick } from "../guards.js";

export const removeNoteInputSchema = {
  trip_key: z.string().min(1).describe("The trip to remove from."),
  text: z.string().min(1).describe("Substring to match against note content (case-insensitive)."),
  day: z
    .string()
    .optional()
    .describe(
      "Optional day to search. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. Omit to search the entire trip.",
    ),
};

export const removeNoteDescription = `
Removes a note block from a Wanderlog trip by matching a substring of its text content.

The match is case-insensitive. If exactly one note matches, it is deleted. If no notes match,
an error is returned. If multiple notes match, a list of previews is returned — supply a more
specific substring to narrow to one.

Use the optional 'day' filter to limit the search to a specific day.
`.trim();

interface Args {
  trip_key: string;
  text: string;
  day?: string | undefined;
}

export interface NoteMatch {
  sectionIndex: number;
  blockIndex: number;
  plainText: string;
  block: NoteBlock;
}

export function extractDeltaText(delta: RichText | undefined): string {
  return deltaPlainText(delta);
}

export function extractPlainText(block: NoteBlock): string {
  return extractDeltaText(block.text);
}

export function findNoteMatches(trip: TripPlan, query: string, day?: string): NoteMatch[] {
  const lowerQuery = query.toLowerCase();
  const sections = trip.itinerary.sections;
  const matches: NoteMatch[] = [];

  let sectionIndices: number[];
  if (day) {
    const resolved = resolveDay(trip, day);
    const found = findDaySectionByDate(trip, resolved.date);
    if (!found) return [];
    sectionIndices = [found.index];
  } else {
    sectionIndices = Array.from({ length: sections.length }, (_, i) => i);
  }

  for (const sectionIndex of sectionIndices) {
    const section = defined(sections[sectionIndex]);
    for (const [blockIndex, block] of section.blocks.entries()) {
      if (block.type !== "note") continue;
      const noteBlock = block as NoteBlock;
      const plainText = extractPlainText(noteBlock);
      matches.push({ sectionIndex, blockIndex, plainText, block: noteBlock });
    }
  }

  return holding(matches, lowerQuery, (m) => m.plainText.toLowerCase());
}

function dayOf(trip: TripPlan, { sectionIndex }: NoteMatch): string | null | undefined {
  return defined(trip.itinerary.sections[sectionIndex]).date;
}

function notePreview(plainText: string): string {
  const flat = plainText.replace(/\n/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 57)}…` : flat;
}

export async function removeNote(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const matches = findNoteMatches(trip, args.text, args.day);
      if (matches.length === 0) {
        throw new WanderlogNotFoundError("Note", args.text);
      }
      if (matches.length > 1) {
        // Only a day narrows, and only where they differ in it
        const byDay = !args.day && new Set(matches.map((m) => dayOf(trip, m))).size > 1;
        const lines = matches
          .slice(0, 5)
          .map((m, i) => {
            const date = byDay && dayOf(trip, m);
            return `  ${String(i + 1)}. "${notePreview(m.plainText)}"${date ? ` (day ${date})` : ""}`;
          })
          .join("\n");
        const suffix = matches.length > 5 ? `\n  (${String(matches.length - 5)} more…)` : "";
        const stuck = cannotPick(
          matches,
          (m) => m.plainText.toLowerCase(),
          (wanted, other) =>
            byDay && !!dayOf(trip, wanted) && dayOf(trip, other) !== dayOf(trip, wanted),
        );
        return {
          response: errorResult(
            `"${args.text}" matches ${String(matches.length)} notes:\n${lines}${suffix}\n\nCall again with a more specific substring to identify the one you want${byDay ? ", or add 'day'" : ""}.${stuck}`,
          ),
        };
      }
      const { sectionIndex, blockIndex, block, plainText } = defined(matches[0]);
      const blockId = block.id;
      const ops: Json0Op[] = [
        { p: ["itinerary", "sections", sectionIndex, "blocks", blockIndex], ld: block },
      ];
      await submit(ops);
      const remains = entry.snapshot.itinerary.sections.some((section) =>
        section.blocks.some((candidate) => candidate.id === blockId),
      );
      if (remains) throw new WanderlogError("Removed note is still present", "stale_target");
      return { plainText, tripTitle: titleText(trip.title) };
    });
    if ("response" in result) return result.response;
    const text = `Removed note "${notePreview(result.plainText)}" from "${result.tripTitle}".`;
    return textResult(text);
  });
}
