import { z } from "zod";
import type { AppContext } from "../context.js";
import type { Json0Op } from "../ot/apply.js";
import { NOTE_MARKDOWN_HINT } from "../rich-text.js";
import { blockInsertion, POSITION_HELP } from "./items.js";
import {
  buildNoteBlock,
  findBlockTargetSection,
  requireUserId,
  submitOp,
  BLANK_OPTIONAL_SECTION,
} from "./shared.js";
import { quoted, runTool, type ToolResult } from "./tool-result.js";
import { Added } from "./added.js";
import { titleText } from "../guards.js";

export const addNoteInputSchema = z.object({
  trip_key: z.string().min(1).describe("The trip to add the note to."),
  text: z.string().min(1).describe(`The note text, can be multi-line. ${NOTE_MARKDOWN_HINT}`),
  day: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional day to add the note to. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. If 'section' is also provided, the section takes precedence. Omit both to add to the 'Places to visit' list.",
    ),
  section: z
    .string()
    .min(1, BLANK_OPTIONAL_SECTION)
    .optional()
    .describe(
      "Optional undated section to add the note to, identified by its heading (e.g. 'Notes', 'Food & Drink', or 'Places to visit'). Matching is case-insensitive and takes precedence over 'day'. Omit both to add to the 'Places to visit' list.",
    ),
  position: z.string().min(1).optional().describe(`Where in that day or list: ${POSITION_HELP}.`),
});

export const addNoteDescription = `
Adds a text note to a Wanderlog trip. Notes appear inline between places in a day or list.
Supply "day" for a dated itinerary day or "section" for an undated section such as "Notes"
or "Food & Drink". When both are provided, "section" takes precedence. Omit both to add to
the default "Places to visit" list. Text about one place can sit on the place itself instead,
with wanderlog_annotate_place.

Returns a confirmation of where the note was added.
`.trim();

type Args = z.infer<typeof addNoteInputSchema>;

export async function addNote(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const userId = requireUserId(ctx);
    const additions = new Added();
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const target = findBlockTargetSection(trip, args, "note");
      // One insert with the text inline: an insert-then-edit pair leaves a
      // blank note behind whenever the second submit fails.
      const block = buildNoteBlock(userId, args.text);
      const { at, beside } = blockInsertion(trip, target.section.id, args.position);
      const insertOps: Json0Op[] = [
        {
          p: ["itinerary", "sections", target.index, "blocks", at],
          li: block,
        },
      ];
      await additions.submit(entry, submit, insertOps);
      return {
        targetLabel: `${target.label}${beside}`,
        tripTitle: titleText(entry.snapshot.title),
      };
    });

    const text = `Added note "${quoted(args.text)}" to ${result.targetLabel} in "${result.tripTitle}".`;
    return additions.reply("the note", text);
  });
}
