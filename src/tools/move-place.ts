import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import {
  WanderlogError,
  WanderlogNotFoundError,
  WanderlogValidationError,
  OWN_PLACES,
} from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { describeBlock } from "../resolvers/booking.js";
import { refuseUnclearPlace, resolvePlaceRef } from "../resolvers/place-ref.js";
import { countMatches, retryAdvice } from "../resolvers/retry.js";
import { isPlaceBlock, type Section } from "../types.js";
import {
  placeInsertionIndex,
  resolveOrganizationTarget,
  validatePosition,
} from "./organization-shared.js";
import { checkMayLeave, checkStandsOnce } from "./move-block.js";
import { describeSection, submitOp, BLANK_OPTIONAL_SECTION } from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText } from "../guards.js";

export const movePlaceInputSchema = z.object({
  trip_key: z.string().min(1).describe("The trip containing the place to move."),
  place_ref: z
    .string()
    .min(1)
    .describe(
      "Natural-language place reference. Use a day filter or ordinal when names repeat, e.g. '2nd Starbucks on day 3'.",
    ),
  target_section: z
    .string()
    .min(1, BLANK_OPTIONAL_SECTION)
    .optional()
    .describe(
      "Destination undated list heading, such as 'Food & Drink' or 'Places to visit'. Provide exactly one of target_section and target_day.",
    ),
  target_day: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Destination day ('day 2', 'May 4', or '2026-05-04'). Provide exactly one of target_section and target_day.",
    ),
  position: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional 1-based position among places in the destination. Omit to place it last."),
});

export const movePlaceDescription = `
Moves a place to another list or day, like wanderlog_move_block, which also moves notes,
checklists and reservations. Here position counts places only (omitted: last).
`.trim();

type Args = z.infer<typeof movePlaceInputSchema>;

export async function movePlace(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      refuseUnclearPlace(trip, args.place_ref);
      const resolved = resolvePlaceRef(trip, args.place_ref);
      if (resolved.kind === "none")
        throw new WanderlogNotFoundError("Place", args.place_ref, OWN_PLACES);
      if (resolved.kind === "ambiguous") {
        const { notes, advice } = retryAdvice(trip, resolved.candidates, args.place_ref, (ref) =>
          resolvePlaceRef(trip, ref),
        );
        const candidates = resolved.candidates
          .map((candidate, index) => {
            const name = describeBlock(candidate.block);
            return `${String(index + 1)}. ${name} in ${describeSection(candidate.section)}${String(notes[index])}`;
          })
          .join("; ");
        const shown = resolved.candidates.length;
        const count = countMatches(args.place_ref, shown, (ref) => resolvePlaceRef(trip, ref));
        const cut = count > shown ? ` (${String(shown)} of ${String(count)} shown)` : "";
        throw new WanderlogValidationError(
          `Place reference "${args.place_ref}" is ambiguous${cut}: ${candidates}. ${advice ?? "Retry with an ordinal and/or day filter."}`,
        );
      }
      const sourceBlock = resolved.match.block;
      if (!isPlaceBlock(sourceBlock)) {
        throw new WanderlogValidationError(
          `"${args.place_ref}" identifies a ${resolved.match.block.type} block, not a place.`,
        );
      }

      const target = resolveOrganizationTarget(trip, {
        section: args.target_section,
        day: args.target_day,
      });
      const source = resolved.match;
      const sameSection = source.section.id === target.section.id;
      const targetPlaceCount = target.section.blocks.filter(isPlaceBlock).length;
      const maxPosition = sameSection ? targetPlaceCount : targetPlaceCount + 1;
      const position = args.position ?? maxPosition;
      validatePosition(position, maxPosition, "Destination position");
      const currentPlacePosition = source.section.blocks
        .slice(0, source.blockIndex + 1)
        .filter(isPlaceBlock).length;

      const remainingBlocks = sameSection
        ? target.section.blocks.filter((_block, index) => index !== source.blockIndex)
        : target.section.blocks;
      const destinationBlockIndex = placeInsertionIndex(remainingBlocks, position);

      if (sameSection && currentPlacePosition === position) {
        return {
          placeName: describeBlock(sourceBlock),
          sourceLabel: describeSection(source.section),
          targetLabel: target.label,
          position,
          tripTitle: titleText(trip.title),
          unchanged: true,
        };
      }

      checkMayLeave(source.section, sourceBlock, target.section);

      const ops: Json0Op[] = sameSection
        ? [
            {
              p: ["itinerary", "sections", source.sectionIndex, "blocks", source.blockIndex],
              lm: destinationBlockIndex,
            },
          ]
        : [
            {
              p: ["itinerary", "sections", source.sectionIndex, "blocks", source.blockIndex],
              ld: sourceBlock,
            },
            {
              p: ["itinerary", "sections", target.index, "blocks", destinationBlockIndex],
              li: sourceBlock,
            },
          ];
      await submit(ops);
      // Read from the trip: others may have added or removed places around it meanwhile
      let stands: { section: Section; index: number };
      if (entry.othersChanged) {
        stands = checkStandsOnce(entry.snapshot, sourceBlock.id, describeBlock(sourceBlock));
      } else {
        const matches = entry.snapshot.itinerary.sections.flatMap((section) =>
          section.blocks.flatMap((block, index) =>
            block.id === sourceBlock.id ? [{ section, block, index }] : [],
          ),
        );
        const [only, ...copies] = matches;
        if (
          copies.length > 0 ||
          only?.section.id !== target.section.id ||
          !isDeepStrictEqual(only.block, sourceBlock)
        ) {
          throw new WanderlogError(
            "Moved place could not be verified with all metadata intact",
            "stale_target",
          );
        }
        stands = only;
      }

      return {
        placeName: describeBlock(sourceBlock),
        sourceLabel: describeSection(source.section),
        targetLabel:
          stands.section.id === target.section.id ? target.label : describeSection(stands.section),
        position: stands.section.blocks.slice(0, stands.index + 1).filter(isPlaceBlock).length,
        tripTitle: titleText(trip.title),
        unchanged: false,
      };
    });

    const action = result.unchanged ? "Already positioned" : "Moved";
    return textResult(
      `${action} ${result.placeName} from ${result.sourceLabel} to ${result.targetLabel} at place position ${String(result.position)} in "${result.tripTitle}".`,
    );
  });
}
