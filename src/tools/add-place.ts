import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { fold, holdsWords, normalize, withoutArticle } from "../resolvers/booking.js";
import { resolveDay } from "../resolvers/day.js";
import { NOTE_MARKDOWN_HINT, richTextEdit, toDelta } from "../rich-text.js";
import type { Block, PlaceData, PlaceSuggestion, RichText } from "../types.js";
import {
  buildNoteReplaceDelta,
  buildPlaceBlock,
  describeTimes,
  findBlockById,
  findDaySectionByDate,
  findPlacesToVisitSection,
  noPlacesList,
  listLabel,
  requireSectionByRef,
  findTripCenter,
  requireUserId,
  submitOp,
  validateTimeInputs,
  BLANK_OPTIONAL_SECTION,
} from "./shared.js";
import { quoted, runTool, type ToolResult } from "./tool-result.js";
import { Added } from "./added.js";
import { defined, oneLine, titleText } from "../guards.js";
import { blockInsertion, POSITION_HELP } from "./items.js";
import { kilometresBetween } from "./search-places.js";

export const addPlaceInputSchema = {
  trip_key: z.string().min(1).describe("The trip to add to."),
  place: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Name of the place to add. Examples: 'Sensō-ji', 'a ramen place in Shinjuku', 'Louvre'. Will be matched against Google Places near the trip's destination by name, and the top result used. Where only a wider search finds it, it is added if one result is called just that and is within 50 km of the trip, else the candidates come back. Required unless 'place_id' is provided.",
    ),
  place_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional Google place_id to add directly, bypassing the free-text search entirely. Get this from a prior wanderlog_search_places call made with response_format: 'detailed' — use it when the top autocomplete match for 'place' resolves to the wrong branch of a chain or the wrong city. Takes precedence over 'place' when both are given.",
    ),
  display_name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Show the place under this name instead of Google's, e.g. a rental at its street address (give the address as 'place', the listing link in 'note'). Location and details stay Google's.",
    ),
  day: z
    .string()
    .optional()
    .describe(
      "Optional day to add the place to. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. Omit to add the place to the trip's 'Places to visit' list (unscheduled).",
    ),
  section: z
    .string()
    .min(1, BLANK_OPTIONAL_SECTION)
    .optional()
    .describe(
      "Optional custom section to also add the place to, identified by its heading (e.g. 'Food & Drink', 'Must-See Spots'). Can be combined with 'day' to insert the place into both locations in a single call.",
    ),
  note: z
    .string()
    .optional()
    .describe(
      `Optional note kept on the place itself in Wanderlog, not as a separate note block. ${NOTE_MARKDOWN_HINT}`,
    ),
  start_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe(
      "Optional start time in HH:mm format (e.g. '09:00'). Adds a scheduled time to the place.",
    ),
  end_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe(
      "Optional end time in HH:mm format (e.g. '11:30'). Saved with or without start_time.",
    ),
  position: z.string().min(1).optional().describe(`Where in the day or list: ${POSITION_HELP}.`),
};

export const addPlaceDescription = `
Adds a place to a Wanderlog trip. Searches for the place near the trip's destination, picks the
best match, and inserts it into either a specific day or the general "Places to visit" list.

If the top autocomplete match for "place" picks the wrong branch of a chain or the wrong city —
a common problem for generic names — call wanderlog_search_places first with
response_format: "detailed" to see numbered candidates with their place_id, then pass the right
one as "place_id" instead. This skips the free-text search and adds that exact place. "place" is
required unless "place_id" is given.

"note" is kept on the place itself, and "start_time" and "end_time" give it a time. For text
between places use wanderlog_add_note.

Returns a confirmation including the resolved place name and where it was added.
`.trim();

interface Args {
  trip_key: string;
  place?: string | undefined;
  place_id?: string | undefined;
  display_name?: string | undefined;
  day?: string | undefined;
  section?: string | undefined;
  note?: string | undefined;
  start_time?: string | undefined;
  end_time?: string | undefined;
  position?: string | undefined;
}

const nameOf = (found: PlaceSuggestion) =>
  found.structured_formatting?.main_text ?? found.description;

const SEARCH_RADIUS_METERS = 15000;
/** The text search only leans towards the trip, so it can answer from another city. */
const NEAR_KM = 50;

/**
 * The text search's one place near the trip called what was asked for, since this writes:
 * else its candidates are refused with, and nothing where it has none.
 */
