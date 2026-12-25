import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import { findDaySectionByDate, submitOp } from "./shared.js";
import { noteNow, SECTION_NOTE_HELP, sectionNoteOps } from "./section-note.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText, oneLine } from "../guards.js";

export const renameDayInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the day to rename."),
  day: z
    .string()
    .min(1)
    .describe('Which day to rename. Accepts "day 3", "May 4", or "2026-05-04".'),
  heading: z
    .string()
    .optional()
    .describe(
      'New heading for the day. Use "" (empty string) to clear the heading back to the auto-generated default.',
    ),
  note: z.string().optional().describe(`The day's own note, ${SECTION_NOTE_HELP}`),
};

export const renameDayDescription = `
Sets the heading/subheading of a specific day in a Wanderlog trip, its own note ("note"), or
both.

Day headings appear in the itinerary as the title for each day section (e.g. "Barcelona",
"Ronda + Malaga"). Use this tool to replace them with more descriptive titles.

Pass an empty string for "heading" to reset the day back to Wanderlog's auto-generated heading.
`.trim();

interface Args {
  trip_key: string;
  day: string;
  heading?: string | undefined;
  note?: string | undefined;
}

export async function renameDay(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const { heading: newHeading, note } = args;
    if (newHeading === undefined && note === undefined) {
      throw new WanderlogValidationError("Give 'heading', 'note' or both. Nothing was changed.");
    }
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const daySection = resolveDay(trip, args.day);
      const found = findDaySectionByDate(trip, daySection.date);
      if (!found) {
        throw new WanderlogValidationError(`Day ${args.day} not found in trip`);
      }
      const oldHeading = found.section.heading;
      const renamed = newHeading !== undefined && oldHeading !== newHeading;
      const noteOps = note === undefined ? [] : sectionNoteOps(found.index, found.section, note);
      if (!renamed && noteOps.length === 0) {
        const already =
          newHeading === undefined
            ? `Nothing changed: the note on day ${daySection.date} already reads that way.`
            : `Day ${daySection.date} heading is already "${newHeading}" — no change made.`;
        return { response: textResult(already) };
      }
      const ops: Json0Op[] = [];
      if (renamed) {
        ops.push({
          p: ["itinerary", "sections", found.index, "heading"],
          od: oldHeading,
          oi: newHeading,
        });
      }
      await submit([...ops, ...noteOps]);
      const parts: string[] = [];
      if (renamed) {
        parts.push(
          `Renamed day ${daySection.date} in "${titleText(trip.title)}": "${oneLine(oldHeading) || "(auto-generated)"}" → "${newHeading || "(auto-generated)"}"`,
        );
      } else {
        parts.push(`Updated day ${daySection.date} in "${titleText(trip.title)}".`);
      }
      if (noteOps.length > 0) {
        parts.push(noteNow(entry.snapshot.itinerary.sections.find((s) => s.id === daySection.id)));
      }
      return { text: parts.join(" ") };
    });
    if ("response" in result) return result.response;
    return textResult(result.text);
  });
}
