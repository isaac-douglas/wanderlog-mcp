/** Every tool that lists candidates offers only references that reach them. */
import { describe, expect, it } from "vitest";
import { ordinalLabel, retryAdvice } from "../../src/resolvers/retry.ts";
import { resolvePlaceRef } from "../../src/resolvers/place-ref.ts";
import type { Block, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { KEY, lisbonTrip, placeBlock, S } from "../support/trips.ts";
import { toolWorld } from "../support/tool-world.ts";

function tripWith(index: number, blocks: object[]): TripPlan {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[index]).blocks = blocks as Block[];
  return trip;
}

const station = (name: string) => ({ place: { name, place_id: name } });
const train = (id: number, from: string, to: string, extra: object = {}) => ({
  id,
  type: "train",
  depart: { ...station(from), date: "2026-05-03" },
  arrive: station(to),
  ...extra,
});

/** What the advice offers for each candidate of `ref`. */
function offered(trip: TripPlan, ref: string) {
  const result = resolvePlaceRef(trip, ref);
  if (result.kind !== "ambiguous") throw new Error(result.kind);
  return retryAdvice(trip, result.candidates, ref, (tried) => resolvePlaceRef(trip, tried));
}

describe("ordinalLabel", () => {
  it("writes each ordinal as English does", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 113].map(ordinalLabel)).toEqual(
      "1st 2nd 3rd 4th 11th 12th 13th 21st 22nd 113th".split(" "),
    );
  });
});

/** What is tried for a block no reference reaches: its ordinals, then what names it. */
function namesTried(block: object, date: string | null = null): string[] {
  const tried: string[] = [];
  const section = { type: "normal", mode: "placeList", heading: "", date, blocks: [] };
  retryAdvice(lisbonTrip(), [{ section, block: block as Block } as never], "it", (ref) => {
    tried.push(ref);
    return { kind: "none" };
  });
  // The first two are the plain check and the ordinal of the reference itself
  return tried.slice(2).filter((ref) => !ref.startsWith("1st "));
}

describe("what names a block", () => {
  const at = (name: string) => ({ place: { name } });
  const airport = (iata: string) => ({ airport: { iata } });

  it.each<[string, object, string[]]>([
    ["a place with no name", { type: "place", place: {} }, []],
    ["a flight with nothing", { type: "flight" }, []],
    ["a flight with a number alone", { type: "flight", flightInfo: { number: 7 } }, ["7"]],
    ["a flight with half a route", { type: "flight", depart: airport("LIS"), arrive: {} }, []],
    ["a leg with nothing", { type: "bus" }, []],
    ["a leg with empty ends", { type: "bus", depart: {}, arrive: {} }, []],
    ["a leg with a start only", { type: "bus", depart: at("Faro") }, []],
    ["a leg with an end only", { type: "bus", arrive: at("Faro") }, []],
    ["a car with nothing", { type: "rentalCar" }, []],
    ["a car with empty ends", { type: "rentalCar", pickUp: {}, dropOff: {} }, []],
  ])("%s", (_what, block, expected) => {
    expect(namesTried(block)).toEqual(expected);
  });

  it("adds its date, or its section's", () => {
    const inn = { type: "place", ...at("Inn") };
    expect(namesTried(inn)).toEqual(["Inn"]);
    expect(namesTried(inn, "2026-05-03")).toEqual(["Inn", "Inn on 2026-05-03"]);
  });
});

