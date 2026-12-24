import { describe, expect, it } from "vitest";
import { appendOp, validateTimeInputs } from "../../src/tools/shared.ts";

describe("appendOp", () => {
  const item = { id: 1 };
  const budget = ["itinerary", "budget"];

  it.each<[string, object, object]>([
    ["no holder", {}, { p: budget, oi: { expenses: [item] } }],
    ["a holder without the list", { budget: {} }, { p: [...budget, "expenses"], oi: [item] }],
    ["an empty list", { budget: { expenses: [] } }, { p: [...budget, "expenses", 0], li: item }],
    ["a list", { budget: { expenses: [{}] } }, { p: [...budget, "expenses", 1], li: item }],
  ])("appends to %s", (_case, itinerary, op) => {
    expect(appendOp(itinerary, "budget", "expenses", item)).toStrictEqual(op);
  });
});

describe("validateTimeInputs", () => {
  it("reads an empty string as no time", () => {
    expect(() => {
      validateTimeInputs("", "");
      validateTimeInputs("10:00", "");
      validateTimeInputs("", "10:00");
    }).not.toThrow();
  });
});
