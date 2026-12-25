import { inShapeOf } from "../rich-text.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogNotFoundError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { JournalStop } from "../types.js";
import {
  findStopMatches,
  formatStop,
  formatStopCandidateList,
  cannotPickStop,
} from "./journal-shared.js";
import { missingContainer, submitOp, requireDate, requireTime } from "./shared.js";
import { errorResult, runTool, quoted, textResult, type ToolResult } from "./tool-result.js";
import { defined, titleText } from "../guards.js";

export const editJournalInputSchema = {
  trip_key: z.string().min(1).describe("The trip whose journal to edit."),
  title: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Case-insensitive substring matching the title of the stop to edit. Required unless you are only setting new_summary.",
    ),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("Optional exact date filter to disambiguate which stop to edit."),
  new_title: z.string().min(1).optional().describe("New stop title. Omit to leave unchanged."),
  new_text: z
    .string()
    .optional()
    .describe(
      "New journal entry text for the stop (replaces the existing text). Omit to leave unchanged.",
    ),
  new_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("New date for the stop, YYYY-MM-DD. Omit to leave unchanged."),
  new_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe("New time for the stop, HH:mm. Omit to leave unchanged."),
  new_summary: z
    .string()
    .optional()
    .describe(
      "New trip-level journal summary text (the overview shown above the stops). Edits the journal as a whole, not a stop — does not require a title.",
    ),
};

export const editJournalDescription = `
Edits a Wanderlog trip's journal. Usually you edit a single stop: find it by a case-insensitive
substring of its title, then change its title, text, date, and/or time. You can also set the
trip-level journal summary via new_summary (which doesn't require a stop title).

If none match, an error is returned. If several stops match, a numbered list is returned and
nothing is changed. Only the fields you supply are modified; the stop's place, media, and unknown
fields are preserved.
`.trim();

interface Args {
  trip_key: string;
  title?: string | undefined;
  date?: string | undefined;
  new_title?: string | undefined;
  new_text?: string | undefined;
  new_date?: string | undefined;
  new_time?: string | undefined;
  new_summary?: string | undefined;
}

/** od+oi replacement for an existing key; oi-only insert when the key is absent. */
function replaceField(path: (string | number)[], oldValue: unknown, newValue: unknown): Json0Op {
  return oldValue === undefined
    ? { p: path, oi: newValue }
    : { p: path, od: oldValue, oi: newValue };
}

/** Rebuilds a stop's dateTime from new date/time parts, preserving the timezone offset. */
function rebuildDateTime(current: string | undefined, newDate?: string, newTime?: string): string {
  const cur = current ?? "";
  const offset = /([+-]\d{2}:\d{2})$/.exec(cur)?.[1] ?? "";
  const date = newDate ?? (cur.slice(0, 10) || new Date().toISOString().slice(0, 10));
  const time = newTime ?? (cur.slice(11, 16) || "09:00");
  return `${date}T${time}${offset}`;
}

function buildStopOps(
  stop: JournalStop,
  index: number,
  args: Args,
): { ops: Json0Op[]; changes: string[] } {
  const base = ["itinerary", "journal", "stops", index];
  const ops: Json0Op[] = [];
  const changes: string[] = [];

  if (args.new_title !== undefined && args.new_title !== stop.title) {
    ops.push(replaceField([...base, "title"], stop.title, args.new_title));
    changes.push(`title → "${args.new_title}"`);
  }

  if (args.new_text !== undefined) {
    const newDelta = inShapeOf(stop.text, [{ insert: args.new_text }]);
    if (JSON.stringify(newDelta) !== JSON.stringify(stop.text)) {
      ops.push(replaceField([...base, "text"], stop.text, newDelta));
      changes.push(`text → "${quoted(args.new_text)}"`);
    }
  }

  if (args.new_date !== undefined || args.new_time !== undefined) {
    const next = rebuildDateTime(stop.dateTime, args.new_date, args.new_time);
    if (next !== stop.dateTime) {
      ops.push(replaceField([...base, "dateTime"], stop.dateTime, next));
      changes.push(`when → ${next.replace("T", " ").slice(0, 16)}`);
    }
  }

  return { ops, changes };
}

export async function editJournal(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("date", args.date);
    requireDate("new_date", args.new_date);
    requireTime("new_time", args.new_time);
    const hasStopEdit =
      args.new_title !== undefined ||
      args.new_text !== undefined ||
      args.new_date !== undefined ||
      args.new_time !== undefined;
    const hasSummaryEdit = args.new_summary !== undefined;

    if (!hasStopEdit && !hasSummaryEdit) {
      throw new WanderlogValidationError(
        "Nothing to edit — supply at least one of new_title, new_text, new_date, new_time, or new_summary.",
      );
    }

    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const ops: Json0Op[] = [];
      const changes: string[] = [];
      let stopLabel = "";

      if (hasStopEdit) {
        if (!args.title) {
          throw new WanderlogValidationError(
            "Provide 'title' to identify which journal stop to edit.",
          );
        }
        const matches = findStopMatches(trip, { title: args.title, date: args.date });
        if (matches.length === 0) {
          throw new WanderlogNotFoundError("Journal stop", args.title);
        }
        if (matches.length > 1) {
          return {
            response: errorResult(
              `"${args.title}" matches ${String(matches.length)} journal stops:\n${formatStopCandidateList(matches)}\n\nRe-call with a more specific title, or add a date filter to pick one.${cannotPickStop(matches)}`,
            ),
          };
        }
        const { index, stop } = defined(matches[0]);
        stopLabel = formatStop(stop);
        const built = buildStopOps(stop, index, args);
        ops.push(...built.ops);
        changes.push(...built.changes);
      }

      if (hasSummaryEdit) {
        const current = trip.itinerary.journal?.summary;
        if (args.new_summary !== current) {
          if (!trip.itinerary.journal) throw missingContainer("journal");
          ops.push(replaceField(["itinerary", "journal", "summary"], current, args.new_summary));
          changes.push(`journal summary → "${quoted(args.new_summary ?? "")}"`);
        }
      }

      if (ops.length === 0) {
        return {
          response: textResult(
            `No changes — those values already match in "${titleText(trip.title)}".`,
          ),
        };
      }
      await submit(ops);
      return { stopLabel, changes, tripTitle: titleText(trip.title) };
    });
    if ("response" in result) return result.response;
    const target = result.stopLabel ? `stop ${result.stopLabel}` : "journal";
    return textResult(`Updated ${target} in "${result.tripTitle}": ${result.changes.join(", ")}.`);
  });
}
