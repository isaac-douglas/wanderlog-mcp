import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { Block, Section, TripPlan } from "../types.js";
import { blockName, findItem, placeLabel, shortName } from "./items.js";
import { resolveOrganizationTarget } from "./organization-shared.js";
import { isSystemSection, submitOp, BLANK_OPTIONAL_SECTION } from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText } from "../guards.js";

export { shortName as blockName } from "./items.js";

const UNVERIFIED = "move_verification_failed";

export const moveBlockInputSchema = z
  .object({
    trip_key: z.string().min(1).describe("The trip containing the item."),
    block: z
      .string()
      .min(1)
      .describe(
        "The item to move: a place name or reservation (as in wanderlog_remove_place, with day filters and ordinals), or a piece of a note's text or of a checklist's title or items. Write 'note: …' or 'checklist: …' if a place has the same words.",
      ),
    position: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "1-based position among everything in the destination, notes and checklists included.",
      ),
    before: z
      .string()
      .min(1)
      .optional()
      .describe("Put it right before this item (named like 'block')."),
    after: z
      .string()
      .min(1)
      .optional()
      .describe("Put it right after this item (named like 'block')."),
    target_day: z
      .string()
      .min(1)
      .optional()
      .describe("Move to this day ('day 2', 'May 4', '2026-05-04'). Omit to stay where it is."),
    target_section: z
      .string()
      .min(1, BLANK_OPTIONAL_SECTION)
      .optional()
      .describe("Move to this undated list, by heading. Omit to stay where it is."),
  })
  .refine(
    (args) => {
      const places = [args.position, args.before, args.after].filter((v) => v !== undefined).length;
      const moves = args.target_day !== undefined || args.target_section !== undefined;
      return places === 1 || (places === 0 && moves);
    },
    { error: "Provide exactly one of position, before, or after." },
  )
  .refine((args) => args.target_day === undefined || args.target_section === undefined, {
    error: "Provide at most one of target_day and target_section.",
  });

export const moveBlockDescription = `
Moves one item (place, note, checklist or reservation) within its day or list, or to another one,
without recreating it: notes, times, attachments and booking details stay. To move to another day or
list, give target_day or target_section; position, before and after are then optional (default:
last). Within one day or list give exactly one of them. Reservations in the Flights, Transit, Rental
cars and Hotels lists can be reordered there but not moved out. If a reference matches several
items, they are listed and nothing is changed.
`.trim();

type Args = z.infer<typeof moveBlockInputSchema>;

interface MoveOutcome {
  moved: boolean;
  blockName: string;
  sourceLabel: string;
  sectionLabel: string;
  tripTitle: string;
  /** Left out where others have edited too, as it no longer says where the item was. */
  fromPosition: number | undefined;
  toPosition: number;
  across: boolean;
  /** ", before <neighbour>", when the call named one. */
  beside: string;
}

export async function moveBlock(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    // The MCP SDK unwraps refined Zod objects before protocol validation.
    const parsed = moveBlockInputSchema.safeParse(args);
    if (!parsed.success) {
      throw new WanderlogValidationError(parsed.error.issues.map((i) => i.message).join(" "));
    }

    const outcome = await submitOp(ctx, parsed.data.trip_key, async (entry, submit) => {
      const prepared = buildMove(entry.snapshot, parsed.data);
      if (prepared.ops.length === 0) {
        return prepared.afterApply(entry.snapshot);
      }

      await submit(prepared.ops);
      if (!entry.othersChanged) return prepared.afterApply(entry.snapshot);
      return prepared.amongOthers(entry.snapshot);
    });

    const done = outcome.across
      ? `Moved ${outcome.blockName} from ${outcome.sourceLabel} to ${outcome.sectionLabel} of "${outcome.tripTitle}", at position ${String(outcome.toPosition)}${outcome.beside}.`
      : `Moved ${outcome.blockName}${outcome.fromPosition === undefined ? "" : ` from position ${String(outcome.fromPosition)}`} to position ${String(outcome.toPosition)} in ${outcome.sectionLabel} of "${outcome.tripTitle}"${outcome.beside}.`;
    const text = outcome.moved
      ? done
      : `${outcome.blockName} is already at position ${String(outcome.toPosition)} in ${outcome.sectionLabel} of "${outcome.tripTitle}"${outcome.beside}. No changes made.`;
    return textResult(text);
  });
}

