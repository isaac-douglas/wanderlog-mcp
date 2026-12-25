import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { JournalStop, PlaceData } from "../types.js";
import {
  appendOp,
  findTripCenter,
  generateBlockId,
  submitOp,
  requireDate,
  requireTime,
} from "./shared.js";
import {
  findTripPlaces,
  cannotPickPlace,
  getJournalStops,
  placeItineraryDate,
} from "./journal-shared.js";
import { errorResult, runTool, quoted, type ToolResult } from "./tool-result.js";
import { Added } from "./added.js";
import { defined, oneLine, titleText } from "../guards.js";

export const addJournalInputSchema = {
  trip_key: z.string().min(1).describe("The trip to add the journal stop to."),
  place: z
    .string()
    .min(1)
    .describe(
      "The place this stop is about (e.g. 'Gardens by the Bay'). A matching place already in the trip is reused.",
    ),
  title: z.string().min(1).optional().describe("Title for the stop. Defaults to the place name."),
  text: z
    .string()
    .optional()
    .describe("The journal entry text for this stop (your notes/story about the place)."),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe(
      "Date of the stop, YYYY-MM-DD. Defaults to the day the trip schedules the place, else today.",
    ),
  time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe("Time of the stop, HH:mm. Defaults to 09:00."),
  allow_new_place: z
    .boolean()
    .optional()
    .describe(
      "Journal a place that isn't in the trip, searching for it, without adding it to the itinerary. Pass true only after the user agreed.",
    ),
};

export const addJournalDescription = `
Adds a stop to a Wanderlog trip's journal (travelogue): a place with a date, a time and optionally
some text.

A place already in the trip that matches the name is reused. Otherwise nothing is added. Ask the
user before either adding the place to the trip (wanderlog_add_place) or passing
allow_new_place: true.
`.trim();

interface Args {
  trip_key: string;
  place: string;
  title?: string | undefined;
  text?: string | undefined;
  date?: string | undefined;
  time?: string | undefined;
  allow_new_place?: boolean | undefined;
}

/**
 * Wanderlog stores each stop's dateTime with a destination timezone offset
 * (e.g. "+08:00"). We don't carry a tz database, so reuse the offset from an
 * existing stop on the trip; absent that, send a bare local datetime and let
 * the server attach the offset (verified against live data).
 */
function existingStopOffset(stops: JournalStop[]): string {
  for (const s of stops) {
    const m = typeof s.dateTime === "string" ? /([+-]\d{2}:\d{2})$/.exec(s.dateTime) : null;
    if (m) return defined(m[1]);
  }
  return "";
}

export async function addJournal(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("date", args.date);
    requireTime("time", args.time);
    const entry = await ctx.tripCache.getEntry(args.trip_key);
    let searchedPlace: PlaceData | undefined;
    const existingBeforeLock = findTripPlaces(entry.snapshot, args.place);
    if (args.allow_new_place && existingBeforeLock.length === 0) {
      const center = findTripCenter(entry.snapshot, entry.geos);
      if (!center) {
        throw new WanderlogError(
          `Cannot resolve a new place for the journal stop in "${titleText(entry.snapshot.title)}"`,
          "no_location_anchor",
          "This trip has no associated geo and no existing places to anchor the search. Add a place to the trip first.",
        );
      }
      const predictions = await ctx.rest.searchPlacesAutocomplete({
        input: args.place,
        sessionToken: crypto.randomUUID(),
        location: { latitude: center.lat, longitude: center.lng },
        radius: 15000,
      });
      const [prediction] = predictions;
      if (prediction === undefined) {
        throw new WanderlogError(
          `No place found matching "${args.place}" near ${titleText(entry.snapshot.title)}`,
          "place_not_found",
          {
            hint: "Try a more specific name, or widen the search with wanderlog_search_places first.",
            followUps: [
              `Call wanderlog_search_places with trip_key "${args.trip_key}" and a broader query to see candidates.`,
            ],
          },
        );
      }
      searchedPlace = await ctx.rest.getPlaceDetails(prediction.place_id);
    }

    const additions = new Added();
    const result = await submitOp(ctx, args.trip_key, async (lockedEntry, submit) => {
      const trip = lockedEntry.snapshot;
      const existing = findTripPlaces(trip, args.place);
      if (existing.length > 1) {
        const lines = existing
          .slice(0, 10)
          .map((place, index) => `  ${String(index + 1)}. ${oneLine(place.name)}`)
          .join("\n");
        return {
          response: errorResult(
            `"${args.place}" matches ${String(existing.length)} places already in "${titleText(trip.title)}":\n${lines}\n\nRe-call with a more specific name.${cannotPickPlace(existing)}`,
          ),
        };
      }
      if (existing.length === 0 && !args.allow_new_place) {
        return {
          response: errorResult(
            `"${args.place}" isn't a place in "${titleText(trip.title)}" yet, so nothing was added. Ask the user which they want: add it to the trip with wanderlog_add_place and then journal it, or journal it without adding it to the itinerary (wanderlog_add_journal with allow_new_place: true).`,
          ),
        };
      }
      const place = existing[0] ?? searchedPlace;
      if (!place) {
        throw new WanderlogError(
          `No place found matching "${args.place}" near ${titleText(trip.title)}`,
          "place_not_found",
        );
      }
      const linkedToTrip = existing.length === 1;
      const stops = getJournalStops(trip).map((match) => match.stop);
      const date =
        args.date ?? placeItineraryDate(trip, place) ?? new Date().toISOString().slice(0, 10);
      const time = args.time ?? "09:00";
      const stop: Record<string, unknown> = {
        id: generateBlockId(),
        type: "confirmed",
        title: args.title ?? place.name,
        dateTime: `${date}T${time}${existingStopOffset(stops)}`,
        place,
        media: [],
      };
      if (args.text) stop["text"] = { ops: [{ insert: args.text }] };
      const ops: Json0Op[] = [appendOp(trip.itinerary, "journal", "stops", stop)];
      await additions.submit(lockedEntry, submit, ops);
      return { date, linkedToTrip, place, tripTitle: titleText(trip.title) };
    });
    if ("response" in result) return result.response;
    const titleLabel = args.title ?? oneLine(result.place.name);
    const suffix = result.linkedToTrip
      ? " (reused a place already in your trip)"
      : ` (new place — ${oneLine(result.place.name)} wasn't in your itinerary)`;
    return additions.reply(
      "the journal stop",
      `Added journal stop "${titleLabel}" (${result.date}) at ${oneLine(result.place.name)} in "${result.tripTitle}"${suffix}.${args.text ? ` Text: "${quoted(args.text)}"` : ""}`,
    );
  });
}
