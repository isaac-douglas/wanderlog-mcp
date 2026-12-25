import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { PlaceData } from "../types.js";
import {
  buildPlaceBlock,
  findHotelsSection,
  findTripCenter,
  requireUserId,
  submitOp,
  requireDate,
} from "./shared.js";
import { runTool, type ToolResult } from "./tool-result.js";
import { Added } from "./added.js";
import { titleText, oneLine } from "../guards.js";

export const addHotelInputSchema = {
  trip_key: z.string().min(1).describe("The trip to add the hotel to."),
  hotel: z
    .string()
    .min(1)
    .describe(
      "Hotel name to search for. Examples: 'Park Hyatt Tokyo', 'the cheap hostel near the train station'. Matched against Google Places near the trip's destination.",
    ),
  check_in: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .describe("Check-in date, YYYY-MM-DD."),
  check_out: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .describe("Check-out date, YYYY-MM-DD. Must be after check_in."),
};

export const addHotelDescription = `
Adds a hotel booking to a Wanderlog trip with check-in and check-out dates. If the trip does
not yet have a "Hotels and lodging" section, one is created automatically.

Returns confirmation with the resolved hotel name and the booking window.
`.trim();

interface Args {
  trip_key: string;
  hotel: string;
  check_in: string;
  check_out: string;
}

export async function addHotel(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("check_in", args.check_in);
    requireDate("check_out", args.check_out);
    if (args.check_out <= args.check_in) {
      throw new WanderlogValidationError(
        `check_out (${args.check_out}) must be after check_in (${args.check_in})`,
      );
    }

    const userId = requireUserId(ctx);
    const entry = await ctx.tripCache.getEntry(args.trip_key);
    const center = findTripCenter(entry.snapshot, entry.geos);
    if (!center) {
      throw new WanderlogValidationError(
        `Cannot add hotel to "${titleText(entry.snapshot.title)}" because no location anchor is available`,
        "This trip has no associated geo and no existing places.",
      );
    }

    const predictions = await ctx.rest.searchPlacesAutocomplete({
      input: args.hotel,
      sessionToken: crypto.randomUUID(),
      location: { latitude: center.lat, longitude: center.lng },
      radius: 15000,
    });
    const [prediction] = predictions;
    if (prediction === undefined) {
      throw new WanderlogError(
        `No hotel found matching "${args.hotel}" near ${titleText(entry.snapshot.title)}`,
        "hotel_not_found",
        "Try a more specific name or check the spelling.",
      );
    }
    const detail: PlaceData = await ctx.rest.getPlaceDetails(prediction.place_id);
    const imageKeys = await ctx.rest.getPlacePhotos(detail);

    const additions = new Added();
    const tripTitle = await submitOp(ctx, args.trip_key, async (lockedEntry, submit) => {
      const trip = lockedEntry.snapshot;
      const block = buildPlaceBlock(detail, userId, {
        hotel: {
          checkIn: args.check_in,
          checkOut: args.check_out,
          travelerNames: [],
          confirmationNumber: null,
        },
      });
      const existing = findHotelsSection(trip);
      const sectionIndex = existing ? existing.index : Math.min(1, trip.itinerary.sections.length);
      const blockPath = existing
        ? ["itinerary", "sections", sectionIndex, "blocks", existing.section.blocks.length]
        : ["itinerary", "sections", sectionIndex, "blocks", 0];
      const ops: Json0Op[] = existing
        ? [{ p: blockPath, li: block }]
        : [
            {
              p: ["itinerary", "sections", sectionIndex],
              li: {
                id: Math.floor(Math.random() * 1_000_000_000),
                type: "hotels",
                mode: "placeList",
                heading: "Hotels and lodging",
                date: null,
                blocks: [block],
                placeMarkerColor: "#7045af",
                placeMarkerIcon: "bed",
                text: { ops: [{ insert: "\n" }] },
              },
            },
          ];
      if (imageKeys.length > 0) {
        ops.push({ p: [...blockPath, "imageKeys"], oi: imageKeys });
      }
      await additions.submit(lockedEntry, submit, ops);
      return titleText(trip.title);
    });

    const text = `Added ${oneLine(detail.name)} to "${tripTitle}" · check-in ${args.check_in} → check-out ${args.check_out}.`;
    return additions.reply(oneLine(detail.name), text);
  });
}
