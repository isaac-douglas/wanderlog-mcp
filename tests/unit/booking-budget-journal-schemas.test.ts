import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as carRental from "../../src/tools/add-car-rental.ts";
import * as addExpense from "../../src/tools/add-expense.ts";
import * as addFlight from "../../src/tools/add-flight.ts";
import * as addHotel from "../../src/tools/add-hotel.ts";
import * as addJournal from "../../src/tools/add-journal.ts";
import * as addTransit from "../../src/tools/add-transit.ts";
import * as editExpense from "../../src/tools/edit-expense.ts";
import * as editFlight from "../../src/tools/edit-flight.ts";
import * as editJournal from "../../src/tools/edit-journal.ts";
import * as listExpenses from "../../src/tools/list-expenses.ts";
import * as listJournal from "../../src/tools/list-journal.ts";
import * as removeExpense from "../../src/tools/remove-expense.ts";
import * as removeJournal from "../../src/tools/remove-journal.ts";

type Shape = Record<string, z.ZodType>;

// What an agent is told about each tool, and what it may send
const TOOLS: Record<string, [string, Shape]> = {
  add_car_rental: [carRental.addCarRentalDescription, carRental.addCarRentalInputSchema],
  add_expense: [addExpense.addExpenseDescription, addExpense.addExpenseInputSchema],
  add_flight: [addFlight.addFlightDescription, addFlight.addFlightInputSchema],
  add_hotel: [addHotel.addHotelDescription, addHotel.addHotelInputSchema],
  add_journal: [addJournal.addJournalDescription, addJournal.addJournalInputSchema],
  add_transit: [addTransit.addTransitDescription, addTransit.addTransitInputSchema],
  edit_expense: [editExpense.editExpenseDescription, editExpense.editExpenseInputSchema],
  edit_flight: [editFlight.editFlightDescription, editFlight.editFlightInputSchema],
  edit_journal: [editJournal.editJournalDescription, editJournal.editJournalInputSchema],
  list_expenses: [listExpenses.listExpensesDescription, listExpenses.listExpensesInputSchema],
  list_journal: [listJournal.listJournalDescription, listJournal.listJournalInputSchema],
  remove_expense: [removeExpense.removeExpenseDescription, removeExpense.removeExpenseInputSchema],
  remove_journal: [removeJournal.removeJournalDescription, removeJournal.removeJournalInputSchema],
};

describe.each(Object.entries(TOOLS))("%s", (_name, [description, shape]) => {
  it("describes itself and every parameter", () => {
    for (const text of [description, ...Object.values(shape).map((s) => s.description ?? "")]) {
      expect(text).not.toBe("");
      expect(text).toBe(text.trim());
    }
  });
});

/** The values each parameter takes and refuses. */
const date: [unknown[], unknown[]] = [
  ["2026-05-03"],
  ["", "x2026-05-03", "2026-05-03x", "2026-5-03", "26-05-03", "2026-05-3"],
];
const clock: [unknown[], unknown[]] = [
  ["00:00", "09:59", "19:30", "20:00", "23:59"],
  ["24:00", "9:00", "12:60", "x12:00", "12:000"],
];
// Shape only: the journal tools let 99:99 through (a bug, see impossible-dates.test.ts)
const journalClock: [unknown[], unknown[]] = [["07:05"], ["7:05", "x07:05", "07:050", "0705"]];
const airport: [unknown[], unknown[]] = [
  ["EWR", "lis"],
  ["EW", "EWRX", "xEWR", "E1R", ""],
];
const text: [unknown[], unknown[]] = [["x"], ["", 1]];
const optionalText: [unknown[], unknown[]] = [["x", "", undefined], [1]];
const amount: [unknown[], unknown[]] = [
  [0.01, 50],
  [0, -1, "5"],
];
const currency: [unknown[], unknown[]] = [["EUR"], ["EU", "EURO"]];
const category: [unknown[], unknown[]] = [
  [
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
  ],
  ["", "souvenirs"],
];

type Rule = [unknown[], unknown[], "optional"?];
const need = ([good, bad]: [unknown[], unknown[]]): Rule => [good, [...bad, undefined]];
const may = ([good, bad]: [unknown[], unknown[]]): Rule => [[...good, undefined], bad];

