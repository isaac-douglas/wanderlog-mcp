import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { Expense, TripPlan } from "../../src/types.ts";
import { addExpense } from "../../src/tools/add-expense.ts";
import { budgetTrip } from "../fixtures/budget-trip.ts";
import { must } from "../support/must.ts";
import {
  failure,
  success,
  toolContext,
  type ContextOptions,
  reply,
} from "../support/tool-context.ts";
import { anyId, blocksOf, KEY, lisbonTrip, placeBlock, S } from "../support/trips.ts";

function makeFakeContext(trip: TripPlan): { ctx: AppContext; submittedOps: Json0Op[][] } {
  const submittedOps: Json0Op[][] = [];
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };
  const ctx = {
    userId: 555,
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
      getEntry: () => Promise.resolve(entry),
      get: () => Promise.resolve(entry.snapshot),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;
  return { ctx, submittedOps };
}

const liOf = (ops: Json0Op[][]) => must(ops[0])[0] as { p: (string | number)[]; li: Expense };

describe("addExpense — unlinked (no place)", () => {
  it("adds an expense with blockId null and no place in the message", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const res = await addExpense(ctx, {
      trip_key: "budgettripkey",
      amount: 20,
      currency: "usd",
      category: "food",
      description: "Snack",
    });
    expect(res.isError).toBeUndefined();
    expect(must(res.content[0]).text).toContain('Added expense: USD 20 for "Snack"');
    expect(must(res.content[0]).text).not.toContain("linked to");

    const op = liOf(submittedOps);
    // inserted at the end of the existing 4 expenses
    expect(op.p).toEqual(["itinerary", "budget", "expenses", 4]);
    expect(op.li["blockId"]).toBeNull();
    expect(op.li.amount).toEqual({ amount: 20, currencyCode: "USD" });
    expect(op.li.category).toBe("food");
  });
});

describe("addExpense — linked (place given)", () => {
  it("links to the resolved place and reports it", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const res = await addExpense(ctx, {
      trip_key: "budgettripkey",
      amount: 9,
      currency: "usd",
      category: "sightseeing",
      description: "Temple entry",
      place: "Sensō-ji",
    });
    expect(res.isError).toBeUndefined();
    expect(must(res.content[0]).text).toContain("linked to Sensō-ji");
    const op = liOf(submittedOps);
    expect(op.li["blockId"]).toBe(50001); // the Sensō-ji place block id in the fixture
  });

  it("errors when the place reference matches nothing", async () => {
    const { ctx, submittedOps } = makeFakeContext(budgetTrip);
    const res = await addExpense(ctx, {
      trip_key: "budgettripkey",
      amount: 9,
      currency: "usd",
      category: "other",
      description: "Mystery",
      place: "no_such_place_xyz",
    });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("No place matching");
    expect(submittedOps).toHaveLength(0);
  });
});

const EXPENSE = {
  trip_key: KEY,
  amount: 12.5,
  currency: "eur",
  category: "food",
  description: "Lunch",
};

const add = async (args: object = {}, trip = lisbonTrip(), options: ContextOptions = {}) => {
  const made = toolContext(trip, options);
  const result = await addExpense(made.ctx, { ...EXPENSE, ...args });
  return { result, sent: made.submitted };
};

const written = (extra: object) => ({
  id: anyId,
  amount: { amount: 12.5, currencyCode: "EUR" },
  category: "food",
  description: "Lunch",
  paidByUserId: 4242,
  paidByUser: { type: "registered", id: 4242 },
  splitWith: { type: "individuals", users: [] },
  ...extra,
});

const added = (link = "") =>
  success(`Added expense: EUR 12.5 for "Lunch"${link} in "Lisbon Getaway".`);
const at = (index: number) => ["itinerary", "budget", "expenses", index];

