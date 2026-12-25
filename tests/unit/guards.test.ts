import { describe, expect, it } from "vitest";
import { defined, nonEmpty, titleText, holding } from "../../src/guards.js";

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

describe("holding", () => {
  const find = (items: string[], query: string) => holding(items, query, (item) => item);

  it("matches on collapsed spacing on both sides, however either is stored", () => {
    expect(find(["a  b", "a b c"], "a b")).toEqual(["a  b", "a b c"]);
    expect(find(["a \n b", "ab"], "a  b")).toEqual(["a \n b"]);
    expect(find(["ab"], "a b")).toEqual([]);
  });

  it("does not trim what is at the ends of either", () => {
    expect(find(["buttermilk", "buy milk", "milk"], " milk")).toEqual(["buy milk"]);
    expect(find(["milkshake", "milk powder"], "milk\n")).toEqual(["milk powder"]);
    expect(find(["milk\n"], "milk ")).toEqual(["milk\n"]);
  });

  it.each(["", " ", "  ", "\n\t"])("matches nothing for a query of %j", (query) => {
    expect(find(["a b", " ", ""], query)).toEqual([]);
  });
});