async function calledSo(
  ctx: AppContext,
  query: string,
  center: { lat: number; lng: number },
): Promise<string | undefined> {
  const places = await ctx.rest.searchPlacesByText({
    query,
    latitude: center.lat,
    longitude: center.lng,
    radiusMeters: SEARCH_RADIUS_METERS,
  });
  const loose = (text: string) => withoutArticle(normalize(fold(text)));
  const [match, ...others] = places.filter((each) => loose(each.name) === loose(query));
  if (match && others.length === 0) {
    const km = Math.round(kilometresBetween(center, match) ?? Infinity);
    if (km <= NEAR_KM) return match.placeId;
  }
  if (places.length === 0) return undefined;
  const lines = places.slice(0, 8).map((each, i) => {
    const address = each.formattedAddress ?? each.formatted_address ?? each.vicinity;
    const named = [each.name, address].filter(Boolean).join(", ");
    return `  ${String(i + 1)}. ${oneLine(named)} (place_id ${oneLine(each.placeId)})`;
  });
  throw new WanderlogValidationError(
    `No place is clearly called "${query}" near the trip, so nothing was added:\n${lines.join("\n")}`,
    "Call again with the place_id of the one you mean.",
  );
}

/**
 * The result a name means: one called just that, else the first. Refuses a name typed without accents that fits, as well as the first result, one spelled with
 * them: "pho" is Pho 24 as written and Phở Thìn as meant.
 */
function meantBy(query: string, found: PlaceSuggestion[]): PlaceSuggestion | undefined {
  const loose = (text: string) => normalize(fold(text));
  const wanted = loose(query);
  const [top] = found;
  if (wanted !== normalize(query)) return top;
  const exact =
    found.find((each) => normalize(nameOf(each)) === wanted) ??
    found.find((each) => loose(nameOf(each)) === wanted);
  if (exact) return exact;
  const fits = found.filter((each) => holdsWords(loose(nameOf(each)), wanted));
  const asTyped = fits.filter((each) => holdsWords(normalize(nameOf(each)), wanted));
  if (!top || !fits.includes(top) || asTyped.length === 0 || asTyped.length === fits.length) {
    return top;
  }
  const lines = fits.map(
    (each, i) =>
      `  ${String(i + 1)}. ${oneLine(each.description)} (place_id ${oneLine(each.place_id)})`,
  );
  throw new WanderlogValidationError(
    `Several places match "${query}", so nothing was added:\n${lines.join("\n")}`,
    "Call again with the place_id of the one you mean.",
  );
}

