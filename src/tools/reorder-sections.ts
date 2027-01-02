import { z } from "zod";
import type { TripPlan } from "../types.js";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { validatePosition } from "./organization-shared.js";
import {
  isCustomSection,
  resolveSectionRef,
  submitOp,
  headingLabel,
  BLANK_SECTION,
} from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined, titleText } from "../guards.js";

export const reorderSectionsInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the custom list to reorder."),
  section: z.string().min(1, BLANK_SECTION).describe("Unique heading of the custom list to move."),
  position: z.number().int().positive().describe("New 1-based position among custom lists only."),
};

export const reorderSectionsDescription = `
Moves one custom section/list to a new 1-based position among the trip's custom lists.
Day sections, the default Places to visit list, and system sections are not reorder targets;
their relative order is preserved. The section is moved intact with all of its blocks and
metadata. Duplicate section headings are rejected without making changes.
`.trim();

interface Args {
  trip_key: string;
  section: string;
  position: number;
}

/** The Notes block at the top of a trip is custom to the other tools, but is no list. */
function isMovable(trip: TripPlan, index: number): boolean {
  return (
    isCustomSection(trip, index) && defined(trip.itinerary.sections[index]).type !== "textOnly"
  );
}

export async function reorderSections(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const resolved = resolveSectionRef(trip, args.section);
      if (resolved.kind === "none") {
        throw new WanderlogValidationError(
          `Section "${args.section}" not found in trip "${titleText(trip.title)}".`,
        );
      }
      if (resolved.kind === "ambiguous") {
        throw new WanderlogValidationError(
          `Section reference "${args.section}" is ambiguous: ${String(resolved.candidates.length)} sections have that heading. Rename the duplicates before reordering.`,
        );
      }
      if (!isMovable(trip, resolved.match.index)) {
        throw new WanderlogValidationError(
          `Section "${args.section}" is not a custom list and cannot be reordered with this tool.`,
        );
      }

      const customSections = trip.itinerary.sections
        .map((section, index) => ({ section, index }))
        .filter(({ index }) => isMovable(trip, index));
      validatePosition(args.position, customSections.length, "Custom-list position");
      const currentCustomPosition =
        customSections.findIndex((item) => item.section.id === resolved.match.section.id) + 1;

      const source = resolved.match;
      const remaining = trip.itinerary.sections.filter((_section, index) => index !== source.index);
      const remainingCustom = remaining
        .map((section, index) => ({ section, index }))
        .filter(({ section }) => customSections.some((item) => item.section.id === section.id));

      let destinationIndex: number;
      if (args.position <= remainingCustom.length) {
        destinationIndex = defined(remainingCustom[args.position - 1]).index;
      } else if (remainingCustom.length > 0) {
        destinationIndex = defined(remainingCustom.at(-1)).index + 1;
      } else {
        destinationIndex = Math.min(source.index, remaining.length);
      }

      if (currentCustomPosition !== args.position) {
        const ops: Json0Op[] = [
          { p: ["itinerary", "sections", source.index], lm: destinationIndex },
        ];
        await submit(ops);
      }

      // The lists counted before the move: one put before the hidden unnamed list takes its
      // place as the protected one, and would be left out if they were told apart again
      const counted = new Set(customSections.map((item) => item.section.id));
      const existed = new Set(trip.itinerary.sections.map(({ id }) => id));
      // With any list that others have added meanwhile
      const finalCustom = entry.snapshot.itinerary.sections.filter(
        ({ id }, index) =>
          counted.has(id) || (!existed.has(id) && isMovable(entry.snapshot, index)),
      );
      const position = finalCustom.findIndex(({ id }) => id === source.section.id) + 1;
      const heading = headingLabel(source.section);
      if (entry.othersChanged && position === 0) {
        throw new WanderlogError(
          `The move could not be verified: the list "${heading}" is no longer in the trip, so someone else seems to have removed it.`,
          "move_verification_failed",
          "Check the trip with wanderlog_get_trip before doing anything else.",
        );
      }
      if (!entry.othersChanged && position !== args.position) {
        throw new WanderlogError(
          "Reordered custom list is not at the requested position",
          "stale_target",
        );
      }
      return { heading, position, tripTitle: titleText(trip.title) };
    });

    return textResult(
      `Placed custom section "${result.heading}" at position ${String(result.position)} in "${result.tripTitle}".`,
    );
  });
}