describe("retryAdvice", () => {
  it("does not take an ordinal that reaches another block, or a few that work for all", () => {
    const trip = tripWith(S.day1, [placeBlock(1, "Kiosk Bar"), placeBlock(2, "1st Kiosk")]);

    expect(offered(trip, "kiosk").notes).toEqual([' [use "Kiosk Bar"]', ' [use "1st kiosk"]']);
  });

  it("counts from the kind alone when the reference already had an ordinal", () => {
    const trip = tripWith(S.day1, [
      placeBlock(1, "Cafe A"),
      placeBlock(2, "Last Cafe Standing"),
      placeBlock(3, "Cafe Z"),
    ]);

    expect(offered(trip, " The Last Cafe ").notes).toEqual([
      ' [use "Cafe Z"]',
      ' [use "2nd cafe"]',
    ]);
  });

  it("offers a route or a carrier for legs whose order is unknown", () => {
    const trip = tripWith(S.places, []);
    trip.itinerary.sections.push({
      id: 77,
      type: "transit",
      mode: "placeList",
      heading: "Transit",
      date: null,
      blocks: [
        train(1, "Lisbon", "Porto", { carrier: "CP" }),
        train(2, "Porto", "Braga"),
      ] as Block[],
    });

    expect(offered(trip, "the train").notes).toEqual([' [use "CP"]', ' [use "Porto to Braga"]']);
  });

  it("adds the date when the name alone is not enough", () => {
    const trip = tripWith(S.places, []);
    const undated = { depart: station("Faro"), arrive: station("Tavira") };
    trip.itinerary.sections.push({
      id: 77,
      type: "transit",
      mode: "placeList",
      heading: "Transit",
      date: null,
      blocks: [
        train(1, "Faro", "Tavira", { carrier: "CP" }),
        train(2, "Faro", "Tavira", { carrier: "CP", ...undated }),
      ] as Block[],
    });

    expect(offered(trip, "the train").notes).toEqual([
      ' [use "CP on 2026-05-03"]',
      " [cannot be told apart here]",
    ]);
    expect(offered(trip, "the train").advice).toBe(
      "Call this tool again with the reference shown by the one you mean. One that cannot be told apart here must be changed on wanderlog.com.",
    );
    must(trip.itinerary.sections.at(-1)).blocks = [1, 2].map((id) => ({
      id,
      type: "train",
      confirmationNumber: String(id),
    }));
    expect(offered(trip, "the train").advice).toBe(
      "These cannot be told apart here: the one you mean must be changed on wanderlog.com.",
    );
  });

  it("offers a rental car's route, and a flight's number or airports", () => {
    const car = (id: number, to: string) => ({
      id,
      type: "rentalCar",
      pickUp: station("Faro"),
      dropOff: station(to),
    });
    const cars = tripWith(S.places, []);
    cars.itinerary.sections.push({
      id: 78,
      type: "rentalCars",
      mode: "placeList",
      heading: "",
      date: null,
      blocks: [car(1, "Lagos"), car(2, "Sagres")] as Block[],
    });
    expect(offered(cars, "car").notes).toEqual([
      ' [use "Faro to Lagos"]',
      ' [use "Faro to Sagres"]',
    ]);

    const flights = tripWith(S.flights, [
      { id: 3, type: "flight", flightInfo: { number: 7 } },
      {
        id: 4,
        type: "flight",
        depart: { airport: { iata: "LIS" } },
        arrive: { airport: { iata: "OPO" } },
      },
    ]);
    expect(offered(flights, "flight").notes).toEqual([' [use "7"]', ' [use "LIS to OPO"]']);
  });

  it("says nothing when the ordinals work as they stand", () => {
    const trip = tripWith(S.day1, [placeBlock(1, "Kiosk"), placeBlock(2, "Kiosk")]);

    expect(offered(trip, "Kiosk")).toEqual({ notes: ["", ""], advice: null });
  });
});

describe("tools asked for one of two they cannot tell apart", () => {
  const inn = (id: number, confirmationNumber: string) => ({
    ...placeBlock(id, "Inn"),
    hotel: { checkIn: null, checkOut: null, travelerNames: [], confirmationNumber },
  });
  const hotels = () => tripWith(S.hotels, [inn(1, "a"), inn(2, "b")]);

  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_annotate_place", { place: "the hotel", note: "x" }],
    ["wanderlog_move_block", { block: "the hotel", position: 2 }],
    [
      "wanderlog_add_expense",
      { place: "the hotel", amount: 1, currency: "USD", category: "food", description: "d" },
    ],
  ])("%s says so", async (tool, args) => {
    const w = await toolWorld(hotels());

    const reply = await w.call(tool, { trip_key: KEY, ...args });
    const text = JSON.stringify(reply);

    expect(text).toContain("[cannot be told apart here]");
    expect(text).toContain("must be changed on wanderlog.com");
    expect(text).not.toContain('e.g. \\"1st');
  });
});

