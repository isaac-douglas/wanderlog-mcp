import type { Expense, TripPlan } from "../types.js";
import { nonEmpty, oneLine, holding, cannotPick, defined } from "../guards.js";

/** A located expense: the live array index plus the expense object itself. */
export interface ExpenseMatch {
  index: number;
  expense: Expense;
}

/** Filters used to narrow expense matches. All are optional except via the caller. */
export interface ExpenseFilters {
  description?: string | undefined;
  date?: string | undefined;
  amount?: number | undefined;
  currency?: string | undefined;
}

/**
 * Reads `trip.itinerary.budget.expenses`, pairing each expense with its array
 * index so callers can build JSON0 list paths. Returns an empty array when the
 * trip has no budget yet.
 */
export function getExpenses(trip: TripPlan): ExpenseMatch[] {
  const expenses = trip.itinerary.budget?.expenses ?? [];
  return expenses.map((expense, index) => ({ index, expense }));
}

/**
 * Finds expenses matching a case-insensitive description substring, optionally
 * narrowed by exact date, amount, and (case-insensitive) currency filters used
 * to disambiguate duplicates. An empty/omitted description matches every
 * expense, so `list_expenses` can call with filters alone.
 */
export function findExpenseMatches(trip: TripPlan, filters: ExpenseFilters): ExpenseMatch[] {
  const description = filters.description?.toLowerCase();
  const currency = filters.currency?.toUpperCase();

  const rest = getExpenses(trip).filter(({ expense }) => {
    if (filters.date && expense.date !== filters.date) return false;
    if (filters.amount !== undefined && expense.amount?.amount !== filters.amount) {
      return false;
    }
    if (currency && (expense.amount?.currencyCode ?? "").toUpperCase() !== currency) {
      return false;
    }
    return true;
  });
  if (!description) return rest;
  return holding(rest, description, ({ expense }) => (expense.description ?? "").toLowerCase());
}

/**
 * Renders matched expenses as a numbered list for an ambiguity prompt, capped
 * at `limit` with a "(N more…)" suffix so a huge budget doesn't flood the LLM.
 */
export function formatCandidateList(matches: ExpenseMatch[], limit = 10): string {
  const lines = matches
    .slice(0, limit)
    .map((m, i) => `  ${String(i + 1)}. ${formatExpense(m.expense)}`)
    .join("\n");
  const suffix = matches.length > limit ? `\n  (${String(matches.length - limit)} more…)` : "";
  return `${lines}${suffix}`;
}

/** One-line human label, e.g. `USD 12.50 — Lunch at Ichiran Ramen (food, 2026-05-04)`. */
export function formatExpense(expense: Expense): string {
  const currency = expense.amount?.currencyCode ?? "?";
  const amount = expense.amount?.amount ?? "?";
  const description = nonEmpty(oneLine(expense.description ?? "")) ?? "(no description)";
  const meta = [expense.category, expense.date].filter(Boolean).join(", ");
  const suffix = meta ? ` (${meta})` : "";
  return `${currency} ${String(amount)} — ${description}${suffix}`;
}

/** What to add to a list of expenses of which one cannot be picked by any filter. */
export function cannotPickExpense(matches: ExpenseMatch[]): string {
  const filters = ({ expense }: ExpenseMatch) => [
    expense.date,
    expense.amount?.amount,
    expense.amount?.currencyCode,
  ];
  return cannotPick(
    matches,
    ({ expense }) => defined(expense.description).toLowerCase(),
    (wanted, other) => {
      const others = filters(other);
      return filters(wanted).some((value, i) => Boolean(value) && value !== others[i]);
    },
  );
}
