import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import {
  buildSectionObject,
  resolveSectionRef,
  requireUserId,
  submitOp,
  BLANK_OPTIONAL_SECTION,
  headingLabel,
  assertNotUntitled,
} from "./shared.js";
import { runTool, type ToolResult } from "./tool-result.js";
import { Added } from "./added.js";
import { titleText, oneLine } from "../guards.js";

export const addSectionInputSchema = {
  trip_key: z.string().min(1).describe("The trip to add the section to."),
  heading: z
    .string()
    .optional()
    .describe(
      "Heading for the new section (e.g. 'Food & Drink', 'Must-See Spots'). Omit for an untitled section.",
    ),
  after_section: z
    .string()
    .min(1, BLANK_OPTIONAL_SECTION)
    .optional()
    .describe(
      "Insert the new section immediately after an existing section identified by its heading (e.g. 'Places to visit', 'Food & Drink'). Omit to append at the end of the trip.",
    ),
};

export const addSectionDescription = `
Adds a new custom section to a Wanderlog trip itinerary. Sections are containers for places,
notes, and other blocks — use them to group content thematically (e.g. "Food & Drink",
"Day Trips", "Must-See Spots") or to create additional place lists beyond the default
"Places to visit".

The new section is empty; add places to it with wanderlog_add_place by passing the section
heading as the "section" parameter, or use wanderlog_add_note / wanderlog_add_checklist.

Returns the heading and position of the inserted section.
The heading must be unique among undated sections; duplicate or ambiguous insertion targets
are rejected without making a change.
`.trim();

interface Args {
  trip_key: string;
  heading?: string | undefined;
  after_section?: string | undefined;
}

export async function addSection(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireUserId(ctx);
    const heading = args.heading ?? "";
    const additions = new Added();
    const { tripTitle, after } = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      assertNotUntitled(heading);
      const normalizedHeading = heading.trim().toLowerCase();
      const duplicate =
        normalizedHeading === "places" ||
        normalizedHeading === "places to visit" ||
        trip.itinerary.sections.some(
          (section) =>
            section.mode !== "dayPlan" &&
            oneLine(section.heading).toLowerCase() === oneLine(normalizedHeading),
        );
      if (duplicate) {
        throw new WanderlogValidationError(
          `A section named "${heading || "(untitled)"}" already exists in trip "${titleText(trip.title)}". Choose a unique heading so future mutations can target it safely.`,
        );
      }
      let insertIndex: number;
      // The list as it is headed, which may not be how it was asked for
      let after: string | undefined;
      if (args.after_section !== undefined) {
        const resolved = resolveSectionRef(trip, args.after_section, true);
        if (resolved.kind === "none") {
          throw new WanderlogValidationError(
            `Section "${args.after_section}" not found in trip "${titleText(trip.title)}". Use wanderlog_get_trip to see available sections.`,
          );
        }
        if (resolved.kind === "ambiguous") {
          throw new WanderlogValidationError(
            `Section reference "${args.after_section}" is ambiguous: ${String(resolved.candidates.length)} sections have that heading. Rename the duplicates in Wanderlog before choosing an insertion point.`,
          );
        }
        const found = resolved.match;
        insertIndex = found.index + 1;
        after = headingLabel(found.section);
      } else {
        insertIndex = trip.itinerary.sections.length;
      }
      const ops: Json0Op[] = [
        { p: ["itinerary", "sections", insertIndex], li: buildSectionObject(heading) },
      ];
      await additions.submit(entry, submit, ops);
      return { tripTitle: titleText(trip.title), after };
    });

    const label = heading || "(untitled)";
    const positionLabel = after === undefined ? "at the end" : `after "${after}"`;
    const text = `Added section "${label}" ${positionLabel} in "${tripTitle}".`;
    return additions.reply("the section", text);
  });
}
