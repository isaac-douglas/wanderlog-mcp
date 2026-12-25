import { z } from "zod";
import type { AppContext } from "../context.js";
import type { TripPlan } from "../types.js";
import { errorResult, runTool, textResult, type ToolResult } from "./tool-result.js";
import { nonEmpty, titleText } from "../guards.js";

export const getTripUrlInputSchema = {
  trip_key: z.string().min(1).describe("The trip key from wanderlog_list_trips."),
  mode: z
    .enum(["edit", "view", "suggest"])
    .optional()
    .describe(
      "Omit for the view-only link. 'edit' lets anyone with the link change the trip; 'suggest' lets them propose changes.",
    ),
};

export const getTripUrlDescription = `
Returns a wanderlog.com link to a trip, by default the view-only link.

Anyone with an edit link can change the trip: use mode 'edit' only when the user wants that.
`.trim();

interface Args {
  trip_key: string;
  mode?: Mode | undefined;
}

type Mode = "edit" | "view" | "suggest";

/**
 * The key for a kind of link, if the trip has one. A key that could edit never
 * stands in for another kind, nor does a blank one count.
 */
export function pickKey(trip: TripPlan, mode: Mode): string | undefined {
  const edit = editKeyOf(trip) ?? trip.key;
  if (mode === "edit") return edit;
  const suggest = nonEmpty(trip.suggestKey?.trim());
  const key = mode === "view" ? nonEmpty(trip.viewKey?.trim()) : suggest;
  // A key that can also suggest is not view-only
  const more = key === edit || key === trip.key || (mode === "view" && key === suggest);
  return more ? undefined : key;
}

const editKeyOf = (trip: TripPlan) => nonEmpty(trip.editKey?.trim());

export function buildTripUrl(
  trip: TripPlan,
  mode: Mode,
  baseUrl = "https://wanderlog.com",
): string | undefined {
  const key = pickKey(trip, mode);
  return key === undefined ? undefined : `${baseUrl}/plan/${key}`;
}

const NOTES: Record<Mode, string> = {
  view: "View-only link: whoever has it can see the trip but not change it.",
  edit: "Edit link: anyone who has it can change the trip.",
  suggest: "Suggest-mode link: whoever has it can propose changes.",
};

/** For a trip that came without an edit key, such as a friend's may. */
const UNKNOWN_NOTE =
  "Wanderlog did not say what this link allows. It may let anyone who has it change the trip.";

export async function getTripUrl(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const trip = await ctx.tripCache.get(args.trip_key);
    const mode = args.mode ?? "view";
    const url = buildTripUrl(trip, mode, ctx.config.baseUrl);
    const known = editKeyOf(trip) !== undefined;
    if (!url) {
      const name = mode === "view" ? "view-only" : "suggest-mode";
      const other = known
        ? 'The edit link (mode "edit") lets'
        : 'The link from mode "edit" may let';
      return errorResult(
        `Wanderlog sent no ${name} link for "${titleText(trip.title)}". ${other} anyone who has it change the trip: ask the user before using that one.`,
      );
    }
    const note = mode === "edit" && !known ? UNKNOWN_NOTE : NOTES[mode];
    return textResult(`${url}\n(${note})`);
  });
}
