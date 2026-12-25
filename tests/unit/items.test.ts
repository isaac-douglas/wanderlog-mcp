import { describe, expect, it } from "vitest";
import { blockName, findItem, insertionIndex, shortName } from "../../src/tools/items.ts";
import type { Block, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { lisbonTrip, noteBlock, placeBlock, S } from "../support/trips.ts";

/** The lisbon trip with `words` as notes in the Food list, numbered from 800. */
const noted = (...words: string[]): TripPlan => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.food]).blocks.push(
    ...words.map((word, i) => noteBlock(800 + i, `${word}\n`)),
  );
  return trip;
};

const found = (trip: TripPlan, ref: string) => findItem(trip, ref, "block").block.id;

const many = Array.from({ length: 12 }, (_, i) => `kiwi ${String(i + 1)}`);

describe("findItem", () => {
  it.each<[string, string[], string, number]>([
    ["a number of two figures", many, "12th kiwi", 811],
    ["the last", many, "last kiwi", 811],
    ["a kind after an ordinal", ["kiwi", "kiwi two"], "2nd note: kiwi", 801],
    ["a kind word inside the text", ["a note: kiwi"], "a note: kiwi", 800],
    ["spacing around the whole", ["kiwi"], "  note: kiwi  ", 800],
    ["spacing inside", ["ripe\n\n  kiwi"], "ripe   kiwi", 800],
    ["a day after words that are there as typed", ["kiwi on day 1"], "kiwi on day 1", 0],
    ["the last 'on' as the day", ["kiwi on toast"], "toast on kiwi on day 1", 0],
  ])("reads %s", (_what, words, ref, id) => {
    const trip = noted(...words);
    if (id) expect(found(trip, ref)).toBe(id);
    else expect(() => found(trip, ref)).toThrow("No itinerary block");
  });

  it("narrows by the day only when the words are not there as typed", () => {
    const trip = noted("kiwi", "melon on day 1");
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(900, "kiwi\n"));
    expect(found(trip, "kiwi on day 1")).toBe(900);
    expect(() => found(trip, "kiwi on Narnia")).toThrow("No itinerary block");
    expect(() => found(trip, "on day 1x")).toThrow("No itinerary block");
  });

  it("finds nothing for a kind the words are not in", () => {
    expect(() => found(noted("kiwi"), "checklist: kiwi")).toThrow("No itinerary block");
  });

  it("says which reference was ambiguous", () => {
    expect(() => findItem(noted("kiwi", "kiwi"), "kiwi", "position")).toThrow(
      'The position reference "kiwi" is ambiguous',
    );
  });

  it.each<[number, string]>([
    [40, "x".repeat(40)],
    [41, `${"x".repeat(37)}…`],
  ])("names a note of %d characters", (length, shown) => {
    expect(blockName(noteBlock(1, `${"x".repeat(length)}\n`))).toBe(`note "${shown}"`);
  });

  it("names a note on one line", () => {
    expect(blockName(noteBlock(1, "a \n\n b\n"))).toBe('note "a b"');
  });
});

describe("insertionIndex", () => {
  const at = (position: string) => insertionIndex(position, 9, (ref) => (ref === "Tea" ? 3 : -5));

  it.each<[string, number]>([
    [" First ", 0],
    [" LAST ", 9],
    ["before:Tea", 3],
    ["before : Tea", 3],
    ["after: Tea", 4],
    ["After   Tea", 4],
  ])("reads %j", (position, index) => {
    expect(at(position)).toBe(index);
  });

  it.each(["not before Tea", "beforeTea", "before", ""])("refuses %j", (position) => {
    expect(() => at(position)).toThrow("Unknown position");
  });
});

