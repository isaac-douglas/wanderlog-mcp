import { z } from "zod";
import type { AppContext } from "../context.js";
import type { Json0Op } from "../ot/apply.js";
import { buildChecklistBlock, findBlockTargetSection, requireUserId, submitOp } from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText } from "../guards.js";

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
};

export const addChecklistDescription = `
Adds a checklist to a Wanderlog trip. Each item starts unchecked and can be ticked off in the
Wanderlog app.

Add at least one checklist per trip. Common patterns:
- In a custom section: a packing list or "before departure" checklist
- On day 1: an arrival-day checklist ("pick up Oyster card", "check into hotel", "buy SIM")
- On specific days: day-of tasks ("bring swimsuit", "charge camera", "carry cash for market")

Supply "day" for a dated itinerary day or "section" for an undated section such as "Notes"
or "Trip Preparations". When both are provided, "section" takes precedence. Omit both to add
to the default "Places to visit" list.

Returns a confirmation including the checklist title and item count.
`.trim();

interface Args {
  trip_key: string;
  items: string[];
  title?: string | undefined;
  day?: string | undefined;
  section?: string | undefined;
}

export async function addChecklist(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const userId = requireUserId(ctx);
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const target = findBlockTargetSection(trip, args, "checklist");
      const block = buildChecklistBlock(args.items, args.title ?? "", userId);
      const ops: Json0Op[] = [
        {
          p: ["itinerary", "sections", target.index, "blocks", target.section.blocks.length],
          li: block,
        },
      ];
      await submit(ops);
      return { targetLabel: target.label, tripTitle: titleText(trip.title) };
    });

    const titlePart = args.title ? `"${args.title}" ` : "";
    const text = `Added checklist ${titlePart}(${String(args.items.length)} items) to ${result.targetLabel} in "${result.tripTitle}".`;
    return textResult(text);
  });
}
