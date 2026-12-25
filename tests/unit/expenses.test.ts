import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { Expense, TripPlan } from "../../src/types.ts";
import {
  findExpenseMatches,
  formatCandidateList,
  formatExpense,
  getExpenses,
} from "../../src/tools/expenses-shared.ts";
import { listExpenses } from "../../src/tools/list-expenses.ts";
import { removeExpense } from "../../src/tools/remove-expense.ts";
import { editExpense } from "../../src/tools/edit-expense.ts";
import { budgetTrip } from "../fixtures/budget-trip.ts";
import { must } from "../support/must.ts";
import {
  failure,
  success,
  toolContext,
  type ContextOptions,
  reply,
} from "../support/tool-context.ts";
import { KEY, lisbonTrip } from "../support/trips.ts";

function fresh(trip: TripPlan): TripPlan {
  return structuredClone(trip);
}

function makeFakeContext(trip: TripPlan): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
  invalidateCount: { value: number };
} {
  const submittedOps: Json0Op[][] = [];
  const invalidateCount = { value: 0 };
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };

  const ctx = {
    pool: {
      get: () => ({
        isSubscribed: true,
        version: 1,
        submit(ops: Json0Op[]) {
          submittedOps.push(ops);
          return Promise.resolve();
        },
      }),
    },
    tripCache: {
      get: () => Promise.resolve(entry.snapshot),
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => {
        invalidateCount.value++;
      },
    },
  } as unknown as AppContext;

  return { ctx, submittedOps, invalidateCount };
}

// ---------------------------------------------------------------------------
// getExpenses / formatExpense
// ---------------------------------------------------------------------------

describe("getExpenses", () => {
  it("returns indexed expenses from the budget", () => {
    const result = getExpenses(fresh(budgetTrip));
    expect(result).toHaveLength(4);
    expect(must(result[0]).index).toBe(0);
    expect(must(result[0]).expense.description).toBe("Lunch at Ichiran Ramen");
  });

  it("returns an empty array when the trip has no budget", () => {
    const trip = fresh(budgetTrip);
    delete (trip.itinerary as { budget?: unknown }).budget;
    expect(getExpenses(trip)).toHaveLength(0);
  });
});

describe("formatExpense", () => {
  it("renders amount, currency, description, category and date", () => {
    const expense = must(fresh(budgetTrip).itinerary.budget?.expenses?.[0]);
    expect(formatExpense(expense)).toBe("USD 12.5 — Lunch at Ichiran Ramen (food, 2026-06-01)");
  });
});

// ---------------------------------------------------------------------------
// findExpenseMatches
// ---------------------------------------------------------------------------