const RULES: Record<string, Record<string, Rule>> = {
  add_car_rental: {
    trip_key: need(text),
    pickup_location: need(text),
    pickup_date: need(date),
    pickup_time: need(clock),
    dropoff_location: need(text),
    dropoff_date: need(date),
    dropoff_time: need(clock),
    confirmation_number: may(optionalText),
    notes: may(optionalText),
  },
  add_expense: {
    trip_key: need(text),
    amount: need(amount),
    currency: may(currency),
    category: may(category),
    description: need(text),
    place: may(text),
    date: may(date),
  },
  add_flight: {
    trip_key: need(text),
    airline: need([
      ["UA", "x".repeat(100)],
      ["", "x".repeat(101)],
    ]),
    flight_number: need([
      ["7", "x".repeat(12)],
      ["", "x".repeat(13)],
    ]),
    depart_airport: need(airport),
    depart_date: need(date),
    depart_time: need(clock),
    arrive_airport: need(airport),
    arrive_date: need(date),
    arrive_time: need(clock),
    confirmation_number: may(optionalText),
    notes: may(optionalText),
  },
  add_hotel: {
    trip_key: need(text),
    hotel: need(text),
    check_in: need(date),
    check_out: need(date),
  },
  add_journal: {
    trip_key: need(text),
    place: need(text),
    title: may(text),
    text: may(optionalText),
    date: may(date),
    time: may(journalClock),
    allow_new_place: may([[true, false], ["yes"]]),
  },
  add_transit: {
    trip_key: need(text),
    type: need([
      ["ferry", "bus", "train"],
      ["flight", ""],
    ]),
    carrier: need(text),
    from: need(text),
    to: need(text),
    depart_date: need(date),
    depart_time: need(clock),
    arrive_date: need(date),
    arrive_time: need(clock),
    confirmation_number: may(optionalText),
    notes: may(optionalText),
  },
  edit_expense: {
    trip_key: need(text),
    description: need(text),
    date: may(date),
    amount: may(amount),
    currency: may(currency),
    new_description: may(text),
    new_amount: may(amount),
    new_currency: may(currency),
    new_category: may(category),
    new_date: may(date),
  },
  edit_flight: {
    trip_key: need(text),
    flight: need(text),
    depart_airport: may(airport),
    depart_date: may(date),
    depart_time: may(clock),
    arrive_airport: may(airport),
    arrive_date: may(date),
    arrive_time: may(clock),
    confirmation_number: may(optionalText),
    notes: may(optionalText),
  },
  edit_journal: {
    trip_key: need(text),
    title: may(text),
    date: may(date),
    new_title: may(text),
    new_text: may(optionalText),
    new_date: may(date),
    new_time: may(journalClock),
    new_summary: may(optionalText),
  },
  list_expenses: {
    trip_key: need(text),
    description: may(text),
    date: may(date),
    amount: may(amount),
    currency: may(currency),
  },
  list_journal: { trip_key: need(text), title: may(text), date: may(date) },
  remove_expense: {
    trip_key: need(text),
    description: need(text),
    date: may(date),
    amount: may(amount),
    currency: may(currency),
  },
  remove_journal: { trip_key: need(text), title: need(text), date: may(date) },
};

describe.each(Object.entries(RULES))("%s input", (name, rules) => {
  const [, shape] = TOOLS[name] ?? ["", {}];

  it("has the parameters listed here", () => {
    expect(Object.keys(shape)).toEqual(Object.keys(rules));
  });

  it.each(Object.entries(rules))("checks %s", (field, [good, bad]) => {
    const schema = z.object(shape).shape[field];
    const accepted = (value: unknown) => schema?.safeParse(value).success;
    expect(good.filter((value) => !accepted(value))).toEqual([]);
    expect(bad.filter((value) => accepted(value))).toEqual([]);
  });
});

describe("refusal wording", () => {
  const WORDING = new Map<unknown[], string>([
    [date[0], "must be YYYY-MM-DD"],
    [clock[0], "must be HH:mm (00:00–23:59)"],
    [journalClock[0], "must be HH:mm"],
    [airport[0], "must be a 3-letter IATA airport code"],
  ]);
  const worded = Object.entries(RULES).flatMap(([tool, rules]) =>
    Object.entries(rules).flatMap(([field, [good]]) => {
      // `may` adds undefined to the accepted values
      const found = [...WORDING].find(([accepted]) => accepted.every((v, i) => good[i] === v));
      return found ? [[tool, field, found[1]] as const] : [];
    }),
  );

  it.each(worded)("says what %s wants of %s", (tool, field, wording) => {
    const [, shape] = TOOLS[tool] ?? ["", {}];
    const refused = z.object(shape).shape[field]?.safeParse("nope");

    expect(refused?.error?.issues.map((issue) => issue.message)).toEqual([wording]);
  });

  it("covers every date, time and airport parameter", () => {
    const named = Object.entries(RULES).flatMap(([tool, rules]) =>
      Object.keys(rules)
        .filter((field) => /(^|_)(date|time|airport)$|^check_(in|out)$/.test(field))
        .map((field) => `${tool}.${field}`),
    );

    expect(worded.map(([tool, field]) => `${tool}.${field}`)).toEqual(named);
  });
});

describe("add_expense defaults", () => {
  it("is uncategorised, with the currency left to the server's setting, unless told otherwise", () => {
    const parsed = z
      .object(addExpense.addExpenseInputSchema)
      .parse({ trip_key: "k", amount: 1, description: "d" });

    expect(parsed).toMatchObject({ category: "other" });
    expect(parsed).not.toHaveProperty("currency");
  });
});
