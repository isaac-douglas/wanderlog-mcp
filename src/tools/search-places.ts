import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { foldText } from "../resolvers/geo.js";
import type { PlaceSuggestion } from "../types.js";
import type { TextSearchPlace } from "../transport/rest.js";
import { findTripCenter } from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { nonEmpty, titleText, oneLine } from "../guards.js";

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
      "What to search for: a name or a kind of place, e.g. 'sushi restaurant', 'hiking trail'.",
    ),
  response_format: z
    .enum(["concise", "detailed"])
    .default("concise")
    .describe("'detailed' adds each result's Google place_id."),
};

export const searchPlacesDescription = `
Searches for real places around a trip's destination, by name ("Senso-ji") or by kind ("coffee",
"sushi restaurant", "ski rental"). Returns up to 8 candidates with their names and addresses,
areas or distances from the trip's centre. Results are biased toward the trip's location.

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

    const { places: predictions, widerFailed } = await findPlaces(ctx, args.query, center);

    if (predictions.length === 0) {
      const next = widerFailed
        ? "The wider search failed, so try again later or a fuller name."
        : "Try broadening the query.";
      return textResult(`No results for "${args.query}" near ${titleText(trip.title)}. ${next}`);
    }

    const text = formatPredictions(predictions, args.response_format ?? "concise");
    return textResult(text);
  });
}

const SEARCH_RADIUS_METERS = 15000;

/** Words that, alone or together, ask for a kind of place and name none. */
const KINDS = new Set(
  (
    "aquarium atm attraction bakery bank bar beach bike brewery breakfast brunch bus cafe " +
    "camping car club coffee dinner dispensary distillery diner food fuel gallery gas grocery " +
    "church eat view gym hike hiking hospital hostel hotel landmark laundry lodging lunch market museum " +
    "nightlife park parking pharmacy pizza playground pub ramen rental restaurant shop " +
    "shopping ski snowboard spa station store supermarket sushi taco tea temple thing to do " +
    "swimming pool tour trail viewpoint vineyard winery zoo " +
    "american chinese french greek indian italian japanese korean mexican thai vietnamese " +
    "bakeries breweries groceries galleries laundries wineries " +
    "burger bbq barbecue seafood steak steakhouse vegan vegetarian noodle dessert ice cream"
  ).split(" "),
);

/** Words that say which of a kind, and name nothing. */
const MODIFIERS = new Set(["best", "cheap", "nearby"]);

const singular = (word: string) => [word, word.replace(/s$/, ""), word.replace(/es$/, "")];

/**
 * Whether a query asks for a kind of place, which name completion does not find: kinds, up to
 * where it may go on to say whereabouts.
 */
export function isGenericQuery(query: string): boolean {
  const kind = foldText(query).replace(/ (?:near|nearby|in|around) .*/, "");
  const words = kind.split(" ").filter((word) => !MODIFIERS.has(word));
  return words.length > 0 && words.every((word) => singular(word).some((form) => KINDS.has(form)));
}

/** Name completion for a name, the text search for a kind, each standing in where the other is empty. */
async function findPlaces(
  ctx: AppContext,
  query: string,
  center: { lat: number; lng: number },
): Promise<{ places: PlaceSuggestion[]; widerFailed: boolean }> {
  const byName = () =>
    ctx.rest.searchPlacesAutocomplete({
      input: query,
      sessionToken: crypto.randomUUID(),
      location: { latitude: center.lat, longitude: center.lng },
      radius: SEARCH_RADIUS_METERS,
    });
  const byText = async () => {
    const places = await ctx.rest.searchPlacesByText({
      query,
      latitude: center.lat,
      longitude: center.lng,
      radiusMeters: SEARCH_RADIUS_METERS,
    });
    return places.map((place) => suggestionOf(place, center));
  };
  // The text search failing is not the whole search failing: name completion answered or will
  let widerFailed = false;
  const byTextIfItCan = () =>
    byText().catch((error: unknown) => {
      // A dead login or a cancelled call is the whole search's failure
      if (error instanceof WanderlogError && ["auth_expired", "cancelled"].includes(error.code)) {
        throw error;
      }
      widerFailed = true;
      return [];
    });
  const found = (places: PlaceSuggestion[]) => ({ places, widerFailed });
  if (!isGenericQuery(query)) {
    const names = await byName();
    return found(names.length > 0 ? names : await byTextIfItCan());
  }
  const texts = await byTextIfItCan();
  return found(texts.length > 0 ? texts : await byName());
}

function suggestionOf(
  place: TextSearchPlace,
  center: { lat: number; lng: number },
): PlaceSuggestion {
  const address = place.formattedAddress ?? place.formatted_address ?? place.vicinity;
  const where = nonEmpty(address) ?? distanceFrom(center, place);
  return {
    place_id: place.placeId,
    description: place.name,
    structured_formatting: {
      main_text: place.name,
      secondary_text: where ?? "",
    },
  };
}

/** Undefined where the search gave no coordinates. */
export function kilometresBetween(
  center: { lat: number; lng: number },
  { latitude, longitude }: TextSearchPlace,
): number | undefined {
  if (latitude === undefined || longitude === undefined) return undefined;
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const half = (degrees: number) => Math.sin(radians(degrees) / 2) ** 2;
  const a =
    half(latitude - center.lat) +
    Math.cos(radians(center.lat)) * Math.cos(radians(latitude)) * half(longitude - center.lng);
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

function distanceFrom(
  center: { lat: number; lng: number },
  place: TextSearchPlace,
): string | undefined {
  const km = kilometresBetween(center, place);
  return km === undefined ? undefined : `${km.toFixed(1)} km from the trip's centre`;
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
