import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogNotFoundError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import {
  findExpenseMatches,
  formatCandidateList,
  formatExpense,
  cannotPickExpense,
} from "./expenses-shared.js";
import { submitOp, requireDate } from "./shared.js";
import { errorResult, runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined, titleText } from "../guards.js";

export const removeExpenseInputSchema = {
  trip_key: z.string().min(1).describe("The trip to remove the expense from."),
  description: z
    .string()
    .min(1)
    .describe("Case-insensitive substring matching the expense description to remove."),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("Optional exact date filter to disambiguate duplicates, YYYY-MM-DD."),
  amount: z
    .number()
    .positive()
    .optional()
    .describe("Optional exact amount filter to disambiguate duplicates."),
  currency: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe("Optional ISO 4217 currency filter to disambiguate duplicates. Case-insensitive."),
};

export const removeExpenseDescription = `
Removes a budget expense from a Wanderlog trip by matching a substring of its description.

The match is case-insensitive. If exactly one expense matches, it is deleted. If none match, an
error is returned. If several match, a numbered list is returned and nothing is deleted — re-call
with a more specific description or add a date / amount / currency filter to pick one.
`.trim();

interface Args {
  trip_key: string;
  description: string;
  date?: string | undefined;
  amount?: number | undefined;
  currency?: string | undefined;
}

export async function removeExpense(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("date", args.date);
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const matches = findExpenseMatches(trip, {
        description: args.description,
        date: args.date,
        amount: args.amount,
        currency: args.currency,
      });
      if (matches.length === 0) {
        throw new WanderlogNotFoundError("Expense", args.description);
      }
      if (matches.length > 1) {
        return {
          response: errorResult(
            `"${args.description}" matches ${String(matches.length)} expenses:\n${formatCandidateList(matches)}\n\nRe-call with a more specific description, or add a date / amount / currency filter to pick one.${cannotPickExpense(matches)}`,
          ),
        };
      }
      const { index, expense } = defined(matches[0]);
      const expenseId = expense.id;
      const ops: Json0Op[] = [{ p: ["itinerary", "budget", "expenses", index], ld: expense }];
      await submit(ops);
      if (entry.snapshot.itinerary.budget?.expenses?.some((item) => item.id === expenseId)) {
        throw new WanderlogError("Removed expense is still present", "stale_target");
      }
      return { expense, tripTitle: titleText(trip.title) };
    });
    if ("response" in result) return result.response;

    return textResult(
      `Removed expense ${formatExpense(result.expense)} from "${result.tripTitle}".`,
    );
  });
}
