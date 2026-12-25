import { z } from "zod";
import type { AppContext } from "../context.js";
import type { TripPlan } from "../types.js";
import { errorResult, runTool, textResult, type ToolResult } from "./tool-result.js";
import { nonEmpty } from "../guards.js";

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
  const edit = nonEmpty(trip.editKey?.trim()) ?? trip.key;
  if (mode === "edit") return edit;
  const key = nonEmpty((mode === "view" ? trip.viewKey : trip.suggestKey)?.trim());
  return key === edit || key === trip.key ? undefined : key;
}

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

export async function getTripUrl(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const trip = await ctx.tripCache.get(args.trip_key);
    const mode = args.mode ?? "view";
    const url = buildTripUrl(trip, mode, ctx.config.baseUrl);
    if (!url) {
      const name = mode === "view" ? "view-only" : "suggest-mode";
      return errorResult(
        `Wanderlog sent no ${name} link for "${trip.title}". The edit link (mode "edit") lets anyone who has it change the trip: ask the user before using that one.`,
      );
    }
    return textResult(`${url}\n(${NOTES[mode]})`);
  });
}