describe("references in one list", () => {
  const food = (trip: TripPlan) => must(trip.itinerary.sections[S.food]).id;
  const inFood = (trip: TripPlan, ref: string) =>
    findItem(trip, ref, "position", food(trip)).block.id;

  it("offers only references that work in that list", () => {
    const trip = noted("kiwi", "kiwi");
    must(trip.itinerary.sections[S.notes]).blocks.push(noteBlock(900, "kiwi\n"));

    expect(() => inFood(trip, "kiwi")).toThrow(
      expect.objectContaining({ hint: expect.stringContaining("An undated list") as string }),
    );
  });

  it("chooses none of several that an ordinal and a day still leave", () => {
    const trip = noted("kiwi one", "kiwi two");
    expect(() => inFood(trip, "kiwi")).toThrow("is ambiguous");
  });

  it("reads a kind only at the start", () => {
    const trip = noted("see note: kiwi", "kiwi");
    expect(found(trip, "see note: kiwi")).toBe(800);
  });

  it("counts a word ordinal before a kind", () => {
    expect(found(noted("kiwi a", "kiwi b"), "second note: kiwi")).toBe(801);
  });

  it("applies the day though the words were found without it", () => {
    const trip = noted("kiwi on day 1");
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(900, "kiwi\n"));
    expect(found(trip, "kiwi on day 1")).toBe(900);
  });
});

describe("notes of one day that the trip counts otherwise", () => {
  it("are offered with the day in the reference, which then works", () => {
    const trip = noted();
    const day = (section: number) => must(trip.itinerary.sections[section]);
    day(S.day1).blocks.push(noteBlock(900, "kiwi\n"));
    day(S.day2).blocks.push(noteBlock(901, "kiwi\n"), noteBlock(902, "kiwi\n"));
    const inDay2 = (ref: string) => findItem(trip, ref, "position", day(S.day2).id).block.id;

    expect(() => inDay2("kiwi")).toThrow('[use "2nd kiwi on 2026-05-04"]');
    expect(() => inDay2("2nd kiwi")).toThrow('[use "1st kiwi on 2026-05-04"]');
    expect(inDay2("2nd kiwi on 2026-05-04")).toBe(902);
  });
});

/** Belem Tower is on day 1; day 2 only speaks of it, and has one of two Teas. */
const spread = (): TripPlan => {
  const trip = noted();
  const day = (section: number) => must(trip.itinerary.sections[section]).blocks;
  day(S.day1).push(placeBlock(901, "Tea"));
  day(S.day2).push(noteBlock(902, "Buy Belem Tower tickets\n"), placeBlock(903, "Tea"));
  return trip;
};

const inDay2 = (trip: TripPlan, ref: string, label = "position") =>
  findItem(trip, ref, label, must(trip.itinerary.sections[S.day2]).id).block.id;

/** The message and hint of the refusal. */
const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    const { message, hint } = err as { message: string; hint?: string };
    return hint ? `${message}\n${hint}` : message;
  }
  return "nothing was refused";
};