describe("findExpenseMatches", () => {
  it("matches a description substring case-insensitively", () => {
    const matches = findExpenseMatches(fresh(budgetTrip), { description: "SUBWAY" });
    expect(matches).toHaveLength(1);
    expect(must(matches[0]).expense.description).toBe("Subway day pass");
  });

  it("returns no matches for an unknown description", () => {
    expect(findExpenseMatches(fresh(budgetTrip), { description: "nope_nothing" })).toHaveLength(0);
  });

  it("returns multiple matches for a shared substring", () => {
    const matches = findExpenseMatches(fresh(budgetTrip), { description: "ichiran" });
    expect(matches).toHaveLength(2);
  });

  it("narrows duplicates with a date filter", () => {
    const matches = findExpenseMatches(fresh(budgetTrip), {
      description: "ichiran",
      date: "2026-06-02",
    });
    expect(matches).toHaveLength(1);
    expect(must(matches[0]).expense.description).toBe("Dinner at Ichiran Ramen");
  });

  it("narrows duplicates with an amount filter", () => {
    const matches = findExpenseMatches(fresh(budgetTrip), { description: "ichiran", amount: 12.5 });
    expect(matches).toHaveLength(1);
    expect(must(matches[0]).expense.date).toBe("2026-06-01");
  });

  it("narrows duplicates with a case-insensitive currency filter", () => {
    const matches = findExpenseMatches(fresh(budgetTrip), {
      description: "ichiran",
      currency: "jpy",
    });
    expect(matches).toHaveLength(1);
    expect(must(must(matches[0]).expense.amount).currencyCode).toBe("JPY");
  });

  it("matches everything when no description is given", () => {
    expect(findExpenseMatches(fresh(budgetTrip), {})).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// listExpenses
// ---------------------------------------------------------------------------

describe("listExpenses", () => {
  it("lists all expenses with a count header", async () => {
    const { ctx } = makeFakeContext(budgetTrip);
    const result = await listExpenses(ctx, { trip_key: "budgettripkey" });
    expect(result.isError).toBeUndefined();
    const text = must(result.content[0]).text;
    expect(text).toContain("4 expenses");
    expect(text).toContain("Lunch at Ichiran Ramen");
    expect(text).toContain("Museum entry");
  });

  it("applies filters to the listing", async () => {
    const { ctx } = makeFakeContext(budgetTrip);
    const result = await listExpenses(ctx, { trip_key: "budgettripkey", currency: "EUR" });
    const text = must(result.content[0]).text;
    expect(text).toContain("1 expense");
    expect(text).toContain("Museum entry");
    expect(text).not.toContain("Subway");
  });

  it("returns a friendly message when there are no expenses", async () => {
    const trip = fresh(budgetTrip);
    must(trip.itinerary.budget).expenses = [];
    const { ctx } = makeFakeContext(trip);
    const result = await listExpenses(ctx, { trip_key: "budgettripkey" });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("No expenses logged");
  });
});

// ---------------------------------------------------------------------------
// removeExpense
// ---------------------------------------------------------------------------

describe("removeExpense", () => {
  it("returns not-found when nothing matches", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await removeExpense(ctx, {
      trip_key: "budgettripkey",
      description: "nope_nothing",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("not found");
    expect(submittedOps).toHaveLength(0);
  });

  it("returns a candidate list and does not mutate when ambiguous", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await removeExpense(ctx, {
      trip_key: "budgettripkey",
      description: "ichiran",
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("matches 2 expenses");
    expect(must(result.content[0]).text).toContain("Lunch at Ichiran Ramen");
    expect(must(result.content[0]).text).toContain("Dinner at Ichiran Ramen");
    expect(submittedOps).toHaveLength(0);
  });

  it("deletes the matched expense with a JSON0 ld op carrying the full object", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await removeExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
    });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("Removed expense");
    expect(submittedOps).toHaveLength(1);
    const op = must(submittedOps[0])[0] as { p: (string | number)[]; ld: { id: number } };
    expect(op.p).toEqual(["itinerary", "budget", "expenses", 1]);
    expect(op.ld.id).toBe(90002);
  });

  it("disambiguates via a filter, then deletes the right one", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await removeExpense(ctx, {
      trip_key: "budgettripkey",
      description: "ichiran",
      currency: "JPY",
    });
    expect(result.isError).toBeUndefined();
    const op = must(submittedOps[0])[0] as { p: (string | number)[]; ld: { id: number } };
    expect(op.p).toEqual(["itinerary", "budget", "expenses", 2]);
    expect(op.ld.id).toBe(90003);
  });
});

// ---------------------------------------------------------------------------
// editExpense
// ---------------------------------------------------------------------------

describe("editExpense", () => {
  it("rejects when no new_* value is supplied", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await editExpense(ctx, { trip_key: "budgettripkey", description: "subway" });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("Nothing to edit");
    expect(submittedOps).toHaveLength(0);
  });

  it("returns not-found when nothing matches", async () => {
    const { ctx } = makeFakeContext(budgetTrip);
    const result = await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "nope_nothing",
      new_amount: 5,
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("not found");
  });

  it("returns a candidate list and does not mutate when ambiguous", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "ichiran",
      new_amount: 20,
    });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("matches 2 expenses");
    expect(submittedOps).toHaveLength(0);
  });

  it("edits the description with an od+oi op for only that field", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_description: "Metro 72h pass",
    });
    expect(result.isError).toBeUndefined();
    expect(submittedOps).toHaveLength(1);
    expect(submittedOps[0]).toHaveLength(1);
    expect(must(submittedOps[0])[0]).toEqual({
      p: ["itinerary", "budget", "expenses", 1, "description"],
      od: "Subway day pass",
      oi: "Metro 72h pass",
    });
  });

  it("edits amount and currency via the nested amount path", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_amount: 9.5,
      new_currency: "eur",
    });
    expect(result.isError).toBeUndefined();
    const ops = must(submittedOps[0]);
    expect(ops).toContainEqual({
      p: ["itinerary", "budget", "expenses", 1, "amount", "amount"],
      od: 8,
      oi: 9.5,
    });
    // currency normalized to uppercase
    expect(ops).toContainEqual({
      p: ["itinerary", "budget", "expenses", 1, "amount", "currencyCode"],
      od: "USD",
      oi: "EUR",
    });
  });

  it("edits the category", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_category: "carRental",
    });
    expect(must(submittedOps[0])[0]).toEqual({
      p: ["itinerary", "budget", "expenses", 1, "category"],
      od: "publicTransit",
      oi: "carRental",
    });
  });

  it("edits the date, updating both date and associatedDate", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const res = await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_date: "2026-06-09",
    });
    expect(res.isError).toBeUndefined();
    const ops = must(submittedOps[0]);
    expect(ops).toContainEqual({
      p: ["itinerary", "budget", "expenses", 1, "date"],
      od: "2026-06-01",
      oi: "2026-06-09",
    });
    expect(ops).toContainEqual({
      p: ["itinerary", "budget", "expenses", 1, "associatedDate"],
      od: "2026-06-01",
      oi: "2026-06-09",
    });
  });

  it("syncs associatedDate even when the date field already matches (UI shows associatedDate)", async () => {
    const trip = fresh(budgetTrip);
    // Real-world mismatch: date is correct but associatedDate is a day ahead.
    must(trip.itinerary.budget?.expenses?.[1]).associatedDate = "2026-06-02";
    const { ctx, submittedOps } = makeFakeContext(trip);
    const res = await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_date: "2026-06-01", // already the `date` value
    });
    expect(res.isError).toBeUndefined();
    const ops = must(submittedOps[0]);
    expect(ops).toHaveLength(1); // only associatedDate needs changing
    expect(ops[0]).toEqual({
      p: ["itinerary", "budget", "expenses", 1, "associatedDate"],
      od: "2026-06-02",
      oi: "2026-06-01",
    });
  });

  it("only emits ops for fields that actually change", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_amount: 8, // unchanged
      new_currency: "USD", // unchanged
      new_description: "Subway 1-day pass", // changed
    });
    const ops = must(submittedOps[0]);
    expect(ops).toHaveLength(1);
    expect((ops[0] as { p: (string | number)[] }).p).toEqual([
      "itinerary",
      "budget",
      "expenses",
      1,
      "description",
    ]);
  });

  it("returns a no-change message when nothing differs", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const result = await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_amount: 8,
      new_currency: "usd",
    });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("No changes");
    expect(submittedOps).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: the produced ops must apply cleanly via the real applyOp, the
