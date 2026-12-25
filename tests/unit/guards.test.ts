import { describe, expect, it } from "vitest";
import { defined, nonEmpty, titleText } from "../../src/guards.js";

describe("defined", () => {
  it("returns any value that is there, falsy ones included", () => {
    expect(defined(0)).toBe(0);
    expect(defined("")).toBe("");
    expect(defined(false)).toBe(false);
  });

  it("throws when there is no value", () => {
    expect(() => {
      defined(undefined);
    }).toThrow("Missing a value the code relies on");
    expect(() => {
      defined(null);
    }).toThrow("Missing a value the code relies on");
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

describe("titleText", () => {
  it("keeps a title to one line", () => {
    expect(titleText(" Rome\n\nand\tback ")).toBe("Rome and back");
  });

  it.each([undefined, null, "", " \n "])("names a title of %j as untitled", (title) => {
    expect(titleText(title)).toBe("(untitled)");
  });
});
