import { describe, expect, it } from "vitest";
import { fold, normalize, startingAWord } from "../../../src/resolvers/booking.ts";
import { refuseInsideAWord, resolvePlaceRef } from "../../../src/resolvers/place-ref.ts";
import type { TripPlan } from "../../../src/types.ts";
import { must } from "../../support/must.ts";
import { startWorld } from "../../support/harness.ts";
import { blocksOf, KEY, lisbonTrip, noteBlock, placeBlock, S } from "../../support/trips.ts";

/** Day 2 holds these places (910 on) after a note (900) about the market. */
const trip = (...names: string[]): TripPlan => {
  const made = lisbonTrip();
  blocksOf(made, S.day2).splice(
    0,
    Infinity,
    noteBlock(900, "market list: eggs\n"),
    ...names.map((name, i) => placeBlock(910 + i, name)),
  );
  return made;
};

const TOOLS: [string, (ref: string) => Record<string, unknown>][] = [
  ["wanderlog_move_block", (ref) => ({ block: ref, target_day: "day 3" })],
  ["wanderlog_add_note", (ref) => ({ text: "New", day: "day 2", position: `after ${ref}` })],
  ["wanderlog_move_place", (ref) => ({ place_ref: ref, target_day: "day 3" })],
  ["wanderlog_remove_place", (ref) => ({ place_ref: ref })],
  ["wanderlog_annotate_place", (ref) => ({ place: ref, note: "New" })],
  [
    "wanderlog_add_expense",
    (ref) => ({ place: ref, amount: 5, category: "food", description: "Tea" }),
  ],
  ["wanderlog_reorder_places", (ref) => ({ place_ref: ref, day: "day 2", position: 1 })],
];

describe("words that are only inside a name", () => {
  it.each(TOOLS)("%s picks nothing and lists the place", async (tool, args) => {
    const w = await startWorld(trip("Castle", "Supermarket Pingo"));

    for (const ref of ["market", "the market", "last market"]) {
      const result = await w.call(tool, { trip_key: KEY, ...args(ref) });

      expect(result.isError, `${ref}: ${result.text}`).toBe(true);
      expect(result.text).toContain('"market" is only inside: Supermarket Pingo (day 2026-05-04)');
      expect(result.text).toContain("full name");
    }
    expect(w.fake.ops).toEqual([]);
  });

  it.each([
    ["Food", '("Food")'],
    ["", '("a list with no heading")'],
  ])("says which list an undated place is in, headed %j", async (heading, list) => {
    const made = trip("Castle");
    const food = must(made.itinerary.sections[S.food]);
    food.heading = heading;
    food.blocks = [placeBlock(950, "Supermarket Pingo")];
    const w = await startWorld(made);

    const result = await w.call("wanderlog_remove_place", { trip_key: KEY, place_ref: "market" });

    expect(result.text).toContain(`Supermarket Pingo ${list}`);
  });

  it("still takes a note that says the whole phrase", async () => {
    const made = trip("Adelaide Zoo");
    blocksOf(made, S.day2).push(noteBlock(901, "first aid\n"));
    const w = await startWorld(made);

    const result = await w.call("wanderlog_move_block", {
      trip_key: KEY,
      block: "first aid",
      target_day: "day 3",
    });

    expect(result.isError, result.text).toBe(false);
    expect(blocksOf(w.fake.trip(KEY), S.day3).map((b) => b.id)).toContain(901);
  });

  it("takes the note when asked for by its words", async () => {
    const w = await startWorld(trip("Supermarket Pingo"));

    const result = await w.call("wanderlog_move_block", {
      trip_key: KEY,
      block: "note: market",
      target_day: "day 3",
    });

    expect(result.isError, result.text).toBe(false);
  });
});

const found = (name: string, ref: string) => resolvePlaceRef(trip(name), ref).kind;

describe("where else a word starts", () => {
  it.each([
    ["CentralWorld", "world"],
    ["IconSiam", "siam"],
    ["Pier39", "39"],
    ["7th Heaven2go", "go"],
    ["N서울타워", "서울"],
    ["남산서울타워", "타워"],
    ["ร้านCafeAmazon", "cafe"],
    ["ร้านCafeAmazon", "amazon"],
    ["Cafeร้าน", "ร้าน"],
    ["Seoul타워", "타워"],
  ])("finds %j by %j", (name, ref) => {
    expect(found(name, ref)).toBe("unique");
  });
});