// same path submitOp → tripCache.applyLocalOp uses. Catches bad JSON0 paths
// the fake submit would otherwise mask, and proves unknown fields survive.
// ---------------------------------------------------------------------------

describe("expense ops apply via applyOp", () => {
  it("remove deletes only the matched expense", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    await removeExpense(ctx, { trip_key: "budgettripkey", description: "subway" });
    const next = applyOp(fresh(budgetTrip), must(submittedOps[0]));
    const descriptions = must(next.itinerary.budget?.expenses).map((e) => e.description);
    expect(descriptions).toEqual([
      "Lunch at Ichiran Ramen",
      "Dinner at Ichiran Ramen",
      "Museum entry",
    ]);
  });

  it("edit changes the targeted fields and preserves unknown ones", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    await editExpense(ctx, {
      trip_key: "budgettripkey",
      description: "subway",
      new_amount: 9.5,
      new_currency: "eur",
      new_description: "Metro pass",
      new_category: "carRental",
    });
    const next = applyOp(fresh(budgetTrip), must(submittedOps[0]));
    const edited = must(next.itinerary.budget?.expenses?.[1]);
    expect(edited.description).toBe("Metro pass");
    expect(edited.category).toBe("carRental");
    expect(edited.amount).toEqual({ amount: 9.5, currencyCode: "EUR" });
    // Fields we never touched are still intact.
    expect(edited.id).toBe(90002);
    expect(edited["blockId"]).toBe(50001);
    expect(edited["paidByUserId"]).toBe(3656632);
    expect(edited.associatedDate).toBe("2026-06-01");
  });
});

