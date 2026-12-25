import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogValidationError } from "../errors.js";
import type { PlaceSuggestion } from "../types.js";
import { findTripCenter } from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText, oneLine } from "../guards.js";

export const searchPlacesInputSchema = {
  trip_key: z
    .string()
    .min(1)
    .describe(
      "The trip to scope this search to. Search results are geographically biased toward the trip's destination.",
    ),
  query: z
    .string()
    .min(1)
    .describe(
      "What to search for. Examples: 'sushi restaurant', 'hiking trail', 'coffee near the hotel'.",
    ),
  response_format: z
    .enum(["concise", "detailed"])
    .default("concise")
    .describe("'detailed' adds each result's Google place_id."),
};

export const searchPlacesDescription = `
Searches for real places (restaurants, attractions, hotels, parks, landmarks) around a trip's
destination. Returns up to 8 candidates with their names and addresses or areas. Results are
biased toward the trip's location.

To add one to the trip, search once with response_format 'detailed' and pass the chosen place_id
to wanderlog_add_place.
`.trim();

interface Args {
  trip_key: string;
  query: string;
  response_format?: "concise" | "detailed" | undefined;
}

export async function searchPlaces(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const entry = await ctx.tripCache.getEntry(args.trip_key);
    const trip = entry.snapshot;
    const center = findTripCenter(trip, entry.geos);
    if (!center) {
      throw new WanderlogValidationError(
        "Cannot determine trip location",
        "This trip has no associated geo and no existing places.",
      );
    }

    const predictions = await ctx.rest.searchPlacesAutocomplete({
      input: args.query,
      sessionToken: crypto.randomUUID(),
      location: { latitude: center.lat, longitude: center.lng },
      radius: 15000,
    });

    if (predictions.length === 0) {
      return textResult(
        `No results for "${args.query}" near ${titleText(trip.title)}. Try broadening the query.`,
      );
    }

    const text = formatPredictions(predictions, args.response_format ?? "concise");
    return textResult(text);
  });
}

function formatPredictions(predictions: PlaceSuggestion[], format: "concise" | "detailed"): string {
  const top = predictions.slice(0, 8);
  if (format === "concise") {
    return top
      .map((p, i) => {
        const main = oneLine(p.structured_formatting?.main_text ?? p.description);
        const sub = oneLine(p.structured_formatting?.secondary_text ?? "");
        return `${String(i + 1)}. ${main}${sub ? ` — ${sub}` : ""}`;
      })
      .join("\n");
  }
  return top
    .map((p, i) => {
      const main = oneLine(p.structured_formatting?.main_text ?? p.description);
      const sub = oneLine(p.structured_formatting?.secondary_text ?? "");
      return `${String(i + 1)}. ${main}${sub ? ` — ${sub}` : ""}\n   place_id: ${p.place_id}`;
    })
    .join("\n");
}
