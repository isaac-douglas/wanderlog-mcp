import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { requireUserId } from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText, oneLine } from "../guards.js";

export const deleteTripInputSchema = z.object({
  trip_key: z.string().min(1).describe("The unique trip key from wanderlog_list_trips."),
  confirm_title: z
    .string()
    .min(1)
    .describe(
      "The trip's exact current title, as a confirmation guard. Look it up with wanderlog_list_trips or wanderlog_get_trip first; the call fails without deleting anything if it doesn't match (spacing aside).",
    ),
});

export const deleteTripDescription = `
Deletes a whole Wanderlog trip the user owns: all of its days, places, notes, hotels, expenses,
checklists, and journal entries. This server cannot undo it. wanderlog.com appears to keep a
deleted trip recoverable for a limited time, so tell the user to look there after a mistake,
but do not count on it.

A trip someone else owns is refused: there, Wanderlog's delete request would remove the user from
the trip instead. So is a trip whose owner cannot be confirmed.

Confirmation guard: pass the trip's exact current title in 'confirm_title'. Look it up with
wanderlog_list_trips or wanderlog_get_trip first. If the title doesn't match, spacing aside, the call
fails and nothing is deleted.

Only use this when the user explicitly asks to delete a whole trip. Never call it
speculatively or as part of a cleanup sweep.
`.trim();

type Args = z.infer<typeof deleteTripInputSchema>;

/** Errors after which the trip is as it was. */
const TURNED_AWAY = new Set<string | undefined>(["auth_expired", "rate_limited", "cancelled"]);

const codeOf = (err: unknown) => (err instanceof WanderlogError ? err.code : undefined);

/** Whether the cached trip may no longer exist after a delete that threw `err`. */
async function mayBeGone(ctx: AppContext, tripKey: string, err: unknown): Promise<boolean> {
  const code = codeOf(err);
  if (code !== "refused") return !TURNED_AWAY.has(code);
  // Wanderlog refuses a delete of a trip that is already gone like any other, so look
  try {
    await ctx.rest.getTrip(tripKey);
  } catch (failure) {
    return codeOf(failure) === "not_found";
  }
  return false;
}

export async function deleteTrip(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    const trip = await ctx.tripCache.get(args.trip_key);
    // Unchecked data from Wanderlog, so it may be missing whatever the type says
    const ownerId: unknown = trip.userId;
    if (typeof ownerId !== "number") {
      throw new WanderlogValidationError(
        `Nothing was deleted: could not confirm that you own "${titleText(trip.title)}".`,
        "If it is yours, delete it on wanderlog.com.",
      );
    }
    if (ownerId !== requireUserId(ctx)) {
      throw new WanderlogValidationError(
        `Nothing was deleted: you do not own "${titleText(trip.title)}". For anyone but the owner, Wanderlog's delete request removes them from the trip instead of deleting it, so it was not sent.`,
        'Only the owner can delete this trip. To leave it, use "Leave trip" on wanderlog.com.',
      );
    }
    // Compared as shown, which is all a caller has seen of it
    // A blank one collapses to "", which no title does: a missing one is "(untitled)"
    if (oneLine(args.confirm_title) !== titleText(trip.title)) {
      throw new WanderlogValidationError("confirm_title does not match the trip's current title.", {
        hint: `The trip is titled "${titleText(trip.title)}". Pass that exact string as confirm_title to proceed.`,
      });
    }

    // Dropping them fails any write under way on the trip, so only when it may be gone
    const forget = () => {
      ctx.tripCache.invalidate(args.trip_key);
      ctx.pool.evict(args.trip_key);
    };
    try {
      await ctx.rest.deleteTrip(args.trip_key);
    } catch (err) {
      if (await mayBeGone(ctx, args.trip_key, err)) forget();
      throw err;
    }
    forget();

    return textResult(
      `Deleted trip "${titleText(trip.title)}" (key ${args.trip_key}). This server cannot undo it; wanderlog.com may keep it recoverable for a limited time.`,
    );
  });
}
