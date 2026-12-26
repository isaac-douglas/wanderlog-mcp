import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import {
  isCustomSection,
  resolveSectionRef,
  submitOp,
  headingLabel,
  BLANK_SECTION,
} from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText } from "../guards.js";

export const deleteSectionInputSchema = {
  trip_key: z.string().min(1).describe("The trip to delete the section from."),
  section: z
    .string()
    .min(1, BLANK_SECTION)
    .describe(
      "The section to delete, identified by its heading (e.g. 'Food & Drink'). Use wanderlog_get_trip to see available sections.",
    ),
};

export const deleteSectionDescription = `
Deletes a custom section from a Wanderlog trip itinerary. The section and all blocks inside it
are permanently removed.

Only custom sections (created via wanderlog_add_section or the Wanderlog UI) can be deleted.
Day sections, the default "Places to visit" list, and system sections (hotels, flights, transit)
are protected and cannot be removed with this tool.

Returns a confirmation with the deleted section's heading.
If the heading matches more than one section, the tool fails without deleting either one.
`.trim();

interface Args {
  trip_key: string;
  section: string;
}

export async function deleteSection(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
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
          `Section reference "${args.section}" is ambiguous: ${String(resolved.candidates.length)} sections have that heading. Rename the duplicates in Wanderlog before deleting either list.`,
        );
      }
      const found = resolved.match;
      const { index, section } = found;
      if (!isCustomSection(trip, index)) {
        const reason =
          section.mode === "dayPlan"
            ? `Day sections cannot be deleted here. Use wanderlog_update_trip_dates to change the trip's date range instead.`
            : `The "${headingLabel(section)}" section is a default or system section and cannot be deleted.`;
        throw new WanderlogValidationError(reason);
      }
      const sectionId = section.id;
      const ops: Json0Op[] = [{ p: ["itinerary", "sections", index], ld: section }];
      await submit(ops);
      if (entry.snapshot.itinerary.sections.some((candidate) => candidate.id === sectionId)) {
        throw new WanderlogError("Deleted section is still present", "stale_target");
      }
      return { label: headingLabel(section), tripTitle: titleText(trip.title) };
    });
    const text = `Deleted section "${result.label}" from "${result.tripTitle}".`;
    return textResult(text);
  });
}
