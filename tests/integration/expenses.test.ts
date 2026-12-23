import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { addExpense } from "../../src/tools/add-expense.ts";
import { listExpenses } from "../../src/tools/list-expenses.ts";
import { editExpense } from "../../src/tools/edit-expense.ts";
import { removeExpense } from "../../src/tools/remove-expense.ts";
import type { Expense, TripPlan } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";
import { readBack } from "../support/read-back.ts";

/**
 * Live round-trip for the budget-expense tools against the real Wanderlog API.
 * Creates a throwaway trip, adds an UNLINKED expense (no place required), then
 * lists / edits / removes it — re-reading the server via REST between steps for
 * authoritative assertions.
 */
describe("Expense tools (live round-trip)", () => {
  let session: LiveSession | undefined;
  let ctx: AppContext;
  let tripKey: string | undefined;

  const expenseByDesc = (trip: TripPlan, desc: string): Expense | undefined =>
    (trip.itinerary.budget?.expenses ?? []).find((e) => e.description === desc);

  beforeAll(async () => {
    session = await openLiveSession();
    ctx = session.ctx;
    tripKey = await session.createTrip({
      label: "expenses",
      destination: "Tokyo",
      start: "2099-02-01",
      end: "2099-02-03",
    });
  });

  afterAll(async () => {
    await session?.close();
  });

  it("add_expense adds an UNLINKED expense (no place required)", async () => {
    expect(tripKey).toBeDefined();
    const res = await addExpense(ctx, {
      trip_key: must(tripKey),
      amount: 42.5,
      currency: "usd",
      category: "food",
      description: "Ramen lunch",
    });
    if (res.isError) throw new Error(`add_expense failed: ${must(res.content[0]).text}`);
    expect(must(res.content[0]).text).not.toContain("linked to");

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const e = expenseByDesc(trip, "Ramen lunch");
        expect(e).toBeDefined();
        expect(must(e)["blockId"]).toBeNull();
        expect(must(e).amount).toEqual({ amount: 42.5, currencyCode: "USD" });
        expect(must(e).category).toBe("food");
      },
    );
  }, 30_000);

  it("list_expenses shows the expense", async () => {
    expect(tripKey).toBeDefined();
    const res = await listExpenses(ctx, { trip_key: must(tripKey) });
    expect(res.isError).not.toBe(true);
    expect(must(res.content[0]).text).toContain("Ramen lunch");
    expect(must(res.content[0]).text).toContain("USD 42.5");
  }, 15_000);

  it("edit_expense changes amount, currency, category, description (server-confirmed)", async () => {
    expect(tripKey).toBeDefined();
    const res = await editExpense(ctx, {
      trip_key: must(tripKey),
      description: "Ramen lunch",
      new_amount: 50,
      new_currency: "jpy",
      new_category: "drinks",
      new_description: "Ramen + beer",
      new_date: "2099-02-02",
    });
    if (res.isError) throw new Error(`edit_expense failed: ${must(res.content[0]).text}`);

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        const e = expenseByDesc(trip, "Ramen + beer");
        expect(e).toBeDefined();
        expect(must(e).amount).toEqual({ amount: 50, currencyCode: "JPY" }); // currency uppercased
        expect(must(e).category).toBe("drinks");
        // new_date updates BOTH fields — the budget UI displays associatedDate.
        expect(must(e).date).toBe("2099-02-02");
        expect(must(e).associatedDate).toBe("2099-02-02");
        // Unknown fields we never touched must survive the edit.
        expect(must(e)["paidByUser"]).toBeDefined();
        expect(must(e)["splitWith"]).toBeDefined();
        expect("blockId" in must(e)).toBe(true);
      },
    );
  }, 30_000);

  it("edit_expense returns not-found for a non-matching description", async () => {
    expect(tripKey).toBeDefined();
    const res = await editExpense(ctx, {
      trip_key: must(tripKey),
      description: "no_such_expense_xyz",
      new_amount: 1,
    });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text.toLowerCase()).toContain("not found");
  }, 15_000);

  it("remove_expense deletes the expense", async () => {
    expect(tripKey).toBeDefined();
    const res = await removeExpense(ctx, { trip_key: must(tripKey), description: "Ramen + beer" });
    if (res.isError) throw new Error(`remove_expense failed: ${must(res.content[0]).text}`);

    await readBack(
      () => ctx.rest.getTrip(must(tripKey)),
      (trip) => {
        expect(expenseByDesc(trip, "Ramen + beer")).toBeUndefined();
      },
    );
  }, 30_000);
});
