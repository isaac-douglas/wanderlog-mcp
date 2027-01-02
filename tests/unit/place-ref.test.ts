import { describe, expect, it } from "vitest";
import { findUncounted, parseOrdinal, resolvePlaceRef } from "../../src/resolvers/place-ref.ts";
import type { TripPlan } from "../../src/types.ts";
import { isFlightBlock, isPlaceBlock, isTransitBlock } from "../../src/types.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { must } from "../support/must.ts";

describe("resolvePlaceRef", () => {
  it("resolves an exact place name on the queenstown fixture", () => {
    const result = resolvePlaceRef(queenstownTrip, "Queenstown Gardens");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    expect(result.match.section.heading).toBe("Places to visit");
    expect(isPlaceBlock(result.match.block)).toBe(true);
    if (isPlaceBlock(result.match.block)) {
      expect(result.match.block.place.name).toBe("Queenstown Gardens");
    }
  });

  it("matches case-insensitively", () => {
    const result = resolvePlaceRef(queenstownTrip, "queenstown gardens");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    if (isPlaceBlock(result.match.block)) {
      expect(result.match.block.place.name).toBe("Queenstown Gardens");
    }
  });

  it("matches a substring", () => {
    const result = resolvePlaceRef(queenstownTrip, "Gardens");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    if (isPlaceBlock(result.match.block)) {
      expect(result.match.block.place.name).toBe("Queenstown Gardens");
    }
  });

  it("resolves 'the hotel' on the queenstown fixture", () => {
    const result = resolvePlaceRef(queenstownTrip, "the hotel");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    expect(result.match.section.type).toBe("hotels");
    if (isPlaceBlock(result.match.block)) {
      expect(result.match.block.place.name).toBe("Rendezvous Heritage Hotel Queenstown");
    }
  });

  it("resolves 'the hotel' on the mixed-blocks fixture", () => {
    const result = resolvePlaceRef(mixedBlocksTrip, "the hotel");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    expect(result.match.section.type).toBe("hotels");
    if (isPlaceBlock(result.match.block)) {
      expect(result.match.block.place.name).toBe("Far East Village Hotel Tokyo, Asakusa");
    }
  });

  it("resolves 'the flight' on the mixed-blocks fixture", () => {
    const result = resolvePlaceRef(mixedBlocksTrip, "the flight");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    expect(result.match.section.type).toBe("flights");
    expect(result.match.block.type).toBe("flight");
    if (isFlightBlock(result.match.block)) {
      expect(result.match.block.flightInfo?.number).toBe(890);
    }
  });

  it("resolves 'the train' on the mixed-blocks fixture", () => {
    const result = resolvePlaceRef(mixedBlocksTrip, "the train");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    expect(result.match.section.type).toBe("transit");
    expect(result.match.block.type).toBe("train");
    if (isTransitBlock(result.match.block)) {
      expect(result.match.block.carrier).toBe("Odakyu Electric Railway");
    }
  });

  it("resolves a place by exact name on the mixed-blocks fixture", () => {
    const result = resolvePlaceRef(mixedBlocksTrip, "Sensō-ji");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    expect(result.match.section.date).toBe("2025-11-13");
    if (isPlaceBlock(result.match.block)) {
      expect(result.match.block.place.name).toBe("Sensō-ji");
    }
  });

  it("resolves a compound 'place on day N' reference", () => {
    const result = resolvePlaceRef(mixedBlocksTrip, "Sensō-ji on day 1");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    expect(result.match.section.date).toBe("2025-11-13");
  });

  it("returns none for a compound reference whose context excludes the match", () => {
    const result = resolvePlaceRef(mixedBlocksTrip, "Sensō-ji on day 2");
    expect(result.kind).toBe("none");
  });

  it("returns none for an empty reference", () => {
    expect(resolvePlaceRef(queenstownTrip, "").kind).toBe("none");
    expect(resolvePlaceRef(queenstownTrip, "   ").kind).toBe("none");
  });

  it("returns none for a reference that matches nothing", () => {
    const result = resolvePlaceRef(queenstownTrip, "nonexistent place name xyz123");
    expect(result.kind).toBe("none");
  });

  it("returns ambiguous when a substring matches multiple places", () => {
    const fixture: TripPlan = {
      ...queenstownTrip,
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "placeList",
            heading: "Cafes",
            date: null,
            blocks: [
              {
                id: 1001,
                type: "place",
                place: {
                  name: "Vudu Cafe & Larder",
                  place_id: "ChIJaaaa",
                },
              },
              {
                id: 1002,
                type: "place",
                place: {
                  name: "Bespoke Cafe",
                  place_id: "ChIJbbbb",
                },
              },
            ],
          },
        ],
      },
    };

    const result = resolvePlaceRef(fixture, "cafe");
    expect(result.kind).toBe("ambiguous");
    if (result.kind !== "ambiguous") return;
    expect(result.candidates.length).toBe(2);
    const names = result.candidates.map((c) => (isPlaceBlock(c.block) ? c.block.place.name : ""));
    expect(names).toContain("Vudu Cafe & Larder");
    expect(names).toContain("Bespoke Cafe");
  });

  it("returns the correct sectionIndex/blockIndex coordinates", () => {
    const result = resolvePlaceRef(queenstownTrip, "Queenstown Gardens");
    expect(result.kind).toBe("unique");
    if (result.kind !== "unique") return;
    const { sectionIndex, blockIndex } = result.match;
    const section = queenstownTrip.itinerary.sections[sectionIndex];
    expect(section).toBeDefined();
    const block = must(section).blocks[blockIndex];
    expect(block).toBeDefined();
    if (block && isPlaceBlock(block)) {
      expect(block.place.name).toBe("Queenstown Gardens");
    }
  });
});

