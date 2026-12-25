import { describe, expect, it } from "vitest";
import { appendOp, validateTimeInputs } from "../../src/tools/shared.ts";

describe("appendOp", () => {
  const item = { id: 1 };
  const budget = ["itinerary", "budget"];

  it.each<[string, object, number]>([
    ["an empty list", { budget: { expenses: [] } }, 0],
    ["a list", { budget: { expenses: [{}] } }, 1],
  ])("appends to %s", (_case, itinerary, at) => {
    expect(appendOp(itinerary, "budget", "expenses", item)).toStrictEqual({
      p: [...budget, "expenses", at],
      li: item,
    });
  });

  it.each([{}, { budget: {} }])("does not make what %j lacks", (itinerary) => {
    expect(() => appendOp(itinerary, "budget", "expenses", item)).toThrow("has no budget yet");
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
