import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogNotFoundError, WanderlogValidationError } from "../errors.js";
import { defined } from "../guards.js";
import type { Json0Op } from "../ot/apply.js";
import { deltaPlainText } from "../rich-text.js";
import { type Block, type ChecklistItem, isChecklistBlock, type TripPlan } from "../types.js";
import {
  beside,
  blockInsertion,
  SINCE_REMOVED,
  blockName,
  checklistText,
  insertionIndex,
  POSITION_HELP,
} from "./items.js";
import { resolveSectionIndices } from "./set-checklist-item.js";
import {
  buildChecklistBlock,
  describeSection,
  findBlockById,
  findBlockTargetSection,
  requireUserId,
  submitOp,
} from "./shared.js";
import { runTool, textResult, type ToolResult, quoted } from "./tool-result.js";

export const addChecklistInputSchema = {
  trip_key: z
    .string()
    .min(1)
    .describe(
      "The trip to add the checklist to. Use wanderlog_list_trips if you don't know the key.",
    ),
  items: z
    .array(z.string().min(1))
    .min(1)
    .describe("Checklist items. Each string becomes one checkbox item, initially unchecked."),
  title: z
    .string()
    .optional()
    .describe(
      "Optional title for the checklist (e.g. 'Packing list'). Omit for an untitled checklist.",
    ),
  day: z
    .string()
    .optional()
    .describe(
      "Optional day to add the checklist to. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. If 'section' is also provided, the section takes precedence. Omit both to add to the 'Places to visit' list.",
    ),
  section: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional undated section to add the checklist to, identified by its heading (e.g. 'Notes', 'Trip Preparations', or 'Places to visit'). Matching is case-insensitive and takes precedence over 'day'. Omit both to add to the 'Places to visit' list.",
    ),
  existing: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Add the items to a checklist already there, named by its title or a piece of one of its items, instead of creating one. Omit 'title'.",
    ),
  position: z
    .string()
    .min(1)
    .optional()
    .describe(`Where in the day or list, or with 'existing' among its items: ${POSITION_HELP}.`),
};

export const addChecklistDescription = `
Adds a checklist to a Wanderlog trip, or with "existing" adds items to one. Each item starts
unchecked and can be ticked off in the Wanderlog app.

Add at least one checklist per trip. Common patterns:
- In a custom section: a packing list or "before departure" checklist
- On day 1: an arrival-day checklist ("pick up Oyster card", "check into hotel", "buy SIM")
- On specific days: day-of tasks ("bring swimsuit", "charge camera", "carry cash for market")

Supply "day" for a dated itinerary day or "section" for an undated section such as "Notes"
or "Trip Preparations". When both are provided, "section" takes precedence. Omit both to add
to the default "Places to visit" list.

Returns a confirmation with the checklist as it now reads.
`.trim();

interface Args {
  trip_key: string;
  items: string[];
  title?: string | undefined;
  day?: string | undefined;
  section?: string | undefined;
  existing?: string | undefined;
  position?: string | undefined;
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The one checklist `existing` names: by its whole title, else by a piece of it or of an item. */
function findChecklist(trip: TripPlan, args: Args, existing: string) {
  const wanted = flat(existing);
  const all = resolveSectionIndices(trip, args).flatMap((sectionIndex) => {
    const section = defined(trip.itinerary.sections[sectionIndex]);
    return section.blocks.flatMap((block, blockIndex) =>
      isChecklistBlock(block) ? [{ section, sectionIndex, block, blockIndex }] : [],
    );
  });
  const titled = all.filter(({ block }) => block.title && flat(block.title) === wanted);
  const found = titled.length
    ? titled
    : all.filter(({ block }) =>
        [block.title, ...block.items.map((item) => deltaPlainText(item.text))].some(
          (text) => text && flat(text).includes(wanted),
        ),
      );
  const [first] = found;
  if (!first) throw new WanderlogNotFoundError("Checklist", existing);
  if (found.length > 1) {
    const lines = found
      .slice(0, 5)
      .map(
        ({ section, block }, i) =>
          `  ${String(i + 1)}. ${blockName(block)} in ${describeSection(section)}`,
      );
    throw new WanderlogValidationError(
      `"${existing}" matches ${String(found.length)} checklists, and nothing was changed:\n${lines.join("\n")}`,
      "Call again with its whole title or a piece of an item only it has, or add 'day' or 'section'.",
    );
  }
  return first;
}

/** The index of the item `ref` names: its whole text, else a piece of it. */
function itemIndex(items: ChecklistItem[], ref: string): number {
  const wanted = flat(ref);
  const texts = items.map((item) => flat(deltaPlainText(item.text)));
  const whole = texts.flatMap((text, i) => (text === wanted ? [i] : []));
  const found = whole.length
    ? whole
    : texts.flatMap((text, i) => (text.includes(wanted) ? [i] : []));
  const [first] = found;
  if (first === undefined || found.length > 1) {
    throw new WanderlogValidationError(
      `"${ref}" matches ${String(found.length)} items of that checklist. Nothing was changed.`,
      "Name one of its items by a piece of its text.",
    );
  }
  return first;
}

async function addItems(
  ctx: AppContext,
  args: Args,
  existing: string,
  userId: number,
): Promise<ToolResult> {
  const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
    const trip = entry.snapshot;
    const found = findChecklist(trip, args, existing);
    const { block, section } = found;
    const at = insertionIndex(args.position, block.items.length, (ref) =>
      itemIndex(block.items, ref),
    );
    const added = buildChecklistBlock(args.items, "", userId)["items"] as ChecklistItem[];
    const path = ["itinerary", "sections", found.sectionIndex, "blocks", found.blockIndex, "items"];
    const name = blockName(block);
    const next = beside(
      args.position,
      block.items,
      at,
      (item) => `"${quoted(deltaPlainText(item.text))}"`,
    );
    await submit(added.map((item, i) => ({ p: [...path, at + i], li: item })));
    // Someone else may have removed it since
    const after = findBlockById(entry.snapshot, block.id);
    const now = after ? ` It now reads: ${checklistText(after.block)}` : ` ${SINCE_REMOVED}`;
    return `Added ${String(added.length)} items to ${name} in ${describeSection(section)} of "${trip.title}"${next}.${now}`;
  });
  return textResult(text);
}

export async function addChecklist(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const userId = requireUserId(ctx);
    if (args.existing) {
      if (args.title) {
        throw new WanderlogValidationError(
          "'title' names a new checklist: omit it with 'existing'. Nothing was changed.",
        );
      }
      return addItems(ctx, args, args.existing, userId);
    }
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const target = findBlockTargetSection(trip, args, "checklist");
      const block = buildChecklistBlock(args.items, args.title ?? "", userId);
      const { at, beside: next } = blockInsertion(trip, target.section.id, args.position);
      const ops: Json0Op[] = [
        {
          p: ["itinerary", "sections", target.index, "blocks", at],
          li: block,
        },
      ];
      await submit(ops);
      return {
        targetLabel: `${target.label}${next}`,
        tripTitle: trip.title,
        reads: checklistText(block as unknown as Block),
      };
    });

    const titlePart = args.title ? `"${args.title}" ` : "";
    const text = `Added checklist ${titlePart}(${String(args.items.length)} items) to ${result.targetLabel} in "${result.tripTitle}": ${result.reads}`;
    return textResult(text);
  });
}