const DINNER = must(must(lisbonTrip().itinerary.budget).expenses?.[0]);
const EXPENSE = ["itinerary", "budget", "expenses", 0];

function withExpenses(...expenses: Expense[]): TripPlan {
  const trip = lisbonTrip();
  must(trip.itinerary.budget).expenses = expenses;
  return trip;
}

describe("formatExpense with parts missing", () => {
  it.each<[Partial<Expense>, string]>([
    [{}, "? ? — (no description)"],
    [{ description: "   " }, "? ? — (no description)"],
    [{ description: " Tram ", category: "other" }, "? ? — Tram (other)"],
    [{ amount: { amount: 0 }, date: "2026-05-03" }, "? 0 — (no description) (2026-05-03)"],
    [{ amount: { currencyCode: "EUR" } }, "EUR ? — (no description)"],
  ])("labels %j", (expense, label) => {
    expect(formatExpense({ id: 1, ...expense })).toBe(label);
  });
});

describe("formatCandidateList", () => {
  const matches = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      index,
      expense: { id: index, description: `e${String(index + 1)}` },
    }));
  const lines = (count: number) =>
    Array.from({ length: count }, (_, i) => `  ${String(i + 1)}. ? ? — e${String(i + 1)}`);

  it("lists ten and no more, counting the rest", () => {
    expect(formatCandidateList(matches(10))).toBe(lines(10).join("\n"));
    expect(formatCandidateList(matches(12))).toBe([...lines(10), "  (2 more…)"].join("\n"));
  });
});

describe("findExpenseMatches with parts missing", () => {
  const bare = withExpenses({ id: 1 });

  it.each([{ description: "a" }, { currency: "EUR" }, { amount: 1 }, { date: "2026-05-03" }])(
    "does not match a bare expense against %j",
    (filters) => {
      expect(findExpenseMatches(bare, filters)).toEqual([]);
    },
  );

  it("matches a bare expense against no filter", () => {
    expect(findExpenseMatches(bare, {})).toEqual([{ index: 0, expense: { id: 1 } }]);
  });
});

describe("list_expenses reply", () => {
  const list = (filters: object, trip = lisbonTrip()) =>
    listExpenses(toolContext(trip).ctx, { trip_key: KEY, ...filters });
  const taxi = { id: 2, description: "Taxi" };

  it("counts one and several", async () => {
    expect(reply(await list({}))).toEqual(
      success('1 expense in "Lisbon Getaway":\n  1. EUR 30 — Seafood dinner (food, 2026-05-03)'),
    );
    expect(reply(await list({}, withExpenses(DINNER, taxi)))).toEqual(
      success(
        '2 expenses in "Lisbon Getaway":\n  1. EUR 30 — Seafood dinner (food, 2026-05-03)\n  2. ? ? — Taxi',
      ),
    );
  });

  it.each([{ description: "bus" }, { date: "2026-05-04" }, { currency: "USD" }, { amount: 31 }])(
    "says nothing matches %j",
    async (filters) => {
      expect(reply(await list(filters))).toEqual(
        success('No expenses match those filters in "Lisbon Getaway".'),
      );
    },
  );

  it("points at add_expense for an empty budget", async () => {
    expect(reply(await list({}, withExpenses()))).toEqual(
      success('No expenses logged in "Lisbon Getaway" yet. Add one with wanderlog_add_expense.'),
    );
  });
});

