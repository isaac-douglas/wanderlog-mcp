import { describe, expect, it } from "vitest";
import type { Block, TripPlan } from "../../../src/types.ts";
import { startWorld, type World } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import { blocksOf, KEY, lisbonTrip, noteBlock, S } from "../../support/trips.ts";

const move = (w: World, args: Record<string, unknown>) =>
  w.call("wanderlog_move_block", { trip_key: KEY, ...args });

const ids = (w: World, section: number) =>
  blocksOf(must(w.fake.trips.get(KEY)).doc, section).map((block) => block.id);

/** Every block of the trip by id. */
const everything = (trip: TripPlan) =>
  new Map<number, Block>(
    trip.itinerary.sections.flatMap((s) => s.blocks).map((block) => [block.id, block]),
  );

const START = () => lisbonTrip();

describe("moving any item to another day or list", () => {
  it.each<[Record<string, unknown>, number, number[]]>([
    [{ block: "tram 15", target_day: "day 2" }, S.day2, [212]],
    [{ block: "Charge camera", target_section: "Notes" }, S.notes, [101, 214]],
    [{ block: "Belem Tower", target_day: "day 2" }, S.day2, [211]],
    [{ block: "carry cash", target_day: "day 1", position: 1 }, S.day1, [101, 211, 212, 213, 214]],
    [
      { block: "carry cash", target_day: "day 1", before: "Jeronimos" },
      S.day1,
      [211, 212, 101, 213, 214],
    ],
    [
      { block: "carry cash", target_day: "day 1", after: "Day one" },
      S.day1,
      [211, 212, 213, 214, 101],
    ],
    [{ block: "Jeronimos", before: "tram 15" }, S.day1, [211, 213, 212, 214]],
    [{ block: "checklist: Day one", position: 1 }, S.day1, [214, 211, 212, 213]],
    [{ block: "1st tram", position: 1 }, S.notes, [101]],
    [{ block: "tram on day 1", position: 1 }, S.day1, [212, 211, 213, 214]],
    [{ block: "last tram", position: 1 }, S.day1, [212, 211, 213, 214]],
  ])("%j keeps every block as it was", async (args, section, order) => {
    const w = await startWorld(START());

    const result = await move(w, args);

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, section)).toEqual(order);
    expect(everything(must(w.fake.trips.get(KEY)).doc)).toEqual(everything(START()));
  });

  it("moves the only item of a list into an empty one", async () => {
    const w = await startWorld(START());

    const result = await move(w, { block: "carry cash", target_section: "Food" });

    expect(result.isError, result.text).toBe(false);
    expect(ids(w, S.food)).toEqual([101]);
  });

  it.each<[Record<string, unknown>, string]>([
    [
      { block: "tram", position: 1 },
      'The block reference "tram" is ambiguous:\n  1. note "Carry cash for trams" — "Notes"\n  2. note "Take tram 15" — day 2026-05-03\n\nRetry with an ordinal prefix such as "1st tram" or add a day filter.',
    ],
    [
      { block: "the flight", target_day: "day 2" },
      'TP202 flight is a booking kept in "Flights": it can be reordered there but not moved out. Nothing was changed.',
    ],
    [
      { block: "the hotel", target_section: "Food" },
      'Bairro Hotel is a booking kept in "Hotels and lodging": it can be reordered there but not moved out. Nothing was changed.',
    ],
    [
      { block: "Castle", target_section: "Notes" },
      '"Notes" holds only notes and checklists. Nothing was changed.',
    ],
    [
      { block: "Castle", target_section: "Flights" },
      'Section "Flights" is a system section and cannot be used as a custom place-list target.',
    ],
    [
      { block: "Castle", target_day: "day 2", after: "Aquarium" },
      '"Aquarium" is not in the destination; it is in "Places to visit". Nothing was changed.',
    ],
    [{ block: "note: Castle", position: 1 }, "No itinerary block matching"],
    [{ block: "note: ", position: 1 }, "No itinerary block matching"],
    [{ block: "tram on nowhere", position: 1 }, "No itinerary block matching"],
    [{ block: "9th tram", position: 1 }, "No itinerary block matching"],
    [{ block: "Castle" }, "Provide exactly one of position, before, or after."],
    [
      { block: "Castle", target_day: "day 1", target_section: "Food" },
      "Provide at most one of target_day and target_section.",
    ],
  ])("refuses %j and changes nothing", async (args, message) => {
    const w = await startWorld(START());

    const result = await move(w, args);

    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
    expect(w.fake.ops).toEqual([]);
  });

  it("shortens a long note's words in the reply", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(800, `${"long ".repeat(12)}\n`));
    const w = await startWorld(trip);

    const result = await move(w, { block: "long long", position: 1 });

    expect(result.text).toContain(`Moved note "${"long ".repeat(7)}lo…"`);
  });

  it.each([
    [{ target_day: "day 1" }, 'Moved note "Take tram 15" from position 2 to position 4 in day'],
    [{ position: 2 }, "is already at position 2 in day 2026-05-03"],
  ])("moves within its own day by %j", async (args, reply) => {
    const w = await startWorld(START());
    expect((await move(w, { block: "tram 15", ...args })).text).toContain(reply);
  });
});