function transitTrip(): TripPlan {
  return {
    itinerary: {
      sections: [
        {
          id: 1,
          type: "normal",
          mode: "placeList",
          heading: "Places to visit",
          date: null,
          blocks: [],
        },
        {
          id: 2,
          type: "transit",
          mode: "placeList",
          heading: "Transit",
          date: null,
          blocks: [
            { id: 10, type: "ferry", carrier: "CTM" },
            { id: 11, type: "bus", carrier: "FlixBus" },
          ],
        },
        {
          id: 3,
          type: "rentalCars",
          mode: "placeList",
          heading: "Rental cars",
          date: null,
          blocks: [{ id: 20, type: "rentalCar" }],
        },
      ],
    },
  } as unknown as TripPlan;
}

describe("resolvePlaceRef role keywords for transit/rental", () => {
  it("resolves 'the ferry' and 'the bus' to the right transit block", () => {
    const trip = transitTrip();
    const ferry = resolvePlaceRef(trip, "the ferry");
    expect(ferry.kind).toBe("unique");
    expect(ferry.kind === "unique" && ferry.match.block.id).toBe(10);
    const bus = resolvePlaceRef(trip, "the bus");
    expect(bus.kind === "unique" && bus.match.block.id).toBe(11);
  });
  it("resolves 'the rental car' and 'the car' to the rentalCars block", () => {
    const trip = transitTrip();
    for (const ref of ["the rental car", "the car"]) {
      const r = resolvePlaceRef(trip, ref);
      expect(r.kind === "unique" && r.match.block.id).toBe(20);
    }
  });
});

