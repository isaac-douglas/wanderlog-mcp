import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import {
  isCustomSection,
  resolveSectionRef,
  submitOp,
  findPlacesToVisitSection,
  headingLabel,
  assertNotUntitled,
  BLANK_SECTION,
} from "./shared.js";
import { noteNow, SECTION_NOTE_HELP, sectionNoteOps } from "./section-note.js";
import type { Section, TripPlan } from "../types.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText, oneLine } from "../guards.js";

export const updateSectionInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the section to update."),
  section: z
    .string()
    .min(1, BLANK_SECTION)
    .describe(
      "The section to update, identified by its current heading (e.g. 'Food & Drink', 'Places to visit'). Use wanderlog_get_trip to see available sections.",
    ),
  heading: z
    .string()
    .optional()
    .describe(
      'New heading for the section. Pass "" (empty string) to clear it back to an untitled section.',
    ),
  note: z.string().optional().describe(`The section's own note, ${SECTION_NOTE_HELP}`),
};

export const updateSectionDescription = `
Renames the heading of a custom section in a Wanderlog trip, or sets the own note of any list
("note"; for a day use wanderlog_rename_day). Give "heading", "note" or both.

Identify the section by its current heading. Use wanderlog_get_trip to see all sections and
their current headings if you are unsure. Pass an empty string for "heading" to clear the
section title.

Returns a confirmation showing what changed.
The current heading must identify exactly one section and the new heading must not duplicate
another undated section.
`.trim();

interface Args {
  trip_key: string;
  section: string;
  heading?: string | undefined;
  note?: string | undefined;
}

function assertUniqueHeading(trip: TripPlan, section: Section, newHeading: string): void {
  assertNotUntitled(newHeading);
  const normalized = newHeading.trim().toLowerCase();
  const duplicate =
    normalized === "places" ||
    normalized === "places to visit" ||
    trip.itinerary.sections.some(
      (candidate) =>
        candidate.id !== section.id &&
        candidate.mode !== "dayPlan" &&
        oneLine(candidate.heading).toLowerCase() === oneLine(normalized),
    );
  if (duplicate) {
    throw new WanderlogValidationError(
      `A different section named "${newHeading || "(untitled)"}" already exists. Choose a unique heading so future mutations can target it safely.`,
    );
  }
}

export async function updateSection(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const { heading: newHeading, note } = args;
    if (newHeading === undefined && note === undefined) {
      throw new WanderlogValidationError("Give 'heading', 'note' or both. Nothing was changed.");
    }
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const resolved = resolveSectionRef(trip, args.section);
      if (resolved.kind === "none") {
        throw new WanderlogValidationError(
          `Section "${args.section}" not found in trip "${titleText(trip.title)}". Use wanderlog_get_trip to see available sections.`,
        );
      }
      if (resolved.kind === "ambiguous") {
        throw new WanderlogValidationError(
          `Section reference "${args.section}" is ambiguous: ${String(resolved.candidates.length)} sections have that heading. Rename the duplicates in Wanderlog before retrying.`,
        );
      }
      const found = resolved.match;
      const { index, section } = found;
      if (section.mode === "dayPlan" && newHeading === undefined) {
        throw new WanderlogValidationError(
          "Day sections are changed with wanderlog_rename_day, which also takes 'note'. Nothing was changed.",
        );
      }
      if (newHeading !== undefined && !isCustomSection(trip, index)) {
        const reason =
          section.mode === "dayPlan"
            ? `Day sections cannot be renamed here. Use wanderlog_rename_day to change a day's heading instead.`
            : findPlacesToVisitSection(trip)?.index === index
              ? `The "${headingLabel(section)}" section cannot be renamed — it is the trip's default place list. Use wanderlog_get_trip to see your custom sections.`
              : `The "${headingLabel(section)}" section is a system section and cannot be renamed. Use wanderlog_get_trip to see your custom sections.`;
        throw new WanderlogValidationError(reason);
      }
      const oldHeading = section.heading;
      const renamed = newHeading !== undefined && oldHeading !== newHeading;
      const noteOps = note === undefined ? [] : sectionNoteOps(index, section, note);
      if (!renamed && noteOps.length === 0) {
        const already =
          newHeading === undefined
            ? `Nothing changed: the note on "${headingLabel(section)}" already reads that way.`
            : `Section heading is already "${newHeading || "(untitled)"}" — no change made.`;
        return { response: textResult(already) };
      }
      const ops: Json0Op[] = [];
      if (renamed) {
        assertUniqueHeading(trip, section, newHeading);
        ops.push({
          p: ["itinerary", "sections", index, "heading"],
          od: oldHeading,
          oi: newHeading,
        });
      }
      await submit([...ops, ...noteOps]);
      const after = entry.snapshot.itinerary.sections.find((s) => s.id === section.id);
      const parts: string[] = [];
      if (renamed) {
        parts.push(
          `Renamed section "${oneLine(oldHeading) || "(untitled)"}" → "${newHeading || "(untitled)"}" in "${titleText(trip.title)}".`,
        );
      } else {
        parts.push(`Updated section "${headingLabel(section)}" in "${titleText(trip.title)}".`);
      }
      if (noteOps.length > 0) parts.push(noteNow(after));
      return { text: parts.join(" ") };
    });
    if ("response" in result) return result.response;
    return textResult(result.text);
  });
}