describe("a name typed without its marks", () => {
  it.each([
    ["Phở Thìn", "pho"],
    ["Castelo de São Jorge", "Sao Jorge"],
    ["O’Neil’s", "O'Neil's"],
    ["McDonald's", "mcdonalds"],
    ["7-Eleven", "7eleven"],
    ["Sensō-ji", "sensoji"],
    ["Đà Nẵng Market", "da nang"],
    ["Café A", "cafe a"],
    ["Phở Thìn", "1st pho"],
    ["Phở Thìn", "pho on day 2"],
    ["Phở Thìn", "pho on 2026-05-04"],
  ])("finds %j by %j", (name, ref) => {
    expect(found(name, ref)).toBe("unique");
  });

  it("takes what matches as written first", () => {
    expect(found("Pho 24", "pho")).toBe("unique");
    const result = resolvePlaceRef(trip("Phở Thìn", "Pho 24"), "pho");
    expect(result).toMatchObject({ kind: "unique", match: { block: { id: 911 } } });
  });

  it("is ambiguous when more than one fits", () => {
    expect(resolvePlaceRef(trip("Phở Thìn", "Phố Cổ"), "pho").kind).toBe("ambiguous");
  });

  it("keeps the marks that make another letter", () => {
    expect(found("がんこ", "かんこ")).toBe("none");
  });

  it.each(TOOLS)("%s takes it", async (tool, args) => {
    const w = await startWorld(trip("Castle", "Phở Thìn"));

    const result = await w.call(tool, { trip_key: KEY, ...args("pho thin") });

    expect(result.isError, result.text).toBe(false);
  });
});

describe("a place called what would name nothing without its article", () => {
  it.each(["the last stop", "the last stop on day 2"])("is taken by %j", async (ref) => {
    const w = await startWorld(trip("Last Stop", "Castle"));

    const result = await w.call("wanderlog_remove_place", { trip_key: KEY, place_ref: ref });

    expect(result.isError, result.text).toBe(false);
    expect(blocksOf(w.fake.trip(KEY), S.day2).map((b) => b.id)).toEqual([900, 911]);
  });
});

describe("a place the trip is not found to have", () => {
  const PLACE_TOOLS = TOOLS.filter(([tool]) =>
    ["move_place", "remove_place", "reorder_places", "add_expense"].some((t) => tool.endsWith(t)),
  );

  it.each(PLACE_TOOLS)("%s points to the trip's own places", async (tool, args) => {
    const w = await startWorld(trip("Castle"));

    const result = await w.call(tool, { trip_key: KEY, ...args("Louvre") });

    expect(result.text).toContain("wanderlog_get_trip");
    expect(result.text).toContain("spelling");
    expect(result.text).not.toContain("search_places");
  });
});

describe("folding and word starts, letter by letter", () => {
  it("writes out the letters that carry their mark in one piece", () => {
    expect(fold("đĐðøØłŁæÆœŒßı")).toBe("dDdoOlLaeAeoeOessi");
  });

  it("puts a space for a dash unless told otherwise", () => {
    expect(fold("Sensō-ji")).toBe("Senso ji");
    expect(found("Sensō-ji", "senso ji")).toBe("unique");
  });

  it("takes a run of spaces and dashes as one", () => {
    expect(normalize("Senso  - Ji")).toBe("senso ji");
  });

  const nfd = (text: string) => text.normalize("NFD");
  it.each([
    [nfd("caféWorld"), "world"],
    [nfd("Pié39"), "39"],
    [nfd("Майcafe"), "cafe"],
    ["Барcafe", "cafe"],
    [nfd("caféкафе"), "кафе"],
  ])("starts a word within %j at %j", (text, ref) => {
    expect(startingAWord(ref)(text)).toBe(true);
  });

  it("reads a run of spaces and dashes in a text as one space", () => {
    expect(startingAWord("senso ji")("Senso - Ji")).toBe(true);
  });

  it("starts none between two small Latin letters", () => {
    expect(startingAWord("fe")(nfd("café fé cafe").slice(-4))).toBe(false);
  });

  it("counts a name with accents after a second ordinal", async () => {
    const w = await startWorld(trip("First Phở", "Castle"));

    const result = await w.call("wanderlog_move_block", {
      trip_key: KEY,
      block: "1st first pho",
      target_day: "day 3",
    });

    expect(result.isError, result.text).toBe(false);
  });

  it("folds a reference and name that both have marks", () => {
    const made = lisbonTrip();
    made.itinerary.sections = [must(made.itinerary.sections[S.day2])];
    blocksOf(made, 0).splice(0, Infinity, placeBlock(910, "Phở"));

    expect(resolvePlaceRef(made, "Phó").kind).toBe("unique");
  });
});

describe("what is not refused as only inside a name", () => {
  it.each([
    ["Columbus Circle", "bus"],
    ["Market Hall", "market on day 3"],
    ["Market Hall", "1st market on day 3"],
  ])("%j does not stop %j", (name, ref) => {
    expect(() => {
      refuseInsideAWord(trip(name), ref);
    }).not.toThrow();
  });

  it("lists every name that holds the word inside", () => {
    expect(() => {
      refuseInsideAWord(trip("Supermarket Pingo", "Hypermarket"), "market");
    }).toThrow("Supermarket Pingo (day 2026-05-04), Hypermarket (day 2026-05-04)");
  });
});
