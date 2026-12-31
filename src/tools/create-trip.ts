import { destinationGeo } from "../resolvers/geo.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogNetworkError, WanderlogValidationError } from "../errors.js";
import { requireDate } from "./shared.js";
import { counted } from "../formatters/trip-summary.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText } from "../guards.js";

export const createTripInputSchema = {
  destination: z
    .string()
    .min(1)
    .describe(
      "City or region name to plan the trip around (e.g. 'Lisbon', 'Tokyo', 'Banff'). Resolved via Wanderlog's geo autocomplete — the top-ranked result is used.",
    ),
  start_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .describe("First day of the trip, YYYY-MM-DD."),
  end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .describe("Last day of the trip, YYYY-MM-DD."),
  title: z
    .string()
    .optional()
    .describe(
      "Optional custom title. If omitted, Wanderlog auto-generates one like 'Trip to Lisbon'.",
    ),
  privacy: z
    .enum(["private", "friends", "public"])
    .default("private")
    .describe("Trip visibility. 'private' is the safe default."),
};

export const createTripDescription = `
Creates a new Wanderlog trip for the given destination and date range, with one empty day section
per day. Returns the new trip's key.

The new trip has no places, notes, hotels or checklists. Add what the user asks for and no more.
`.trim();

interface Args {
  destination: string;
  start_date: string;
  end_date: string;
  title?: string | undefined;
  privacy?: "private" | "friends" | "public" | undefined;
}

export async function createTrip(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("start_date", args.start_date);
    requireDate("end_date", args.end_date);
    if (args.end_date < args.start_date) {
      throw new WanderlogValidationError(
        `end_date (${args.end_date}) is before start_date (${args.start_date})`,
      );
    }

    const geos = await ctx.rest.geoAutocomplete(args.destination);
    const top = destinationGeo(geos, args.destination);
    if (top === undefined) {
      throw new WanderlogError(
        `No location found for "${args.destination}"`,
        "geo_not_found",
        "Try a more specific or well-known place name.",
      );
    }

    const result = await ctx.rest.createTrip({
      geoIds: [top.id],
      startDate: args.start_date,
      endDate: args.end_date,
      title: args.title ?? null,
      privacy: args.privacy ?? "private",
    });

    if (!result.key) {
      throw new WanderlogNetworkError(
        "Wanderlog returned no key for the new trip, so it is not known whether the trip was created",
        {
          hint: "Check wanderlog_list_trips before creating it again, so that it is not made twice.",
        },
      );
    }

    const locationLabel = [top.name, top.stateName, top.countryName]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(", ");
    const days =
      Math.round(
        (new Date(args.end_date).getTime() - new Date(args.start_date).getTime()) / 86_400_000,
      ) + 1;
    const text = [
      `Created "${titleText(result.title)}" for ${locationLabel}. Dates: ${args.start_date} → ${args.end_date} (${counted(days, "day")}). Key: ${result.key}`,
      ``,
      `It has no places yet. Add only what the user asks for.`,
    ].join("\n");
    return textResult(text);
  });
}