describe("what a list may not decide against the trip", () => {
  it.each(["Belem Tower", "  Belem Tower", "Belem Tower on day 1", "belem  tower"])(
    "sends %j to the day that has it",
    (ref) => {
      expect(refusal(() => inDay2(spread(), ref))).toContain("is in day 2026-05-03");
    },
  );

  it("reads past an article to the name", () => {
    const trip = spread();
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(910, "at the Belem Tower\n"));
    expect(refusal(() => inDay2(trip, "the Belem Tower"))).toContain("is in day 2026-05-03");
  });

  it("says what the destination has instead", () => {
    expect(refusal(() => inDay2(spread(), "Belem Tower"))).toBe(
      '"Belem Tower" is not in the destination; it is in day 2026-05-03. Nothing was changed. To mean a note or checklist that says so, start with "note:" or "checklist:".',
    );
    expect(refusal(() => inDay2(spread(), "Castle"))).toBe(
      '"Castle" is not in the destination; it is in "Places to visit". Nothing was changed. To mean a note or checklist that says so, start with "note:" or "checklist:".',
    );
  });

  it("refuses a name that no place in the destination has on the day named", () => {
    expect(refusal(() => inDay2(spread(), "Belem Tower on day 2"))).toBe(
      'No place or booking matches "Belem Tower on day 2"; "Belem Tower" is in day 2026-05-03. Nothing was changed. To mean a note or checklist that says so, start with "note:" or "checklist:".',
    );
  });

  it.each(["2nd Tea", "  2nd Tea", "the 2nd Tea", "my second Tea"])(
    "does not count %j apart",
    (ref) => {
      expect(refusal(() => inDay2(spread(), ref))).toContain("counts differently");
    },
  );

  it("lists what the destination has, each with a reference that works", () => {
    expect(refusal(() => inDay2(spread(), "1st Tea"))).toBe(
      '"1st Tea" counts differently in day 2026-05-04 and over the whole trip, as the lists show, so nothing was changed. In day 2026-05-04:\n  1. Tea — day 2026-05-04 [use "Tea"]\nCall this tool again with the reference shown by the one you mean.',
    );
  });

  it("says a later one is elsewhere, not that the counts differ", () => {
    const trip = spread();
    must(trip.itinerary.sections[S.day1]).blocks.push(placeBlock(904, "Tea"));
    expect(refusal(() => inDay2(trip, "2nd Tea"))).toContain("is in day 2026-05-03");
    expect(refusal(() => inDay2(trip, "3rd Tea"))).toContain("counts differently");
    expect(refusal(() => inDay2(trip, "2nd Castle"))).toContain("No place or booking matches");
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(905, "melon\n"));
    expect(refusal(() => inDay2(trip, "1st melon"))).toContain("is in day 2026-05-03");
  });

  it("reads an ordinal after a kind, and a kind spaced as typed", () => {
    const trip = noted("melon", "melon two");
    must(trip.itinerary.sections[S.notes]).blocks.push(noteBlock(905, "melon first\n"));
    const inFood = (ref: string) => () =>
      findItem(trip, ref, "position", must(trip.itinerary.sections[S.food]).id);
    for (const ref of ["note: 1st melon", "note:1st melon", "1st  note:  melon"]) {
      expect(refusal(inFood(ref)), ref).toContain("counts differently");
    }
    expect(found(trip, "3rd note: melon")).toBe(801);
  });

  it("offers a day only to the notes that need it", () => {
    const trip = spread();
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(906, "plum\n"));
    must(trip.itinerary.sections[S.day2]).blocks.push(
      noteBlock(907, "plum\n"),
      noteBlock(908, "plum jam\n"),
    );
    expect(refusal(() => inDay2(trip, "plum", "after target"))).toBe(
      'The after target reference "plum" is ambiguous:\n  1. note "plum" — day 2026-05-04 [use "1st plum on 2026-05-04"]\n  2. note "plum jam" — day 2026-05-04 [use "2nd plum on 2026-05-04"]\nCall this tool again with the reference shown by the one you mean.',
    );
  });

  it.each<[string, string]>([
    ["position", "use 'first' or 'last', or name a neighbour only one item matches"],
    ["before target", "give `position` (a number) instead"],
  ])("points an undated list elsewhere for a %s", (label, way) => {
    const trip = noted("plum", "plum");
    must(trip.itinerary.sections[S.notes]).blocks.push(noteBlock(909, "plum\n"));
    const id = must(trip.itinerary.sections[S.food]).id;
    expect(refusal(() => findItem(trip, "plum", label, id))).toBe(
      `The ${label} reference "plum" is ambiguous:\n  1. note "plum" — "Food"\n  2. note "plum" — "Food"\nAn undated list cannot be counted apart from the trip: ${way}.`,
    );
  });
});

describe("shortName", () => {
  it.each<[object, string]>([
    [{ type: "rentalCar" }, "rental car"],
    [{ type: "mystery" }, "mystery block"],
    [{ type: "note", text: { ops: [{ insert: "kiwi\n" }] } }, 'note "kiwi"'],
    [{ type: "checklist", title: "", items: [] }, "checklist block"],
    [{ type: "place", place: { name: "Tea" } }, "Tea"],
  ])("names %o", (block, name) => {
    expect(shortName({ id: 1, ...block } as Block)).toBe(name);
  });
});