describe("resolvePlaceRef – matching", () => {
  const place = (id: number, name?: string) => ({
    id,
    type: "place",
    place: { name, place_id: `p${String(id)}` },
  });
  const section = (type: string, blocks: object[], date: string | null = null) => ({
    id: 0,
    type,
    mode: date ? "dayPlan" : "placeList",
    heading: "",
    date,
    blocks,
  });
  const tripOf = (...sections: object[]) =>
    ({ ...queenstownTrip, itinerary: { sections } }) as unknown as TripPlan;

  const trip = tripOf(
    section("hotels", [place(1, "Grand Hotel"), place(2, "Hotel Two")]),
    section("flights", [{ id: 3, type: "flight" }]),
    section("transit", []),
    section("transit", [
      { id: 4, type: "bus" },
      { id: 5, type: "train" },
      { id: 6, type: "ferry" },
    ]),
    section("rentalCars", [{ id: 7, type: "rentalCar" }]),
    section("normal", [
      place(8, "Roppongi Hills - Tokyo  City View"),
      place(9, "Cafe"),
      place(10, "Cafe Nero"),
      place(11),
      place(12, "  "),
      { id: 13, type: "note" },
      { id: 14, type: "place" },
    ]),
    section("normal", [place(15, "Cafe")], "2026-05-03"),
    section("normal", [], "2026-05-04"),
  );

  /** The ids a ref resolves to, in order. */
  function ids(ref: string, from = trip): number[] {
    const result = resolvePlaceRef(from, ref);
    if (result.kind === "none") return [];
    if (result.kind === "unique") return [result.match.block.id];
    return result.candidates.map((c) => c.block.id);
  }

  it.each<[string, number[]]>([
    ["hotel", [1, 2]],
    ["the hotel", [1, 2]],
    ["my hotel", [1, 2]],
    ["flight", [3]],
    ["the flight", [3]],
    ["my flight", [3]],
    ["train", [5]],
    ["the train", [5]],
    ["my train", [5]],
    ["ferry", [6]],
    ["the ferry", [6]],
    ["my ferry", [6]],
    ["bus", [4]],
    ["the bus", [4]],
    ["my bus", [4]],
    ["rental car", [7]],
    ["the rental car", [7]],
    ["the car", [7]],
    ["my car", [7]],
    ["my rental car", [7]],
    ["roppongi hills tokyo city view", [8]],
    ["  Roppongi—Hills–Tokyo\tCity-View ", [8]],
    ["cafe", [9, 15]],
    ["Cafe Nero", [10]],
    ["caf", [9, 10, 15]],
    ["1st caf", [9]],
    ["last caf", [15]],
    ["cafe on day 1", [15]],
    ["cafe on day 2", []],
    ["cafe on nowhere", []],
    ["zzz on day 1", []],
    ["1st zzz", []],
    ["last zzz", []],
    ["4th caf", []],
    ["", []],
    ["-", []],
  ])("%j finds %j", (ref, expected) => {
    expect(ids(ref)).toEqual(expected);
  });

  it("finds nothing when the role has no block or the trip no sections", () => {
    expect(ids("hotel", tripOf(section("normal", [place(1, "Inn")])))).toEqual([]);
    expect(ids("train", tripOf(section("transit", [{ id: 1, type: "bus" }])))).toEqual([]);
    expect(ids("anything", tripOf())).toEqual([]);
  });

  it("only takes transit roles from transit sections", () => {
    const stray = tripOf(
      section("normal", [
        { id: 1, type: "train" },
        { id: 2, type: "ferry" },
        { id: 3, type: "bus" },
      ]),
    );
    expect(["train", "ferry", "bus"].map((ref) => ids(ref, stray))).toEqual([[], [], []]);
  });

  it("falls back to place names when no role section exists", () => {
    expect(ids("bus", tripOf(section("normal", [place(1, "Bus Museum")])))).toEqual([1]);
  });

  it("reports the coordinates of a match", () => {
    expect(resolvePlaceRef(trip, "Cafe Nero")).toEqual({
      kind: "unique",
      match: {
        sectionIndex: 5,
        blockIndex: 2,
        section: trip.itinerary.sections[5],
        block: must(trip.itinerary.sections[5]).blocks[2],
      },
    });
  });

  it("caps ambiguous candidates at ten", () => {
    const many = tripOf(
      section(
        "normal",
        Array.from({ length: 11 }, (_, i) => place(i, `Bar ${String(i)}`)),
      ),
    );
    expect(ids("bar", many)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("leaves places ambiguous when 'on May 4' can mean two years", () => {
    const long = tripOf(
      ...["2026-05-04", "2027-05-04"].map((date, i) => ({
        ...section("normal", [place(i, "Cafe")]),
        mode: "dayPlan" as const,
        date,
      })),
    );
    expect(resolvePlaceRef(long, "cafe on May 4").kind).toBe("ambiguous");
  });

  it("lets an exact name beat an ordinal, a role word and a day", () => {
    const names = ["First Street", "Cup", "First Cup", "The Hotel", "Dinner on day 1", "Dinner"];
    const named = tripOf(
      section(
        "hotels",
        names.map((name, i) => place(i, name)),
      ),
    );
    expect(ids("first cup", named)).toEqual([2]);
    expect(ids("the hotel", named)).toEqual([3]);
    expect(ids("dinner on day 1", named)).toEqual([4]);
  });

  it("reads a partial name that starts with an ordinal word as a name", () => {
    const cups = tripOf(
      section("normal", [place(1, "Cup A"), place(2, "Cup B"), place(3, "Second Cup Coffee")]),
    );
    expect(ids("second cup", cups)).toEqual([2, 3]);
    expect(ids("2nd cup", cups)).toEqual([2]);
  });

  it("finds nothing when nothing comes before 'on', though the day holds one place", () => {
    const oneThatDay = tripOf({
      ...section("normal", [place(1, "Kiosk")], "2026-05-01"),
      mode: "dayPlan" as const,
    });
    expect(ids("kiosk on day 1", oneThatDay)).toEqual([1]);
    expect(ids(" on day 1", oneThatDay)).toEqual([]);
  });

  const stay = (id: number, checkIn?: string, checkOut?: string, name = `Inn ${String(id)}`) => ({
    ...place(id, name),
    hotel: { checkIn: checkIn ?? null, checkOut: checkOut ?? null },
  });
  // Filed out of order, as Wanderlog keeps them in the order they were added
  const stays = tripOf(
    section("hotels", [{ id: 9, type: "note" }, stay(3, "2026-05-05", "2026-05-06")]),
    section("hotels", [stay(1, "2026-05-01", "2026-05-03"), stay(2, "2026-05-03", "2026-05-05")]),
    section("normal", [], "2026-05-01"),
    section("normal", [], "2026-05-03"),
    section("normal", [], "2026-05-04"),
  );

  it.each<[string, number[]]>([
    ["the hotel", [1, 2, 3]],
    ["1st hotel", [1]],
    ["the second hotel", [2]],
    ["my last hotel", [3]],
    ["last hotel", [3]],
    ["4th hotel", []],
    ["the hotel on day 1", [1]],
    ["the hotel on day 2", [1, 2]],
    ["the hotel on day 3", [2]],
    ["the hotel on 2026-05-06", [3]],
    ["the hotel on day 9", []],
    ["last hotel on day 2", [2]],
  ])("counts stays by date: %j finds %j", (ref, expected) => {
    expect(ids(ref, stays)).toEqual(expected);
  });

  it("cannot order stays when one has no check-in, or two share it", () => {
    const undated = tripOf(section("hotels", [stay(1), stay(2, "2026-05-01")]));
    expect(ids("1st hotel", undated)).toEqual([2, 1]);
    expect(ids("last hotel", undated)).toEqual([2, 1]);
    expect(ids("3rd hotel", undated)).toEqual([]);
    const twins = tripOf(section("hotels", [stay(1, "2026-05-01"), stay(2, "2026-05-01")]));
    expect(ids("last hotel", twins)).toEqual([1, 2]);
  });

  it("finds a stay by the one date it has", () => {
    const one = tripOf(
      section("hotels", [stay(1, undefined, "2026-05-03"), stay(2, "2026-05-04"), stay(3)]),
    );
    expect(ids("hotel on 2026-05-03", one)).toEqual([1]);
    expect(ids("hotel on 2026-05-04", one)).toEqual([2]);
  });

  it("finds legs and rental cars on the days they cover", () => {
    const leg = (id: number, type: string, from: string, to: string) => ({
      id,
      type,
      depart: { date: from },
      arrive: { date: to },
    });
    const car = { pickUp: { date: "2026-05-01" }, dropOff: { date: "2026-05-04" } };
    const bookings = tripOf(
      section("transit", [
        leg(1, "train", "2026-05-01", "2026-05-02"),
        leg(2, "train", "2026-05-04", "2026-05-04"),
      ]),
      section("rentalCars", [{ id: 3, type: "rentalCar", ...car }]),
      section("flights", [{ id: 4, type: "flight", depart: { date: "2026-05-01" } }]),
    );
    expect(ids("the train", bookings)).toEqual([1, 2]);
    expect(ids("the train on 2026-05-02", bookings)).toEqual([1]);
    expect(ids("the car on 2026-05-03", bookings)).toEqual([3]);
    expect(ids("the flight on 2026-05-02", bookings)).toEqual([]);
    expect(ids("flights", bookings)).toEqual([4]);
  });

  it.each<[string, string[], number[]]>([
    ["last tour", ["Blast Tour", "Bike Tour"], [1]],
    ["1st cafe", ["Cafe A", "21st Cafe"], [0]],
    ["1st street", ["Main Street", "41st Street Station"], [0]],
    ["last cafe", ["Last Cafe Standing", "Cafe Z"], [1, 0]],
    ["first cafe", ["Cafe A", "First Cafe Rouge"], [0, 1]],
    ["first cafe", ["First Cafe", "Cafe A"], [0]],
    ["3rd cafe", ["Cafe A", "3rd Cafe Bar"], [1]],
    ["the last tour", ["Bike Tour", "The Last Tour"], [1]],
    ["last hotel", ["The Last Hotel Annex"], [0]],
    ["the last tour", ["Last Tour", "Bike Tour"], [0]],
    ["1st c.fe", ["cafe", "1st c.fe bar"], [1]],
    ["1st art", ["1st artéa", "1st arte\u0301"], [0]],
  ])("reads %j among %j", (ref, names, expected) => {
    const list = tripOf(
      section(
        "normal",
        names.map((name, i) => place(i, name)),
      ),
    );
    expect(ids(ref, list)).toEqual(expected);
  });

  it("returns both the stay counted and the name that reads the same", () => {
    const chain = tripOf(section("hotels", [stay(1, "2026-05-01")]), {
      ...section("normal", [place(2, "First Hotel Reisen")]),
    });
    expect(ids("first hotel", chain)).toEqual([1, 2]);
  });

  it.each([" on day 1", "- on day 1", "  on  2026-05-03"])("finds nothing in %j", (ref) => {
    expect(ids(ref)).toEqual([]);
  });

  const named = (...names: string[]) =>
    tripOf(
      section(
        "normal",
        names.map((name, i) => place(i, name)),
      ),
    );

  it.each<[string, string[], number[]]>([
    ["the last bus", ["Columbus Monument"], []],
    ["bus", ["Columbus Monument", "Bus Museum"], [1]],
    ["the last car", ["Carmo Convent"], []],
    ["my car", ["Carmo Convent", "Car Museum"], []],
    ["car", ["Car Museum"], [0]],
    ["train", ["Trainspotting Bar"], []],
    ["ferry", ["Ferryman"], []],
    ["hotel", ["Hotelito"], []],
    ["flight", ["Flightless Bird Farm"], []],
    ["the car on day 1", ["Car Museum"], []],
  ])("matches the kind word %j among %j only as a word", (ref, names, expected) => {
    expect(ids(ref, named(...names))).toEqual(expected);
  });

  it("takes 'car' for the rental car, not a name that contains it", () => {
    const rentals = tripOf(
      section("rentalCars", [
        { id: 1, type: "rentalCar" },
        { id: 2, type: "rentalCar", confirmationNumber: "b" },
      ]),
      section("normal", [place(3, "Carmo Convent")]),
    );
    for (const ref of ["car", "the last car", "last car", "my car"]) {
      expect(ids(ref, rentals)).toEqual([1, 2]);
    }
  });

  const stop = (name: string) => ({ place: { name, place_id: name } });
  const way = (id: number, type: string, from: string, to: string, extra: object = {}) => ({
    id,
    type,
    depart: { ...stop(from), date: "2026-05-01" },
    arrive: stop(to),
    ...extra,
  });
  const ways = tripOf(
    section("transit", [
      way(1, "train", "Paris Gare de Lyon", "Lyon Part-Dieu", { carrier: "SNCF" }),
      way(2, "train", "Lyon Part-Dieu", "Nice Ville", { carrier: "SNCF" }),
      way(3, "bus", "Road to Hana", "Kahului", { carrier: "Maui Bus" }),
      { id: 4, type: "ferry" },
    ]),
    section("rentalCars", [
      { id: 5, type: "rentalCar", pickUp: stop("Nice Airport"), dropOff: stop("Monaco") },
    ]),
    section("flights", [
      {
        id: 6,
        type: "flight",
        flightInfo: { airline: { iata: "AF" }, number: 12 },
        depart: { airport: { iata: "CDG" } },
        arrive: { airport: { iata: "NCE" } },
      },
    ]),
    section("normal", [place(7, "SNCF Museum"), { id: 8, type: "note" }]),
  );

  it.each<[string, number[]]>([
    ["Paris to Lyon", [1]],
    ["paris → lyon", [1]],
    ["Paris -> Lyon", [1]],
    ["Lyon to Nice", [2]],
    ["road to hana to kahului", [3]],
    ["Nice to Monaco", [5]],
    ["sncf train", [1, 2]],
    ["sncf", [1, 2, 7]],
    ["maui bus", [3]],
    ["2nd sncf train", [1, 2]],
    ["sncf train on 2026-05-01", [1, 2]],
    ["AF12", [6]],
    ["af 012", [6]],
    ["flight af12", [6]],
    ["CDG-NCE", [6]],
    ["cdg to nce", [6]],
    ["CDG → NCE", [6]],
    ["Lyon to Paris", []],
    ["to Lyon", []],
    ["Paris to", []],
    ["cdgnce", []],
    ["AF13", []],
    ["BA12", []],
  ])("finds a booking by what it is: %j finds %j", (ref, expected) => {
    expect(ids(ref, ways)).toEqual(expected);
  });

  it.each<[string, string, string[], number[]]>([
    ["no start anchor", "party on nye 2026-12-31", ["Party on NYE 2026-12-31 Dinner"], [0]],
    ["no end anchor", "party on 2026-12-31 din", ["Party on 2026-12-31 Dinner"], [0]],
    ["a day the trip lacks", "inn on day 9", ["Inn on Day 9 Street"], []],
    ["brackets", "first cafe (rouge)", ["Cafe (Rouge)", "The First Cafe (Rouge) Bar"], [0, 1]],
  ])("reads %s: %j among %j", (_what, ref, names, expected) => {
    const short = named(...names);
    short.itinerary.sections.push(section("normal", [], "2026-05-03") as never);
    expect(ids(ref, short)).toEqual(expected);
  });

  it("lists an undated stay after the dated ones, and reads a date with a space after it", () => {
    const stays = tripOf(
      section("hotels", [stay(1), stay(2, "2026-05-01")]),
      section("flights", [{ id: 3, type: "flight", depart: { date: "2026-05-02" } }]),
    );
    expect(ids("hotel", stays)).toEqual([2, 1]);
    expect(ids("flight on 2026-05-02 ", stays)).toEqual([3]);
  });

  it("cannot order flights on one day unless both have different times", () => {
    const at = (id: number, time?: string) => ({
      id,
      type: "flight",
      depart: { date: "2026-05-01", ...(time && { time }) },
    });
    const of = (...blocks: object[]) => tripOf(section("flights", blocks));
    expect(ids("last flight", of(at(1, "09:00"), at(2)))).toHaveLength(2);
    expect(ids("1st flight", of(at(1, "09:00"), at(2)))).toHaveLength(2);
    expect(
      ids("last flight", of(at(1, "09:00"), { ...at(2, "09:00"), confirmationNumber: "x" })),
    ).toEqual([1, 2]);
    expect(ids("last flight", of(at(1, "09:00"), at(2, "09:00")))).toEqual([2]);
    expect(ids("last flight", of(at(1, "09:00"), at(2, "17:00")))).toEqual([2]);
  });

  it("lists a stay once when the count and its name both reach it", () => {
    const chain = tripOf(
      section("hotels", [stay(1), stay(2, undefined, undefined, "First Hotel Reisen")]),
    );
    expect(ids("first hotel", chain)).toEqual([1, 2]);
  });

  it.each([
    ["stryker was here!", [""]],
    ["abc 1", ["abc"]],
    [" on day 1", ["Salon day 1"]],
  ])("finds nothing for %j among %j", (ref, names) => {
    const trip = named(...names);
    trip.itinerary.sections.push(
      section("normal", [{ id: 9, type: "note" }], "2026-05-03") as never,
    );
    expect(ids(ref, trip)).toEqual([]);
  });

  it("does not take a note for the booking", () => {
    const notes = tripOf(section("hotels", [{ id: 9, type: "note" }]));
    expect(ids("the hotel", notes)).toEqual([]);
  });

  it("prefers a whole name over a partial one when counting or narrowing by day", () => {
    const cups = tripOf({
      ...section("normal", [place(1, "Cup A"), place(2, "Cup"), place(3, "Second Cup")]),
      mode: "dayPlan" as const,
      date: "2026-05-03",
    });
    expect(ids("1st cup", cups)).toEqual([2]);
    expect(ids("second cup on day 1", cups)).toEqual([3]);
    expect(ids("second  cup   on \t day 1", cups)).toEqual([3]);
    expect(ids("cup on day 1", cups)).toEqual([2]);
  });

  it("skips a note to find the flight or the rental car", () => {
    const bookings = tripOf(
      section("flights", [
        { id: 9, type: "note" },
        { id: 1, type: "flight" },
      ]),
      section("rentalCars", [
        { id: 8, type: "note" },
        { id: 2, type: "rentalCar" },
      ]),
    );
    expect(ids("the flight", bookings)).toEqual([1]);
    expect(ids("the car", bookings)).toEqual([2]);
  });

  it("finds nothing for a day outside the trip, and reads other words after 'on' as a name", () => {
    expect(ids("cafe on june 1")).toEqual([]);
    expect(ids("cafe on 2027-01-01")).toEqual([]);
    expect(ids("cafe on day 99")).toEqual([]);
    const avon = tripOf(section("normal", [place(1, "Stratford on Avon Theatre")]));
    expect(ids("stratford on avon", avon)).toEqual([1]);
  });

  it("understands an ISO date after 'on'", () => {
    expect(ids("cafe on 2026-05-03")).toEqual([15]);
  });

  it("finds a place whose name contains ' on '", () => {
    const avon = tripOf(section("normal", [place(1, "Stratford on Avon")]));
    expect(ids("Stratford on Avon", avon)).toEqual([1]);
  });

  it("finds a place whose name starts with an ordinal word", () => {
    const cup = tripOf(section("normal", [place(1, "Second Cup")]));
    expect(ids("Second Cup", cup)).toEqual([1]);
  });

  it("cannot say which undated hotel is last", () => {
    expect(ids("last hotel")).toEqual([1, 2]);
  });
});

describe("parseOrdinal – every form", () => {
  it.each([
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
    "sixth",
    "seventh",
    "eighth",
    "ninth",
    "tenth",
  ])("reads %s", (word) => {
    const position = [
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
      "sixth",
      "seventh",
      "eighth",
      "ninth",
      "tenth",
    ].indexOf(word);
    expect(parseOrdinal(`${word}   x y`)).toEqual({ position: position + 1, rest: "x y" });
  });

  it.each<[string, object | null]>([
    ["1st  x", { position: 1, rest: "x" }],
    ["last   x ", { position: "last", rest: "x" }],
    ["1st x ", { position: 1, rest: "x" }],
    ["first x ", { position: 1, rest: "x" }],
    ["0th x", null],
    ["1x y", null],
    ["a 1st x", null],
    ["1stx", null],
    ["9 first x", null],
    ["eleventh x", null],
    ["blast x", null],
  ])("reads %j", (ref, expected) => {
    expect(parseOrdinal(ref)).toEqual(expected);
  });
});

describe("a part of a name", () => {
  const find = (name: string, ref: string) =>
    resolvePlaceRef(
      {
        itinerary: {
          sections: [
            {
              type: "normal",
              mode: "placeList",
              heading: "",
              blocks: [{ id: 1, type: "place", place: { name, place_id: "1" } }],
            },
          ],
        },
      } as unknown as TripPlan,
      ref,
    ).kind;

  it.each([
    ["Milestone Cafe", "mile"],
    ["Milestone Cafe", "caf"],
    ["L'Arche", "arche"],
    ["Sensō-ji", "ji"],
    ["Bar (Annex)", "(annex"],
    ["東京タワー", "タワー"],
    ["浅草寺", "草"],
    ["Cafe東京", "東京"],
    ["東京Tower", "tower"],
  ])("finds %j by %j, where a word starts", (name, ref) => {
    expect(find(name, ref)).toBe("unique");
  });

  it.each([
    ["Milestone Cafe", "one"],
    ["Airport", "port"],
    ["21st Amendment", "1st"],
    ["Cafe", "f."],
  ])("does not find %j by %j from inside a word", (name, ref) => {
    expect(find(name, ref)).toBe("none");
  });
});

describe("names that differ only in what is passed over", () => {
  const named = (...names: (string | undefined)[]) =>
    ({
      itinerary: {
        sections: [
          {
            type: "normal",
            mode: "placeList",
            heading: "Places to visit",
            blocks: names.map((name, id) => ({ id, type: "place", place: { name } })),
          },
        ],
      },
    }) as unknown as TripPlan;

  it("goes by the accents as written before passing them over", () => {
    expect(resolvePlaceRef(named("Cafe Luz", "Café Luz"), "cafe luz")).toMatchObject({
      kind: "unique",
      match: { blockIndex: 0 },
    });
  });

  it("does the same where no word is read as a count", () => {
    expect(findUncounted(named("Cafe Luz", "Café Luz"), "cafe luz")).toMatchObject([
      { blockIndex: 0 },
    ]);
  });

  it("finds no place without a name by words", () => {
    expect(resolvePlaceRef(named(undefined), "here")).toEqual({ kind: "none" });
  });
});