describe("remove_expense reply", () => {
  const remove = (args: object, trip = lisbonTrip(), options: ContextOptions = {}) => {
    const made = toolContext(trip, options);
    const result = removeExpense(made.ctx, { trip_key: KEY, description: "seafood", ...args });
    return { result, sent: made.submitted };
  };

  it("names what it removed", async () => {
    const { result, sent } = remove({});

    expect(reply(await result)).toEqual(
      success('Removed expense EUR 30 — Seafood dinner (food, 2026-05-03) from "Lisbon Getaway".'),
    );
    expect(sent).toStrictEqual([[{ p: EXPENSE, ld: DINNER }]]);
  });

  it("lists the candidates and how to choose", async () => {
    const { result, sent } = remove({}, withExpenses(DINNER, { id: 2, description: "Seafood" }));

    expect(reply(await result)).toEqual(
      failure(
        '"seafood" matches 2 expenses:\n  1. EUR 30 — Seafood dinner (food, 2026-05-03)\n  2. ? ? — Seafood\n\nRe-call with a more specific description, or add a date / amount / currency filter to pick one. Some of these read too much alike to be picked here: change those on wanderlog.com.',
      ),
    );
    expect(sent).toEqual([]);
  });

  it.each([{ date: "2026-05-04" }, { amount: 31 }, { currency: "usd" }])(
    "honours the filter %j",
    async (filter) => {
      const { result, sent } = remove(filter);

      expect(reply(await result)).toEqual(failure("Expense 'seafood' not found"));
      expect(sent).toEqual([]);
    },
  );

  it("does not claim success while the expense is still there", async () => {
    const { result } = remove({}, lisbonTrip(), { apply: (trip) => trip });

    expect(reply(await result)).toEqual(failure("Removed expense is still present"));
  });

  it.each<[string, (trip: TripPlan) => void]>([
    ["budget", (trip) => delete trip.itinerary.budget],
    ["list of expenses", (trip) => delete must(trip.itinerary.budget).expenses],
  ])("succeeds when the %s is gone afterwards", async (_name, change) => {
    const { result } = remove({}, lisbonTrip(), {
      apply: (trip) => {
        const next = structuredClone(trip);
        change(next);
        return next;
      },
    });

    expect((await result).isError).toBeUndefined();
  });
});

