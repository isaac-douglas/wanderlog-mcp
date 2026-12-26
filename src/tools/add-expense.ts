import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { describeBlock } from "../resolvers/booking.js";
import { retryAdvice } from "../resolvers/retry.js";
import { refuseNoName, resolvePlaceRef } from "../resolvers/place-ref.js";
import {
  findBlockById,
  appendOp,
  configuredCurrency,
  generateBlockId,
  requireUserId,
  submitOp,
  requireDate,
} from "./shared.js";
import { errorResult, runTool, type ToolResult } from "./tool-result.js";
import { Added } from "./added.js";
import { titleText, oneLine } from "../guards.js";

export const addExpenseInputSchema = {
  trip_key: z.string().min(1).describe("The trip to add the expense to."),
  amount: z.number().positive().describe("Cost amount (e.g. 50, 12.50)."),
  currency: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe("ISO 4217 code, e.g. 'JPY'. Defaults to the WANDERLOG_DEFAULT_CURRENCY, else USD."),
  category: z
    .enum([
      "food",
      "drinks",
      "groceries",
      "publicTransit",
      "carRental",
      "gas",
      "flights",
      "lodging",
      "sightseeing",
      "activities",
      "shopping",
      "other",
    ])
    .default("other")
    .describe("Expense category."),
  description: z
    .string()
    .min(1)
    .describe("What the expense is for (e.g. 'Lunch at Ichiran Ramen', 'Subway day pass')."),
  place: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional natural-language reference to link this expense to something in the trip — a place ('Sensō-ji', 'the hotel'), or a transit/rental reservation ('the ferry', 'the bus', 'the train', 'the rental car'). Omit to log an unlinked expense (counts toward the budget total but isn't attached).",
    ),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("Date of the expense, YYYY-MM-DD. Defaults to today if omitted."),
};

export const addExpenseDescription = `
Adds a budget expense to a Wanderlog trip. Optionally links the expense to a place so it shows up
on that place in the budget tracker; omit "place" to log a standalone (unlinked) expense.

Use this to give the trip a cost dimension — estimated meal costs, entrance fees, transport
passes, etc. If you link a place, it must already exist in the trip.

Returns confirmation with the expense amount and description.
`.trim();

interface Args {
  trip_key: string;
  amount: number;
  currency?: string | undefined;
  category: string;
  description: string;
  place?: string | undefined;
  date?: string | undefined;
}

export async function addExpense(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("date", args.date);
    const currency = (args.currency ?? configuredCurrency(ctx)).toUpperCase();
    const userId = requireUserId(ctx);
    const expenseDate = args.date ?? new Date().toISOString().slice(0, 10);
    const additions = new Added();
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      let blockId: number | null = null;
      let associatedDate: string | null = null;
      let linkedTo: string | undefined;
      if (args.place) {
        refuseNoName(trip, args.place);
        const resolved = resolvePlaceRef(trip, args.place);
        if (resolved.kind === "ambiguous") {
          const { notes, advice } = retryAdvice(trip, resolved.candidates, args.place, (ref) =>
            resolvePlaceRef(trip, ref),
          );
          const lines = resolved.candidates.map((c, i) => {
            const name = describeBlock(c.block);
            const loc = c.section.date
              ? `day ${c.section.date}`
              : oneLine(c.section.heading || "untitled");
            return `  ${String(i + 1)}. ${name} (${loc})${String(notes[i])}`;
          });
          return {
            response: errorResult(
              `Multiple places match "${args.place}":\n${lines.join("\n")}\n\n${advice ?? "Retry with a more specific reference."}`,
            ),
          };
        }
        if (resolved.kind === "none") {
          throw new WanderlogError(
            `No place matching "${args.place}" found in "${titleText(trip.title)}"`,
            "place_ref_not_found",
            {
              hint: "Add the place to the trip first with wanderlog_add_place, or omit 'place' to log an unlinked expense.",
              followUps: [
                `Call wanderlog_get_trip with trip_key "${args.trip_key}" to see existing places.`,
              ],
            },
          );
        }
        blockId = resolved.match.block.id;
        linkedTo = describeBlock(resolved.match.block);
        associatedDate = resolved.match.section.date;
      }
      const expense: Record<string, unknown> = {
        id: generateBlockId(),
        amount: {
          amount: args.amount,
          currencyCode: currency,
        },
        category: args.category,
        description: args.description,
        date: expenseDate,
        paidByUserId: userId,
        paidByUser: { type: "registered", id: userId },
        splitWith: { type: "individuals", users: [] },
        blockId,
        associatedDate: associatedDate ?? expenseDate,
      };
      const ops: Json0Op[] = [appendOp(trip.itinerary, "budget", "expenses", expense)];
      await additions.submit(entry, submit, ops);
      // Number(null) is 0, which no block has as its id
      const linked = findBlockById(entry.snapshot, Number(blockId)) !== null;
      return { linked, linkedTo, tripTitle: titleText(trip.title) };
    });
    if ("response" in result) return result.response;

    const linkLabel = result.linked ? ` (linked to ${String(result.linkedTo)})` : "";
    // The expense is stored all the same, pointing at nothing
    const unlinked =
      args.place && !result.linked
        ? " The place it was to be linked to was removed at the same moment."
        : "";
    const text = `Added expense: ${currency} ${String(args.amount)} for "${args.description}"${linkLabel} in "${result.tripTitle}".${unlinked}`;
    return additions.reply("the expense", text);
  });
}
