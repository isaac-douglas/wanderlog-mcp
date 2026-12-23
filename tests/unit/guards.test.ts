import { describe, expect, it } from "vitest";
import { defined, nonEmpty } from "../../src/guards.js";

describe("defined", () => {
  it("returns any value that is there, falsy ones included", () => {
    expect(defined(0, "count")).toBe(0);
    expect(defined("", "text")).toBe("");
    expect(defined(false, "flag")).toBe(false);
  });

  it("names what is missing", () => {
    expect(() => {
      defined(undefined, "day section");
    }).toThrow("Missing day section");
    expect(() => {
      defined(null, "day section");
    }).toThrow("Missing day section");
  });
});

describe("nonEmpty", () => {
  it("keeps text, so a `??` fallback is skipped", () => {
    expect(nonEmpty(" a ")).toBe(" a ");
  });

  it("turns every kind of blank value into undefined", () => {
    expect(nonEmpty("")).toBeUndefined();
    expect(nonEmpty(null)).toBeUndefined();
    expect(nonEmpty(undefined)).toBeUndefined();
  });
});
