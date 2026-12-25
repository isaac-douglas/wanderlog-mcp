import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import { findDaySectionByDate, submitOp } from "./shared.js";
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
    .describe(
      'New heading for the day. Use "" (empty string) to clear the heading back to the auto-generated default.',
    ),
};

export const renameDayDescription = `
Renames the heading/subheading of a specific day in a Wanderlog trip.

Day headings appear in the itinerary as the title for each day section (e.g. "Barcelona",
"Ronda + Malaga"). Use this tool to replace them with more descriptive titles.

Pass an empty string for "heading" to reset the day back to Wanderlog's auto-generated heading.
`.trim();

interface Args {
  trip_key: string;
  day: string;
  heading: string;
}

export async function renameDay(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const newHeading = args.heading;
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const daySection = resolveDay(trip, args.day);
      const found = findDaySectionByDate(trip, daySection.date);
      if (!found) {
        throw new WanderlogValidationError(`Day ${args.day} not found in trip`);
      }
      const oldHeading = found.section.heading;
      if (oldHeading === newHeading) {
        return {
          response: textResult(
            `Day ${daySection.date} heading is already "${newHeading}" — no change made.`,
          ),
        };
      }
      const ops: Json0Op[] = [
        {
          p: ["itinerary", "sections", found.index, "heading"],
          od: oldHeading,
          oi: newHeading,
        },
      ];
      await submit(ops);
      return { date: daySection.date, oldHeading, tripTitle: titleText(trip.title) };
    });
    if ("response" in result) return result.response;

    const oldLabel = oneLine(result.oldHeading) || "(auto-generated)";
    const newLabel = newHeading || "(auto-generated)";
    const text = `Renamed day ${result.date} in "${result.tripTitle}": "${oldLabel}" → "${newLabel}"`;
    return textResult(text);
  });
}