export async function addPlace(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    validateTimeInputs(args.start_time, args.end_time);
    if (!args.place && !args.place_id) {
      throw new WanderlogValidationError("At least one of place or place_id must be provided");
    }
    const userId = requireUserId(ctx);
    const entry = await ctx.tripCache.getEntry(args.trip_key);

    let detail: PlaceData;
    let fromTextSearch = false;
    if (args.place_id) {
      detail = await ctx.rest.getPlaceDetails(args.place_id);
    } else {
      const center = findTripCenter(entry.snapshot, entry.geos);
      if (!center) {
        throw new WanderlogValidationError(
          `Cannot add places to "${titleText(entry.snapshot.title)}" because no location anchor is available`,
          "This trip has no associated geo and no existing places. Add a place via the Wanderlog UI first.",
        );
      }
      const query = defined(args.place);
      const predictions = await ctx.rest.searchPlacesAutocomplete({
        input: query,
        sessionToken: crypto.randomUUID(),
        location: { latitude: center.lat, longitude: center.lng },
        radius: SEARCH_RADIUS_METERS,
      });
      const meant = meantBy(query, predictions);
      fromTextSearch = !meant;
      const placeId = meant?.place_id ?? (await calledSo(ctx, query, center));
      if (placeId === undefined) {
        throw new WanderlogError(
          `No place found matching "${query}" near ${titleText(entry.snapshot.title)}`,
          "place_not_found",
          {
            hint: "Try a more specific name, or widen the search with wanderlog_search_places first.",
            followUps: [
              `Call wanderlog_search_places with trip_key "${args.trip_key}" and a broader query to see nearby candidates.`,
              "Retry wanderlog_add_place with a more specific place name (include the city or neighborhood).",
            ],
          },
        );
      }
      detail = await ctx.rest.getPlaceDetails(placeId);
    }
    const imageKeys = await ctx.rest.getPlacePhotos(detail);

    const additions = new Added();
    const mutation = await submitOp(ctx, args.trip_key, async (lockedEntry, submit) => {
      const trip = lockedEntry.snapshot;
      interface Target {
        sectionId: number;
        where?: (blocks: Block[]) => number;
        label: string;
      }
      const targets: Target[] = [];

      if (args.day) {
        const daySection = resolveDay(trip, args.day);
        const found = findDaySectionByDate(trip, daySection.date);
        if (!found) {
          throw new WanderlogValidationError(`Day ${args.day} not found in trip`);
        }
        targets.push({ sectionId: found.section.id, label: `day ${daySection.date}` });
      }
      if (args.section !== undefined) {
        const found = requireSectionByRef(trip, args.section);
        const label = listLabel(found.section, `section "${found.section.heading}"`);
        targets.push({ sectionId: found.section.id, label });
      }
      if (targets.length === 0) {
        const places = findPlacesToVisitSection(trip);
        if (!places) throw noPlacesList(trip);
        const label = listLabel(places.section, "places to visit");
        targets.push({ sectionId: places.section.id, label });
      }

      // Before anything is written: the item named must be in every place the new one goes
      for (const target of targets) {
        const { beside, where } = blockInsertion(trip, target.sectionId, args.position);
        Object.assign(target, { label: `${target.label}${beside}`, where });
      }

      for (const target of targets) {
        const { sections } = lockedEntry.snapshot.itinerary;
        const sectionIndex = sections.findIndex((section) => section.id === target.sectionId);
        // Only the name is ours: maps and routes read the rest unguarded
        const shown = args.display_name ? { ...detail, name: args.display_name } : detail;
        const block = buildPlaceBlock(shown, userId);
        const section = sections[sectionIndex];
        if (!section) {
          additions.missed(
            defined(trip.itinerary.sections.find((each) => each.id === target.sectionId)),
          );
          continue;
        }
        let at: number;
        try {
          at = defined(target.where)(section.blocks);
        } catch (err) {
          // Only a later target can fail here: nothing has been awaited before the first
          throw new WanderlogValidationError(
            `Only part of the change was saved: added to ${defined(targets[0]).label}, but not to ${target.label}. ${(err as Error).message}`,
            "Check the trip with wanderlog_get_trip before trying again, so the saved part is not made twice.",
          );
        }
        const blockPath = ["itinerary", "sections", sectionIndex, "blocks", at];
        const insertOps: Json0Op[] = [{ p: blockPath, li: block }];
        if (imageKeys.length > 0) {
          insertOps.push({ p: [...blockPath, "imageKeys"], oi: imageKeys });
        }
        await additions.submit(lockedEntry, submit, insertOps, {
          note: args.note,
          startTime: args.start_time,
          endTime: args.end_time,
        });

        if (args.note) {
          const inserted = findBlockById(lockedEntry.snapshot, block.id);
          // Removed since it went in: the reply says so
          if (inserted?.block.type !== "place") continue;
          const path = [
            "itinerary",
            "sections",
            inserted.sectionIndex,
            "blocks",
            inserted.blockIndex,
            "text",
          ];
          // Written ahead of the block's own newline, which would else be left as a blank line
          const stored = (inserted.block as { text?: RichText }).text;
          const change = buildNoteReplaceDelta(toDelta(stored), args.note);
          await submit([richTextEdit(path, stored, change)]);
        }

        if (args.start_time || args.end_time) {
          const inserted = findBlockById(lockedEntry.snapshot, block.id);
          // Removed since it went in: the reply says so
          if (inserted?.block.type !== "place") continue;
          const currentPath = [
            "itinerary",
            "sections",
            inserted.sectionIndex,
            "blocks",
            inserted.blockIndex,
          ];
          const timeOps: Json0Op[] = [];
          if (args.start_time) {
            timeOps.push({ p: [...currentPath, "startTime"], oi: args.start_time });
          }
          if (args.end_time) {
            timeOps.push({ p: [...currentPath, "endTime"], oi: args.end_time });
          }
          await submit(timeOps);
        }
      }
      return {
        labelList: targets.map((target) => target.label).join(" and "),
        tripTitle: titleText(trip.title),
      };
    });

    const address = oneLine(detail.formatted_address ?? "no address");
    let added = oneLine(detail.name);
    if (args.display_name) {
      added = `${args.display_name} (Google's "${added}", ${address})`;
    } else if (fromTextSearch) {
      // The one thing that tells this from a namesake
      added = `${added} (${address})`;
    }
    const parts = [`Added ${added} to ${mutation.labelList} in "${mutation.tripTitle}".`];
    if (args.start_time || args.end_time) {
      parts.push(`Scheduled: ${describeTimes(args.start_time, args.end_time)}.`);
    }
    if (args.note) {
      parts.push(`Note: "${quoted(args.note)}"`);
    }
    const text = parts.join(" ");
    return additions.reply(oneLine(detail.name), text);
  });
}
