import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogNotFoundError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import type { ChecklistBlock, TripPlan } from "../types.js";
import { isChecklistBlock } from "../types.js";
import {
  describeSection,
  findBlockById,
  findDaySectionByDate,
  resolveSectionRef,
  sectionsNamed,
  submitOp,
  BLANK_OPTIONAL_SECTION,
} from "./shared.js";
import { checklistText, SINCE_REMOVED } from "./items.js";
import { extractDeltaText } from "./remove-note.js";
import { errorResult, quoted, runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined, titleText, holding, cannotPick, oneLine } from "../guards.js";

export const setChecklistItemInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the checklist."),
  item: z
    .string()
    .min(1)
    .describe("Substring of the checklist item's text to tick or untick (case-insensitive)."),
  checked: z
    .boolean()
    .default(true)
    .describe("true to tick the item (default), false to untick it."),
  remove: z.boolean().optional().describe("true to delete the item; 'checked' is then ignored."),
  checklist: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional substring of the checklist's title (e.g. 'Packing') to narrow the search when several checklists contain similar items.",
    ),
  day: z
    .string()
    .optional()
    .describe(
      "Optional day to search. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. If 'section' is also provided, the section takes precedence.",
    ),
  section: z
    .string()
    .min(1, BLANK_OPTIONAL_SECTION)
    .optional()
    .describe(
      "Optional undated section heading to search (e.g. 'Trip Preparations'). Matching is case-insensitive and takes precedence over 'day'.",
    ),
};

export const setChecklistItemDescription = `
Ticks, unticks or removes a checklist item in a Wanderlog trip, identified by a substring of its
text.

Only that checkbox changes, or with "remove" only that item goes; the rest of the checklist is
untouched. If the item
is already in the requested state nothing is changed. If no item matches, an error is returned. If
several items match, a numbered list of previews (with each item's list/day, checklist title and
current state) is returned and nothing is changed — call again with a longer substring or add the
'checklist', 'day' or 'section' filter.

Use wanderlog_add_checklist to create checklists or add items, and wanderlog_edit_note to change
item text.
`.trim();

interface Args {
  trip_key: string;
  item: string;
  checked?: boolean | undefined;
  remove?: boolean | undefined;
  checklist?: string | undefined;
  day?: string | undefined;
  section?: string | undefined;
}

export interface ChecklistItemTarget {
  sectionIndex: number;
  blockIndex: number;
  itemIndex: number;
  location: string;
  checklistTitle: string;
  itemText: string;
  checked: boolean;
  /** The stored value as it is, for `od`: real items may hold null or nothing. */
  storedChecked: boolean | null | undefined;
  hasCheckedField: boolean;
}