describe("what a booking or an unknown block is called", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["the train", { type: "train", carrier: "CP" }, "CP train"],
    ["the ferry", { type: "ferry" }, "ferry"],
    ["the flight", { type: "flight" }, "flight"],
    ["the flight", { type: "flight", flightInfo: { number: 7 } }, "7 flight"],
    ["the rental car", { type: "rentalCar" }, "rental car"],
    ["the hotel", { type: "checklist", items: [] }, "checklist block"],
    ["the hotel", { type: "mystery" }, "mystery block"],
  ])("%s as %j", async (ref, block, name) => {
    const trip = lisbonTrip();
    const section = must(trip.itinerary.sections[S.hotels]);
    section.type = ref.includes("flight")
      ? "flights"
      : ref.includes("car")
        ? "rentalCars"
        : ref.includes("hotel")
          ? "hotels"
          : "transit";
    must(trip.itinerary.sections[S.flights]).type = "other";
    section.blocks = [{ id: 700, ...block } as unknown as Block];
    const w = await startWorld(trip);

    const result = await move(w, { block: ref, target_section: "Food" });

    expect(result.text).toContain(`${name} is a booking`);
  });
});

describe("a move while someone else edits the same list", () => {
  const list = (section: number, index: number) => [
    "itinerary",
    "sections",
    section,
    "blocks",
    index,
  ];
  const added = noteBlock(900, "Theirs\n");

  it.each([
    ["within the day", { block: "Jeronimos", position: 1 }, S.day1, [900, 213, 211, 212, 214]],
    ["to another day", { block: "Jeronimos", target_day: "day 2" }, S.day2, [213]],
  ])(
    "%s moves the block meant, though its index has changed",
    async (_what, args, section, order) => {
      const w = await startWorld(START());
      w.fake.beforeNextOp(() => {
        w.fake.editAsOtherClient(KEY, [{ p: list(S.day1, 0), li: added }]);
      });

      const result = await move(w, args);

      expect(result.isError, result.text).toBe(false);
      expect(ids(w, section)).toEqual(order);
      expect(everything(must(w.fake.trips.get(KEY)).doc)).toEqual(
        everything(START()).set(900, added),
      );
    },
  );

  it("does not claim a move of a block they removed", async () => {
    const w = await startWorld(START());
    const gone = must(blocksOf(START(), S.day1)[2]);
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, [{ p: list(S.day1, 2), ld: gone }]);
    });

    const result = await move(w, { block: "Jeronimos", position: 1 });

    expect(result.text).toContain("could not be verified");
    expect(ids(w, S.day1)).toEqual([211, 212, 214]);
  });
});