describe("tools acting on one of two identical entries", () => {
  const inn = (id: number) => ({
    ...placeBlock(id, "Inn"),
    hotel: { checkIn: null, checkOut: null, travelerNames: [], confirmationNumber: null },
  });
  const either = "It was one of 2 identical entries, so which one made no difference.";

  it.each<[string, Record<string, unknown>]>([
    ["wanderlog_annotate_place", { place: "1st hotel", note: "x" }],
  ])("%s says either would do", async (tool, args) => {
    const w = await toolWorld(tripWith(S.hotels, [inn(1), inn(2)]));

    const reply = await w.call(tool, { trip_key: KEY, ...args });

    expect(reply.text).toContain(either);
  });

  const flight = (id: number, confirmationNumber: string) => ({
    id,
    type: "flight",
    flightInfo: { airline: { iata: "TP" }, number: 1 },
    depart: { date: "2026-05-03" },
    arrive: {},
    confirmationNumber,
  });
  const edit = async (blocks: object[], ref: string) => {
    const w = await toolWorld(tripWith(S.flights, blocks));
    return w.call("wanderlog_edit_flight", { trip_key: KEY, flight: ref, notes: "x" });
  };

  it("edit_flight says either would do", async () => {
    const reply = await edit([flight(1, "a"), flight(2, "a")], "1st TP1");
    expect(reply.text).toContain(either);
  });

  it("edit_flight says when it cannot tell two apart", async () => {
    const reply = await edit([flight(1, "a"), flight(2, "b")], "last flight");
    expect(reply.text).toContain("[cannot be told apart here]");
    expect(reply.text).toContain("must be changed on wanderlog.com");
    expect(reply.text).not.toContain("1st last");
  });
});

