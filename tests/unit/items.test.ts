import { describe, expect, it } from "vitest";
import { blockName, findItem, insertionIndex } from "../../src/tools/items.ts";
import type { TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { lisbonTrip, noteBlock, S } from "../support/trips.ts";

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
    ["words with 'on' in them", ["kiwi on day 1"], "kiwi on day 1", 800],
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

  it("leaves the day unread when the words are there as typed", () => {
    const trip = noted("kiwi");
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(900, "kiwi on day 1\n"));

    expect(found(trip, "kiwi on day 1")).toBe(900);
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(901, "1st kiwi on day 1\n"));
    expect(found(trip, "1st kiwi on day 1")).toBe(901);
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