function flat(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}…` : oneLine;
}

export function resolveSectionIndices(
  trip: TripPlan,
  args: Pick<Args, "day" | "section">,
): number[] {
  const sections = trip.itinerary.sections;
  if (args.section !== undefined) {
    const resolved = resolveSectionRef(trip, args.section, true);
    if (resolved.kind === "none") throw new WanderlogNotFoundError("Section", args.section);
    if (resolved.kind === "ambiguous") {
      throw new WanderlogValidationError(
        `Section "${args.section}" matches ${String(resolved.candidates.length)} sections. Rename one of them or filter by 'day' or 'checklist' instead.`,
      );
    }
    return [resolved.match.index];
  }
  if (args.day) {
    const resolved = resolveDay(trip, args.day);
    const found = findDaySectionByDate(trip, resolved.date);
    return found ? [found.index] : [];
  }
  return sections.map((_section, index) => index);
}

export function findChecklistItemTargets(
  trip: TripPlan,
  args: Pick<Args, "item" | "checklist" | "day" | "section">,
): ChecklistItemTarget[] {
  const itemQuery = args.item.toLowerCase();
  const titleQuery = args.checklist?.toLowerCase();
  const targets: ChecklistItemTarget[] = [];

  for (const sectionIndex of resolveSectionIndices(trip, args)) {
    const section = defined(trip.itinerary.sections[sectionIndex]);
    section.blocks.forEach((block, blockIndex) => {
      if (!isChecklistBlock(block)) return;
      const title = block.title ?? "";
      block.items.forEach((item, itemIndex) => {
        const itemText = extractDeltaText(item.text).trim();
        targets.push({
          sectionIndex,
          blockIndex,
          itemIndex,
          location: describeSection(section),
          checklistTitle: title,
          itemText,
          checked: item.checked === true,
          storedChecked: item.checked,
          hasCheckedField: "checked" in item,
        });
      });
    });
  }
  const listed = titleQuery
    ? holding(targets, titleQuery, (t) => t.checklistTitle.toLowerCase())
    : targets;
  return holding(listed, itemQuery, (t) => t.itemText.toLowerCase());
}

/** Whether 'section' can name the list a target is in. A day is narrowed to with 'day'. */
function listNameable(trip: TripPlan, { sectionIndex }: ChecklistItemTarget): boolean {
  const section = defined(trip.itinerary.sections[sectionIndex]);
  if (section.mode === "dayPlan") return false;
  const [only, ...others] = sectionsNamed(trip, oneLine(section.heading) || "(untitled)");
  return only?.index === sectionIndex && others.length === 0;
}

function describeTarget(target: ChecklistItemTarget): string {
  const box = target.checked ? "[x]" : "[ ]";
  const list = target.checklistTitle ? `"${flat(target.checklistTitle)}" checklist` : "checklist";
  return `${box} "${flat(target.itemText)}" — ${list} in ${target.location}`;
}

export async function setChecklistItem(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const checked = args.checked ?? true;
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const targets = findChecklistItemTargets(trip, args);
      if (targets.length === 0) throw new WanderlogNotFoundError("Checklist item", args.item);
      if (targets.length > 1) {
        const lines = targets
          .slice(0, 5)
          .map((target, index) => `  ${String(index + 1)}. ${describeTarget(target)}`)
          .join("\n");
        const suffix = targets.length > 5 ? `\n  (${String(targets.length - 5)} more…)` : "";
        // A title narrows by being held, and a day or a list's heading by naming its place
        const stuck = cannotPick(
          targets,
          (t) => t.itemText.toLowerCase(),
          (wanted, other) =>
            (wanted.checklistTitle !== "" &&
              holding([other], wanted.checklistTitle.toLowerCase(), (t) =>
                t.checklistTitle.toLowerCase(),
              ).length === 0) ||
            (wanted.location !== other.location && !wanted.location.includes("(untitled)")),
        );
        const narrowers = targets.some((target) => listNameable(trip, target))
          ? "'checklist', 'day' or 'section'"
          : "'checklist' or 'day'";
        return {
          response: errorResult(
            `"${args.item}" matches ${String(targets.length)} checklist items:\n${lines}${suffix}\n\nCall again with a more specific substring, or narrow with ${narrowers}.${stuck}`,
          ),
        };
      }

      const target = defined(targets[0]);
      if (args.remove) {
        const path = [
          "itinerary",
          "sections",
          target.sectionIndex,
          "blocks",
          target.blockIndex,
          "items",
        ];
        const block = defined(
          trip.itinerary.sections[target.sectionIndex]?.blocks[target.blockIndex],
        ) as ChecklistBlock;
        const blockId = block.id;
        await submit([{ p: [...path, target.itemIndex], ld: block.items[target.itemIndex] }]);
        // Someone else may have removed the checklist since
        const after = findBlockById(entry.snapshot, blockId)?.block as ChecklistBlock | undefined;
        let left = ` ${SINCE_REMOVED}`;
        if (after?.items.length === 0 && !after.title) {
          left =
            " It now reads: (no items). The checklist has no items or title left, so wanderlog_get_trip shows nothing for it and no tool can name it; it can be deleted on wanderlog.com.";
        } else if (after) {
          left = ` It now reads: ${checklistText(after)}`;
        }
        return {
          response: textResult(
            `Removed "${flat(target.itemText)}" from the checklist in ${target.location} of "${titleText(trip.title)}".${left}`,
          ),
        };
      }
      if (target.checked === checked && target.hasCheckedField) {
        return { target, tripTitle: titleText(trip.title), changed: false };
      }
      const op: Json0Op = {
        p: [
          "itinerary",
          "sections",
          target.sectionIndex,
          "blocks",
          target.blockIndex,
          "items",
          target.itemIndex,
          "checked",
        ],
        oi: checked,
      };
      if (target.hasCheckedField) op.od = target.storedChecked;
      await submit([op]);
      return { target, tripTitle: titleText(trip.title), changed: true };
    });
    if ("response" in result) return result.response;

    const { target, tripTitle, changed } = result as {
      target: ChecklistItemTarget;
      tripTitle: string;
      changed: boolean;
    };
    const state = checked ? "ticked" : "unticked";
    const shown = quoted(target.itemText.replace(/\s+/g, " "));
    const text = changed
      ? `Marked "${shown}" as ${state} in ${target.location} of "${tripTitle}".`
      : `"${shown}" is already ${state} in ${target.location} of "${tripTitle}". No change made.`;
    return textResult(text);
  });
}