function buildMove(
  trip: TripPlan,
  args: Args,
): {
  ops: Json0Op[];
  /** The outcome as read from a trip that others have changed too. */
  amongOthers: (snapshot: TripPlan) => MoveOutcome;
  afterApply: (snapshot: TripPlan) => MoveOutcome;
} {
  const source = findItem(trip, args.block, "block");
  const sourceIndex = source.blockIndex;
  const named =
    args.target_day === undefined && args.target_section === undefined
      ? undefined
      : resolveOrganizationTarget(trip, { day: args.target_day, section: args.target_section });
  const targetRef = args.before ?? args.after;
  const relation = args.before !== undefined ? "before" : "after";
  const target =
    targetRef === undefined
      ? undefined
      : findItem(trip, targetRef, `${relation} target`, named?.section.id);

  if (!named && target && target.section.id !== source.section.id) {
    throw new WanderlogValidationError(
      `Cannot move ${shortName(source.block)} ${relation} ${shortName(target.block)} because they are in different sections.`,
      "To move it there, also give target_day or target_section.",
    );
  }
  const destination = named ?? { section: source.section, index: source.sectionIndex };
  const same = destination.section.id === source.section.id;
  if (!same) checkMayLeave(source.section, source.block, destination.section);

  if (target?.block.id === source.block.id) {
    throw new WanderlogValidationError(
      `Cannot move ${shortName(source.block)} ${relation} itself.`,
    );
  }
  const remaining = destination.section.blocks.filter((block) => block.id !== source.block.id);
  let destinationIndex = remaining.length;
  if (args.position !== undefined) {
    if (args.position > remaining.length + 1) {
      throw new WanderlogValidationError(
        `Position ${String(args.position)} is outside ${placeLabel(destination.section)}, which has ${String(destination.section.blocks.length)} blocks.`,
        `Use a position from 1 to ${String(remaining.length + 1)}, or use before/after with another block in the section.`,
      );
    }
    destinationIndex = args.position - 1;
  } else if (target) {
    const at = remaining.findIndex((block) => block.id === target.block.id);
    destinationIndex = relation === "before" ? at : at + 1;
  }

  const originalBlock = structuredClone(source.block);
  const order = source.section.blocks.map((block) => block.id);
  const moved = !same || destinationIndex !== sourceIndex;
  // Where it ended up is read from the trip, below
  const outcome: Omit<MoveOutcome, "toPosition"> = {
    moved,
    blockName: blockName(source.block),
    sourceLabel: placeLabel(source.section),
    sectionLabel: placeLabel(destination.section),
    tripTitle: titleText(trip.title),
    fromPosition: sourceIndex + 1,
    across: !same,
    beside: target ? `, ${relation} ${blockName(target.block)}` : "",
  };
  const from = ["itinerary", "sections", source.sectionIndex, "blocks", sourceIndex];
  let ops: Json0Op[] = [];
  if (!same) {
    const to = ["itinerary", "sections", destination.index, "blocks", destinationIndex];
    ops = [
      { p: from, ld: source.block },
      { p: to, li: originalBlock },
    ];
  } else if (moved) {
    ops = [{ p: from, lm: destinationIndex }];
  }

  return {
    ops,
    amongOthers: (snapshot) => {
      const { section, index } = checkStandsOnce(snapshot, originalBlock.id, outcome.blockName);
      const neighbour = section.blocks[index + (relation === "before" ? 1 : -1)];
      return {
        ...outcome,
        fromPosition: undefined,
        sectionLabel: placeLabel(section),
        across: section.id !== source.section.id,
        toPosition: index + 1,
        // Others may have put something between the two
        beside: neighbour?.id === target?.block.id ? outcome.beside : "",
      };
    },
    // Found by id: others may have added or removed blocks around it meanwhile
    afterApply: (snapshot) => {
      const found = snapshot.itinerary.sections.flatMap((section) =>
        section.blocks.flatMap((block, index) =>
          block.id === originalBlock.id ? [{ section, block, index }] : [],
        ),
      );
      const [only, ...copies] = found;
      if (
        copies.length > 0 ||
        only?.section.id !== destination.section.id ||
        !isDeepStrictEqual(only.block, originalBlock) ||
        // Still in the old order: the move within the list is not there
        (same &&
          moved &&
          isDeepStrictEqual(
            only.section.blocks.map((block) => block.id),
            order,
          ))
      ) {
        throw new WanderlogError(
          `The move was accepted but could not be verified. It may have been applied; refresh "${titleText(trip.title)}" before retrying.`,
          UNVERIFIED,
          "Use wanderlog_get_trip to inspect the current itinerary order before making another move.",
        );
      }
      return { ...outcome, toPosition: only.index + 1 };
    },
  };
}

/**
 * For a move made while others edited, which is too much for an exact check. A move across
 * lists is a removal and an insert, so two at once leave two copies: an item standing
 * twice, or not at all, was not simply moved.
 */
export function checkStandsOnce(
  trip: TripPlan,
  id: number,
  name: string,
): { section: Section; index: number } {
  // The website moves across lists by inserting a copy with a new id, listing the old ones
  const isIt = (block: Block) =>
    block.id === id || (block as { previousIds?: number[] }).previousIds?.includes(id) === true;
  const places = trip.itinerary.sections.flatMap((section) =>
    section.blocks.flatMap((block, index) => (isIt(block) ? [{ section, index }] : [])),
  );
  const [only] = places;
  if (only && places.length === 1) return only;
  if (places.length === 0) {
    throw new WanderlogError(
      `The move could not be verified: ${name} is no longer in the trip, so someone else seems to have removed it.`,
      UNVERIFIED,
      "Check the trip with wanderlog_get_trip before doing anything else.",
    );
  }
  throw new WanderlogError(
    `The move was saved, but ${name} now stands ${String(places.length)} times (${places.map(({ section }) => placeLabel(section)).join(" and ")}), as happens when someone else moves it at the same moment.`,
    UNVERIFIED,
    "Check the trip with wanderlog_get_trip and remove the extra copy.",
  );
}

/** Bookings stay in the lists made for them; notes and checklists among them may leave. */
export function checkMayLeave(from: Section, block: Block, to: Section): void {
  const written = block.type === "note" || block.type === "checklist";
  if (isSystemSection(from) && !written) {
    const stay =
      block.type === "place"
        ? " To have it on a day too, call wanderlog_add_place for that day; the booking stays."
        : "";
    throw new WanderlogValidationError(
      `${shortName(block)} is a booking kept in ${placeLabel(from)}: it can be reordered there but not moved out. Nothing was changed.${stay}`,
    );
  }
  if (to.type === "textOnly" && !written) {
    throw new WanderlogValidationError(
      `${placeLabel(to)} holds only notes and checklists. Nothing was changed.`,
    );
  }
}
