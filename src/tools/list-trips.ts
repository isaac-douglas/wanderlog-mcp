import { z } from "zod";
import type { AppContext } from "../context.js";
import { formatTripList } from "../formatters/trip-summary.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";

export const listTripsInputSchema = {
  response_format: z
    .enum(["concise", "detailed"])
    .default("concise")
    .describe(
      "'concise' is one line per trip; 'detailed' adds the numeric id, owner, last-edited time and the address to forward reservation emails to.",
    ),
};

export const listTripsDescription = `
Lists the Wanderlog trips on the account: the user's own, those shared with them, and friends'
trips that Wanderlog shows them. Each comes with its title, dates, place count and trip key.

Use it first when the user names a trip: the key is the trip_key that every tool that works on one
trip takes.
`.trim();

interface Args {
  response_format?: "concise" | "detailed" | undefined;
}

export async function listTrips(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const trips = await ctx.rest.listTrips();
    const text = formatTripList(trips, args.response_format ?? "concise");
    return textResult(text);
  });
}