describe("addExpense: what is sent and said", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("dates an unlinked expense today", async () => {
    vi.useFakeTimers({ now: new Date("2027-03-09T23:59:59Z"), toFake: ["Date"] });

    const { result, sent } = await add();

    expect(reply(result)).toEqual(added());
    expect(sent).toStrictEqual([
      [
        {
          p: at(1),
          li: written({ date: "2027-03-09", associatedDate: "2027-03-09", blockId: null }),
        },
      ],
    ]);
  });

  it.each<[string, number, string]>([
    ["Belem Tower", 211, "2026-05-03"],
    // Not scheduled on a day, so it is grouped under the date it was paid
    ["Castle", 131, "2026-05-06"],
  ])("links %s", async (place, blockId, associatedDate) => {
    const { result, sent } = await add({ place, date: "2026-05-06" });

    expect(reply(result)).toEqual(added(` (linked to ${place})`));
    expect(sent).toStrictEqual([
      [{ p: at(1), li: written({ date: "2026-05-06", associatedDate, blockId }) }],
    ]);
  });

  it("says where each candidate of an ambiguous place is", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.places).splice(0, 2, placeBlock(1, "Museum One"));
    blocksOf(trip, S.food).push(placeBlock(2, "Museum Two"));
    blocksOf(trip, S.day2).push(placeBlock(3, "Museum Three"));
    must(trip.itinerary.sections[S.food]).heading = "";

    const { result, sent } = await add({ place: "Museum" }, trip);

    expect(reply(result)).toEqual(
      failure(
        'Multiple places match "Museum":\n  1. Museum One (Places to visit)\n  2. Museum Two (untitled)\n  3. Museum Three (day 2026-05-04)\n\nRetry with a more specific reference.',
      ),
    );
    expect(sent).toEqual([]);
  });

  it("says how to go on when no place matches", async () => {
    const { result, sent } = await add({ place: "Louvre" });

    expect(reply(result)).toEqual(
      failure(
        `No place matching "Louvre" found in "Lisbon Getaway"\n\nIt may be in the trip under another spelling: read the names with wanderlog_get_trip and call again with one of them. Or omit 'place' to log an unlinked expense.\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "${KEY}" to see existing places.`,
      ),
    );
    expect(sent).toEqual([]);
  });

  it("needs a signed-in user", async () => {
    const { result, sent } = await add({}, lisbonTrip(), { signedIn: false });

    expect(reply(result)).toEqual(failure("User ID not available — auth probe has not completed"));
    expect(sent).toEqual([]);
  });
});

describe("addExpense: the currency when none is given", () => {
  const unpriced = async (defaultCurrency: string | undefined) => {
    const made = toolContext(lisbonTrip());
    Object.assign(made.ctx, { config: { ...made.ctx.config, defaultCurrency } });
    const result = await addExpense(made.ctx, { ...EXPENSE, currency: undefined });
    return { result: reply(result), sent: made.submitted };
  };

  it.each([
    ["is the configured one", "thb", "THB"],
    ["ignores stray space around it", " JPY ", "JPY"],
    ["is USD when none is configured", undefined, "USD"],
    ["is USD when the setting is empty", "", "USD"],
  ])("%s", async (_name, configured, code) => {
    const { result, sent } = await unpriced(configured);

    expect(result).toEqual(success(`Added expense: ${code} 12.5 for "Lunch" in "Lisbon Getaway".`));
    const [op] = must(sent[0]) as { li: Expense }[];
    expect(must(op).li.amount).toEqual({ amount: 12.5, currencyCode: code });
  });

  it.each(["rupees", "US", "U$D", "XUSD"])("refuses a setting of %j", async (configured) => {
    const { result, sent } = await unpriced(configured);

    expect(result).toEqual(
      failure(
        `WANDERLOG_DEFAULT_CURRENCY is "${configured}", which is not a three-letter currency code\n\nPass currency, or correct that setting.`,
      ),
    );
    expect(sent).toEqual([]);
  });
});
