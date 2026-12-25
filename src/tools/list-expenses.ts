import { z } from "zod";
import type { AppContext } from "../context.js";
import { findExpenseMatches, formatExpense } from "./expenses-shared.js";
import { requireDate } from "./shared.js";
import { runTool, textResult, type ToolResult } from "./tool-result.js";
import { titleText } from "../guards.js";

export const listExpensesInputSchema = {
  trip_key: z.string().min(1).describe("The trip whose expenses to list."),
  description: z
    .string()
    .min(1)
    .optional()
    .describe("Optional case-insensitive substring to filter by expense description."),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("Optional exact date filter, YYYY-MM-DD."),
  amount: z
    .number()
    .positive()
    .optional()
    .describe("Optional exact amount filter (e.g. 50, 12.50)."),
  currency: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe("Optional ISO 4217 currency filter (e.g. 'USD'). Case-insensitive."),
};

export const listExpensesDescription = `
Lists budget expenses on a Wanderlog trip, newest entries last.

Each line shows the amount, currency, description, category, and date. Use the optional
description / date / amount / currency filters to narrow the list — handy for finding the exact
expense to pass to wanderlog_remove_expense or wanderlog_edit_expense when several are similar.

Returns a friendly message when the trip has no matching expenses.
`.trim();

interface Args {
  trip_key: string;
  description?: string | undefined;
  date?: string | undefined;
  amount?: number | undefined;
  currency?: string | undefined;
}

export async function listExpenses(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("date", args.date);
    const trip = await ctx.tripCache.get(args.trip_key);
    const matches = findExpenseMatches(trip, {
      description: args.description,
      date: args.date,
      amount: args.amount,
      currency: args.currency,
    });

    if (matches.length === 0) {
      const filtered =
        [args.description, args.date, args.currency].some(Boolean) || args.amount !== undefined;
      const text = filtered
        ? `No expenses match those filters in "${titleText(trip.title)}".`
        : `No expenses logged in "${titleText(trip.title)}" yet. Add one with wanderlog_add_expense.`;
      return textResult(text);
    }

    const lines = matches
      .map((m, i) => `  ${String(i + 1)}. ${formatExpense(m.expense)}`)
      .join("\n");
    const noun = matches.length === 1 ? "expense" : "expenses";
    return textResult(`${String(matches.length)} ${noun} in "${titleText(trip.title)}":\n${lines}`);
  });
}
