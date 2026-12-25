import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogNotFoundError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { Expense } from "../types.js";
import {
  findExpenseMatches,
  formatCandidateList,
  formatExpense,
  cannotPickExpense,
} from "./expenses-shared.js";
import { submitOp, requireDate } from "./shared.js";
import { errorResult, runTool, textResult, type ToolResult } from "./tool-result.js";
import { defined, titleText } from "../guards.js";

export const editExpenseInputSchema = {
  trip_key: z.string().min(1).describe("The trip whose expense to edit."),
  description: z
    .string()
    .min(1)
    .describe("Case-insensitive substring matching the description of the expense to edit."),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("Optional exact date filter to disambiguate which expense to edit."),
  amount: z
    .number()
    .positive()
    .optional()
    .describe("Optional exact amount filter to disambiguate which expense to edit."),
  currency: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe("Optional ISO 4217 currency filter to disambiguate which expense to edit."),
  new_description: z
    .string()
    .min(1)
    .optional()
    .describe("New description text. Omit to leave unchanged."),
  new_amount: z
    .number()
    .positive()
    .optional()
    .describe("New cost amount (e.g. 50, 12.50). Omit to leave unchanged."),
  new_currency: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe(
      "New ISO 4217 currency code (e.g. 'EUR'). Normalized to uppercase. Omit to leave unchanged.",
    ),
  new_category: z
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
    .optional()
    .describe("New expense category. Omit to leave unchanged."),
  new_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe(
      "New date for the expense, YYYY-MM-DD. Updates both the expense date and the budget day it's grouped under (Wanderlog's budget list displays this date). Omit to leave unchanged.",
    ),
};

export const editExpenseDescription = `
Edits an existing budget expense on a Wanderlog trip. Find the expense by a case-insensitive
substring of its description, then change any of: description, amount, currency, category, date.

If none match, an error is returned. If several match, a numbered list is returned and nothing is
changed — narrow with a more specific description or a date / amount / currency filter. Only the
fields you supply via new_* are modified; all other fields on the expense are preserved.
`.trim();

interface Args {
  trip_key: string;
  description: string;
  date?: string | undefined;
  amount?: number | undefined;
  currency?: string | undefined;
  new_description?: string | undefined;
  new_amount?: number | undefined;
  new_currency?: string | undefined;
  new_category?: string | undefined;
  new_date?: string | undefined;
}

/** od+oi replacement for an existing key; oi-only insert when the key is absent. */
function replaceField(path: (string | number)[], oldValue: unknown, newValue: unknown): Json0Op {
  return oldValue === undefined
    ? { p: path, oi: newValue }
    : { p: path, od: oldValue, oi: newValue };
}

function buildEditOps(
  expense: Expense,
  index: number,
  args: Args,
): { ops: Json0Op[]; changes: string[] } {
  const base = ["itinerary", "budget", "expenses", index];
  const ops: Json0Op[] = [];
  const changes: string[] = [];

  if (args.new_description !== undefined && args.new_description !== expense.description) {
    ops.push(replaceField([...base, "description"], expense.description, args.new_description));
    changes.push(`description → "${args.new_description}"`);
  }

  if (args.new_category !== undefined && args.new_category !== expense.category) {
    ops.push(replaceField([...base, "category"], expense.category, args.new_category));
    changes.push(`category → ${args.new_category}`);
  }

  const stored = expense.amount;
  if (stored) {
    if (args.new_amount !== undefined && args.new_amount !== stored.amount) {
      ops.push(replaceField([...base, "amount", "amount"], stored.amount, args.new_amount));
      changes.push(`amount → ${String(args.new_amount)}`);
    }

    if (args.new_currency !== undefined) {
      const normalized = args.new_currency.toUpperCase();
      if (normalized !== stored.currencyCode) {
        ops.push(
          replaceField([...base, "amount", "currencyCode"], stored.currencyCode, normalized),
        );
        changes.push(`currency → ${normalized}`);
      }
    }
  } else if (args.new_amount !== undefined || args.new_currency !== undefined) {
    if (args.new_amount === undefined || args.new_currency === undefined) {
      throw new WanderlogValidationError(
        "This expense has no amount yet, so pass both new_amount and new_currency. Nothing was changed.",
      );
    }
    const amount = { amount: args.new_amount, currencyCode: args.new_currency.toUpperCase() };
    ops.push(replaceField([...base, "amount"], expense.amount, amount));
    changes.push(`amount → ${amount.currencyCode} ${String(amount.amount)}`);
  }

  if (args.new_date !== undefined) {
    // Wanderlog's budget list displays `associatedDate` (the trip day the
    // expense is grouped under), not `date`, so keep both in sync.
    const dateChanged = args.new_date !== expense.date;
    const assocChanged = args.new_date !== expense.associatedDate;
    if (dateChanged) {
      ops.push(replaceField([...base, "date"], expense.date, args.new_date));
    }
    if (assocChanged) {
      ops.push(replaceField([...base, "associatedDate"], expense.associatedDate, args.new_date));
    }
    if (dateChanged || assocChanged) {
      changes.push(`date → ${args.new_date}`);
    }
  }

  return { ops, changes };
}

export async function editExpense(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    requireDate("date", args.date);
    requireDate("new_date", args.new_date);
    const hasNewValue =
      args.new_description !== undefined ||
      args.new_amount !== undefined ||
      args.new_currency !== undefined ||
      args.new_category !== undefined ||
      args.new_date !== undefined;
    if (!hasNewValue) {
      throw new WanderlogValidationError(
        "Nothing to edit — supply at least one of new_description, new_amount, new_currency, new_category, or new_date.",
      );
    }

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
      const { ops, changes } = buildEditOps(expense, index, args);
      if (ops.length === 0) {
        return {
          response: textResult(`No changes — ${formatExpense(expense)} already has those values.`),
        };
      }
      await submit(ops);
      return { changes, expense, tripTitle: titleText(trip.title) };
    });
    if ("response" in result) return result.response;

    return textResult(
      `Updated expense ${formatExpense(result.expense)} in "${result.tripTitle}": ${result.changes.join(", ")}.`,
    );
  });
}
