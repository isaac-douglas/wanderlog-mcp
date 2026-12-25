import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogNotFoundError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { describeBlock, hasExpense, twinNote } from "../resolvers/booking.js";
import { ordinalLabel, retryAdvice } from "../resolvers/retry.js";
import { resolvePlaceRef } from "../resolvers/place-ref.js";
import { type TripPlan } from "../types.js";
import { submitOp, headingLabel } from "./shared.js";
import { errorResult, runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined } from "../guards.js";

export const removePlaceInputSchema = {
  trip_key: z.string().min(1).describe("The trip to remove from."),
  place_ref: z
    .string()
    .min(1)
    .describe(
      "Natural-language reference to the place you want to remove. Examples: 'Queenstown Gardens', 'the hotel', 'the sushi place on day 3'. Supports ordinal prefixes for duplicates: '1st Queenstown Gardens', 'second Queenstown Gardens', 'last Queenstown Gardens'. Supports day filters via ' on ': 'Queenstown Gardens on May 4'. Ordinals and day filters can be combined: '2nd Queenstown Gardens on May 4'.",
    ),
};

export const removePlaceDescription = `
Removes a place (or flight, train, hotel — any block) from a Wanderlog trip based on a
natural-language reference.

Supported reference forms:
  - Exact or partial name: "Queenstown Gardens", "Gardens"
  - Role keywords: "the hotel", "the flight", "the train"
  - A booking by carrier ("SNCF"), route ("Paris to Lyon") or flight code ("UA 3553")
  - Day filter: "Queenstown Gardens on May 4" or "... on day 3"
  - Ordinal prefix (for duplicates): "1st Queenstown Gardens", "second X", "last X"
    (bookings are counted in date order)
  - Combined: "2nd Queenstown Gardens on May 4"

If the reference is ambiguous (several places or bookings match, such as "the hotel" in a trip
with two), the tool returns a numbered list of
candidates and does NOT make any change. Re-call with an ordinal prefix ("1st X", "2nd X") or
a more specific filter to pick the one you want.
`.trim();

interface Args {
  trip_key: string;
  place_ref: string;
}

export async function removePlace(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const resolved = resolvePlaceRef(trip, args.place_ref);
      if (resolved.kind === "none") {
        throw new WanderlogNotFoundError("Place", args.place_ref);
      }
      if (resolved.kind === "ambiguous") {
        const { notes, advice } = retryAdvice(trip, resolved.candidates, args.place_ref, (ref) =>
          resolvePlaceRef(trip, ref),
        );
        const lines = resolved.candidates
          .map((candidate, index) => {
            const label = advice === null ? ` (${ordinalLabel(index + 1)})` : "";
            return `  ${String(index + 1)}. ${describeBlock(candidate.block)} — ${formatLocation(candidate.section)}${label}${String(notes[index])}`;
          })
          .join("\n");
        const name = describeBlock(defined(resolved.candidates[0]).block);
        const alike = resolved.candidates.every((c) => describeBlock(c.block) === name);
        const retryHint =
          advice ??
          (alike
            ? `Call this tool again with an ordinal to pick one, e.g. place_ref: "1st ${args.place_ref}" or "last ${args.place_ref}". You can also add a day filter, such as "... on day 2".`
            : `Nothing was removed. Call this tool again with the full name of the one you mean, a day filter such as "... on day 2", or the ordinal shown before "${args.place_ref}".`);
        const count = countMatches(trip, args.place_ref, resolved.candidates.length);
        return {
          response: errorResult(
            `"${args.place_ref}" matches ${String(count)} places:\n${lines}\n\n${retryHint}`,
          ),
        };
      }
      const { sectionIndex, blockIndex, block, section } = resolved.match;
      const blockId = block.id;
      const ops: Json0Op[] = [
        {
          p: ["itinerary", "sections", sectionIndex, "blocks", blockIndex],
          ld: block,
        },
      ];
      await submit(ops);
      const remains = entry.snapshot.itinerary.sections.some((candidateSection) =>
        candidateSection.blocks.some((candidate) => candidate.id === blockId),
      );
      if (remains) throw new WanderlogError("Removed block is still present", "stale_target");
      return {
        twins: twinNote(trip, block),
        expense: hasExpense(trip, block) ? " Its linked expense is still in the budget." : "",
        removedName: describeBlock(block),
        location: formatLocation(section),
        tripTitle: trip.title,
      };
    });
    if ("response" in result) return result.response;
    const text = `Removed ${result.removedName} from ${result.location} in "${result.tripTitle}".${result.twins}${result.expense}`;
    return textResult(text);
  });
}

function formatLocation(section: {
  heading?: string;
  type?: string;
  mode?: string;
  date?: string | null;
}): string {
  if (section.mode === "dayPlan" && section.date) {
    return `day ${section.date}`;
  }
  return `"${headingLabel(section)}"`;
}

/** How many blocks `ref` matches: the resolver lists ten, and an ordinal reaches the rest. */
function countMatches(trip: TripPlan, ref: string, listed: number): number {
  let count = listed;
  while (resolvePlaceRef(trip, `${String(count + 1)}th ${ref}`).kind === "unique") count++;
  return count;
}