describe("edit_expense: what is sent and said", () => {
  type Edit = Partial<Parameters<typeof editExpense>[1]>;
  const edit = async (args: Edit, trip = lisbonTrip(), options: ContextOptions = {}) => {
    const made = toolContext(trip, options);
    const result = await editExpense(made.ctx, { trip_key: KEY, description: "seafood", ...args });
    return { result, sent: made.submitted };
  };
  const updated = (changes: string) =>
    success(
      `Updated expense EUR 30 — Seafood dinner (food, 2026-05-03) in "Lisbon Getaway": ${changes}.`,
    );

  it.each<[Edit, object[], string]>([
    [
      { new_description: "Fish" },
      [{ p: [...EXPENSE, "description"], od: "Seafood dinner", oi: "Fish" }],
      'description → "Fish"',
    ],
    [
      { new_category: "drinks" },
      [{ p: [...EXPENSE, "category"], od: "food", oi: "drinks" }],
      "category → drinks",
    ],
    [{ new_amount: 45 }, [{ p: [...EXPENSE, "amount", "amount"], od: 30, oi: 45 }], "amount → 45"],
    [
      { new_currency: "usd" },
      [{ p: [...EXPENSE, "amount", "currencyCode"], od: "EUR", oi: "USD" }],
      "currency → USD",
    ],
    [
      { new_date: "2026-05-04" },
      [
        { p: [...EXPENSE, "date"], od: "2026-05-03", oi: "2026-05-04" },
        { p: [...EXPENSE, "associatedDate"], od: "2026-05-03", oi: "2026-05-04" },
      ],
      "date → 2026-05-04",
    ],
    [
      { new_description: "Fish", new_amount: 45 },
      [
        { p: [...EXPENSE, "description"], od: "Seafood dinner", oi: "Fish" },
        { p: [...EXPENSE, "amount", "amount"], od: 30, oi: 45 },
      ],
      'description → "Fish", amount → 45',
    ],
  ])("sends only what %j changes", async (args, ops, changes) => {
    const { result, sent } = await edit(args);

    expect(reply(result)).toEqual(updated(changes));
    expect(sent).toStrictEqual([ops]);
  });

  it.each<Edit>([
    { new_description: "Seafood dinner" },
    { new_category: "food" },
    { new_amount: 30 },
    { new_currency: "eur" },
    { new_date: "2026-05-03" },
  ])("sends nothing when %j is already so", async (args) => {
    const { result, sent } = await edit(args);

    expect(reply(result)).toEqual(
      success("No changes — EUR 30 — Seafood dinner (food, 2026-05-03) already has those values."),
    );
    expect(sent).toEqual([]);
  });

  it("does not mention a date that stays as it was", async () => {
    const { result } = await edit({ new_description: "Fish", new_date: "2026-05-03" });

    expect(reply(result)).toEqual(updated('description → "Fish"'));
  });

  it.each<[string, Partial<Expense>, object]>([
    [
      "only the day it is shown under",
      { date: "2026-05-04" },
      { p: [...EXPENSE, "associatedDate"], od: "2026-05-03", oi: "2026-05-04" },
    ],
    [
      "only its own date",
      { associatedDate: "2026-05-04" },
      { p: [...EXPENSE, "date"], od: "2026-05-03", oi: "2026-05-04" },
    ],
  ])("moves %s when the other already matches", async (_name, stored, op) => {
    const { result, sent } = await edit(
      { new_date: "2026-05-04" },
      withExpenses({ ...DINNER, ...stored }),
    );

    expect(reply(result).text).toMatch(/: date → 2026-05-04\.$/);
    expect(sent).toStrictEqual([[op]]);
  });

  it("inserts the fields an expense lacks", async () => {
    const trip = withExpenses({ id: 9, description: "Seafood", amount: {} });

    const { sent } = await edit(
      { new_category: "food", new_amount: 5, new_currency: "usd", new_date: "2026-05-04" },
      trip,
    );

    expect(sent).toStrictEqual([
      [
        { p: [...EXPENSE, "category"], oi: "food" },
        { p: [...EXPENSE, "amount", "amount"], oi: 5 },
        { p: [...EXPENSE, "amount", "currencyCode"], oi: "USD" },
        { p: [...EXPENSE, "date"], oi: "2026-05-04" },
        { p: [...EXPENSE, "associatedDate"], oi: "2026-05-04" },
      ],
    ]);
  });

  it("renames an expense that has no amount", async () => {
    const { result } = await edit(
      { new_description: "Fish" },
      withExpenses({ id: 9, description: "Seafood" }),
    );

    expect(reply(result)).toEqual(
      success('Updated expense ? ? — Seafood in "Lisbon Getaway": description → "Fish".'),
    );
  });

  it("gives an amount-less expense a whole amount", async () => {
    const { result, sent } = await edit(
      { new_amount: 5, new_currency: "usd" },
      withExpenses({ id: 9, description: "Seafood" }),
    );

    expect(reply(result)).toEqual(
      success('Updated expense ? ? — Seafood in "Lisbon Getaway": amount → USD 5.'),
    );
    expect(sent).toStrictEqual([
      [{ p: expect.any(Array) as unknown, oi: { amount: 5, currencyCode: "USD" } }],
    ]);
  });

  it.each<Edit>([{ new_amount: 5 }, { new_currency: "usd" }])(
    "does not guess the other half of an amount from %j",
    async (args) => {
      const { result, sent } = await edit(args, withExpenses({ id: 9, description: "Seafood" }));

      expect(reply(result)).toEqual(
        failure(
          "This expense has no amount yet, so pass both new_amount and new_currency. Nothing was changed.",
        ),
      );
      expect(sent).toEqual([]);
    },
  );

  it.each<Edit>([{ date: "2026-05-04" }, { amount: 31 }, { currency: "usd" }])(
    "honours the filter %j",
    async (filter) => {
      const { result, sent } = await edit({ ...filter, new_amount: 1 });

      expect(reply(result)).toEqual(failure("Expense 'seafood' not found"));
      expect(sent).toEqual([]);
    },
  );

  it("lists the candidates and how to choose", async () => {
    const { result, sent } = await edit(
      { new_amount: 1 },
      withExpenses(DINNER, { id: 2, description: "Seafood" }),
    );

    expect(reply(result)).toEqual(
      failure(
        '"seafood" matches 2 expenses:\n  1. EUR 30 — Seafood dinner (food, 2026-05-03)\n  2. ? ? — Seafood\n\nRe-call with a more specific description, or add a date / amount / currency filter to pick one. Some of these read too much alike to be picked here: change those on wanderlog.com.',
      ),
    );
    expect(sent).toEqual([]);
  });

  it("asks for something to change", async () => {
    const { result } = await edit({});

    expect(reply(result)).toEqual(
      failure(
        "Nothing to edit — supply at least one of new_description, new_amount, new_currency, new_category, or new_date.",
      ),
    );
  });
});