describe("the third review", () => {
  const stay = { checkIn: "2026-05-01", checkOut: "2026-05-02" };
  const inn = (id: number, hotel: object = stay, name = "Inn") => ({
    ...placeBlock(id, name),
    hotel: { travelerNames: [], confirmationNumber: null, checkIn: null, checkOut: null, ...hotel },
  });
  const either = "made no difference";

  /** A trip whose hotel 2 has an expense against it. */
  function twoInnsOnePaid(): TripPlan {
    const trip = tripWith(S.hotels, [inn(1), inn(2)]);
    const expense = { id: 5, blockId: 2, description: "d", category: "lodging" };
    trip.itinerary.budget = {
      expenses: [{ ...expense, amount: { amount: 1, currencyCode: "USD" } }],
    };
    return trip;
  }

  const run = async (trip: TripPlan, tool: string, args: Record<string, unknown>) => {
    const w = await toolWorld(trip);
    const reply = await w.call(tool, { trip_key: KEY, ...args });
    return { ...reply, ops: w.fake.ops.flatMap((op) => op.ops) };
  };
  const remove = (trip: TripPlan, place_ref: string) =>
    run(trip, "wanderlog_remove_place", { place_ref });

  it("says which of two entries has an expense, and lets an ordinal choose", async () => {
    const { text } = await remove(twoInnsOnePaid(), "the hotel");
    const [first, second] = text.split("\n").slice(1);

    expect(first).toContain("(1st)");
    expect(first).not.toContain("expense");
    expect(second).toContain("(2nd) [has a linked expense]");
  });

  it.each([
    ["1st Inn", 0],
    ["2nd Inn", 1],
  ])("removes %j as filed, without saying either would do", async (ref, index) => {
    const { text, ops } = await remove(twoInnsOnePaid(), ref);

    expect(ops.map((op) => op.p)).toEqual([["itinerary", "sections", S.hotels, "blocks", index]]);
    expect(text).not.toContain(either);
  });

  it("offers an ordinal on what was typed for entries that look alike", async () => {
    const trip = tripWith(S.hotels, [inn(1), inn(2)]);
    const { text } = await remove(trip, "the hotel");

    expect(text).toContain('"1st the hotel" or "last the hotel"');
    expect((await remove(trip, "1st the hotel")).isError).toBe(false);
  });

  it("does not say either would do of a place that is no booking", async () => {
    const trip = tripWith(S.day1, [placeBlock(1, "Kiosk"), placeBlock(1, "Kiosk")]);
    must(trip.itinerary.sections[S.day1]).blocks = [
      placeBlock(1, "Kiosk"),
      { ...placeBlock(1, "Kiosk"), id: 2 },
    ];

    expect((await remove(trip, "1st Kiosk")).text).not.toContain(either);
  });

  it("does not say either would do when moving a block", async () => {
    const reply = await run(tripWith(S.hotels, [inn(1), inn(2)]), "wanderlog_move_block", {
      block: "1st hotel",
      position: 2,
    });

    expect(reply.text).not.toContain(either);
  });

  const hanoiHue = () => {
    const trip = tripWith(S.flights, [
      {
        id: 3,
        type: "flight",
        flightInfo: { airline: { iata: "VN" }, number: 1 },
        depart: { date: "2026-05-03", airport: { iata: "HAN", cityName: "Hanoi" } },
        arrive: { airport: { iata: "HUI", cityName: "Hue" } },
      },
    ]);
    trip.itinerary.sections.push({
      id: 77,
      type: "transit",
      mode: "placeList",
      heading: "Transit",
      date: null,
      blocks: [train(4, "Hanoi", "Hue")] as Block[],
    });
    return trip;
  };

  it.each(["Hanoi to Hue", "hanoi → hue"])("takes %j for the flight as for the train", (ref) => {
    const result = resolvePlaceRef(hanoiHue(), ref);

    expect(result.kind === "ambiguous" && result.candidates.map((c) => c.block.id)).toEqual([3, 4]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["wanderlog_remove_place", { place_ref: "the train" }, "Removed train Hanoi → Hue 2026-05-03"],
    ["wanderlog_remove_place", { place_ref: "the flight" }, "Removed flight VN 1 HAN → HUI"],
    ["wanderlog_move_block", { block: "the train", position: 1 }, "train Hanoi → Hue 2026-05-03"],
  ])("%s names the booking for %o", async (tool, args, named) => {
    const reply = await run(hanoiHue(), tool, args);

    expect(reply.text).toContain(named);
  });

  it("moves a hotel by place and names the stay", async () => {
    // In a day: move_place, like move_block, keeps what is in Hotels there
    const reply = await run(tripWith(S.day1, [inn(1)]), "wanderlog_move_place", {
      place_ref: "Inn",
      target_day: "2026-05-04",
    });

    expect(reply.text).toContain("Moved Inn (check-in 2026-05-01, check-out 2026-05-02) from");
  });

  it("tries ordinals on each entry's own name", () => {
    const trip = tripWith(S.hotels, [inn(1, {}), inn(2, {}), inn(3, {}, "Ritz")]);

    expect(offered(trip, "the hotel").notes).toEqual([
      ' [use "1st Inn"]',
      ' [use "2nd Inn"]',
      ' [use "Ritz"]',
    ]);
  });
});

describe("a name that starts with an ordinal", () => {
  it("is not given a second one", () => {
    const tried: string[] = [];
    const section = { type: "normal", mode: "placeList", heading: "", date: null, blocks: [] };
    const block = { type: "place", place: { name: "The Second Cup" } } as Block;
    retryAdvice(lisbonTrip(), [{ section, block } as never], "it", (ref) => {
      tried.push(ref);
      return { kind: "none" };
    });

    expect(tried).toContain("The Second Cup");
    expect(tried).not.toContain("1st The Second Cup");
  });
});
