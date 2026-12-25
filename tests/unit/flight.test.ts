import { describe, expect, it } from "vitest";
import type { CacheEntry } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { formatTrip } from "../../src/formatters/trip-summary.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { resolveFlightRef } from "../../src/resolvers/flight-ref.ts";
import { describeFlight, parseFlightCode } from "../../src/resolvers/booking.ts";
import { addFlight } from "../../src/tools/add-flight.ts";
import { editFlight } from "../../src/tools/edit-flight.ts";
import type { FlightBlock, TripPlan } from "../../src/types.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";
import { must } from "../support/must.ts";

function makeFakeContext(trip: TripPlan) {
  const entry: Pick<CacheEntry, "snapshot" | "version" | "geos"> = {
    snapshot: structuredClone(trip),
    version: 1,
    geos: [],
  };
  const submittedOps: Json0Op[][] = [];
  const client = {
    isSubscribed: true,
    version: 1,
    submit(ops: Json0Op[]) {
      submittedOps.push(ops);
      this.version += 1;
      return Promise.resolve();
    },
  };
  const ctx = {
    userId: 42,
    pool: { get: () => client },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_tripKey: string, ops: Json0Op[]) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;
  return { ctx, submittedOps, currentTrip: () => entry.snapshot };
}

function flightsOf(trip: TripPlan): FlightBlock[] {
  const section = trip.itinerary.sections.find((s) => s.type === "flights");
  return (section?.blocks ?? []) as FlightBlock[];
}

function tripWithoutFlights(): TripPlan {
  const trip = structuredClone(mixedBlocksTrip);
  trip.itinerary.sections = trip.itinerary.sections.filter((s) => s.type !== "flights");
  return trip;
}

function flight(id: number, iata: string, number: number, date: string, extra = {}): FlightBlock {
  return {
    id,
    type: "flight",
    flightInfo: { airline: { iata, name: `${iata} Airways` }, number },
    depart: { date, time: "07:45", airport: { iata: "EWR", name: "Newark", cityName: "Newark" } },
    arrive: { date, time: "09:29", airport: { iata: "YYZ", name: "Pearson", cityName: "Toronto" } },
    ...extra,
  };
}

function tripWithFlights(...blocks: FlightBlock[]): TripPlan {
  const trip = tripWithoutFlights();
  trip.itinerary.sections.splice(1, 0, {
    id: 222,
    type: "flights",
    mode: "placeList",
    heading: "Flights",
    date: null,
    blocks,
  });
  return trip;
}

const UA3553 = {
  trip_key: "trip",
  airline: "United Airlines",
  flight_number: "UA 3553",
  depart_airport: "ewr",
  depart_date: "2027-01-28",
  depart_time: "07:45",
  arrive_airport: "YYZ",
  arrive_date: "2027-01-28",
  arrive_time: "09:29",
};

describe("addFlight", () => {
  it("appends to the existing Flights section, reusing known airline/airport metadata", async () => {
    const fake = makeFakeContext(mixedBlocksTrip);

    const result = await addFlight(fake.ctx, {
      trip_key: "trip",
      airline: "nh",
      flight_number: "891",
      depart_airport: "HND",
      depart_date: "2025-11-15",
      depart_time: "21:55",
      arrive_airport: "SYD",
      arrive_date: "2025-11-16",
      arrive_time: "09:20",
      confirmation_number: "XYZ789",
      notes: "Seat 32A",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("NH 891");
    expect(fake.submittedOps).toHaveLength(1);
    expect(must(fake.submittedOps[0]?.[0]).p).toEqual(["itinerary", "sections", 1, "blocks", 1]);
    const added = flightsOf(fake.currentTrip())[1] as FlightBlock & Record<string, unknown>;
    expect(added).toMatchObject({
      type: "flight",
      flightInfo: { airline: { iata: "NH", name: "ANA (All Nippon Airways)" }, number: 891 },
      depart: {
        date: "2025-11-15",
        time: "21:55",
        airport: { iata: "HND", name: "Haneda Airport", cityName: "Tokyo" },
      },
      arrive: {
        date: "2025-11-16",
        time: "09:20",
        airport: { iata: "SYD", name: "Sydney Airport", cityName: "Sydney" },
      },
      confirmationNumber: "XYZ789",
      addedBy: { type: "user", userId: 42 },
      text: { ops: [{ insert: "Seat 32A\n" }] },
      attachments: [],
    });
    expect("travelerNames" in added).toBe(false);
  });

  it("creates the Flights section after Notes when the trip has none", async () => {
    const fake = makeFakeContext(tripWithoutFlights());

    const result = await addFlight(fake.ctx, UA3553);

    expect(result.isError).toBeUndefined();
    const sections = fake.currentTrip().itinerary.sections;
    expect(sections[1]).toMatchObject({ type: "flights", mode: "placeList", heading: "Flights" });
    const [added] = flightsOf(fake.currentTrip());
    expect(must(added).flightInfo).toEqual({
      airline: { iata: "UA", name: "United Airlines" },
      number: 3553,
    });
    expect(must(added).depart).toEqual({
      date: "2027-01-28",
      time: "07:45",
      airport: { iata: "EWR" },
    });
    expect(must(added?.arrive).airport).toEqual({ iata: "YYZ" });
    expect("confirmationNumber" in must(added)).toBe(false);
  });

  it("accepts a westbound arrival at an earlier local time", async () => {
    const fake = makeFakeContext(mixedBlocksTrip);
    const result = await addFlight(fake.ctx, {
      ...UA3553,
      airline: "QF",
      flight_number: "11",
      depart_airport: "SYD",
      depart_time: "10:00",
      arrive_airport: "LAX",
      arrive_time: "06:00",
    });
    expect(result.isError).toBeUndefined();
  });

  it("rejects an arrival more than a day before departure and mismatched airline codes", async () => {
    const fake = makeFakeContext(mixedBlocksTrip);

    const early = await addFlight(fake.ctx, { ...UA3553, arrive_date: "2027-01-26" });
    expect(early.isError).toBe(true);
    expect(must(early.content[0]).text).toContain("more than 24 hours before depart");

    const mismatch = await addFlight(fake.ctx, { ...UA3553, airline: "DL" });
    expect(mismatch.isError).toBe(true);
    expect(must(mismatch.content[0]).text).toContain("airline code UA, but airline is DL");

    const badNumber = await addFlight(fake.ctx, { ...UA3553, flight_number: "UA-ABC" });
    expect(badNumber.isError).toBe(true);
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("editFlight", () => {
  it("updates times and confirmation number while preserving the rest of the block", async () => {
    const original = flight(700, "UA", 3553, "2027-01-28", {
      confirmationNumber: "OLD123",
      travelerNames: ["Harsh"],
      importedFrom: { source: "email" },
      attachments: [{ id: "a1" }],
    });
    const fake = makeFakeContext(tripWithFlights(original));

    const result = await editFlight(fake.ctx, {
      trip_key: "trip",
      flight: "UA3553",
      depart_time: "08:05",
      arrive_time: "09:49",
      confirmation_number: "NEW456",
    });

    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain("conf. NEW456");
    expect(fake.submittedOps[0]).toEqual([
      { p: ["itinerary", "sections", 1, "blocks", 0, "depart", "time"], oi: "08:05", od: "07:45" },
      { p: ["itinerary", "sections", 1, "blocks", 0, "arrive", "time"], oi: "09:49", od: "09:29" },
      {
        p: ["itinerary", "sections", 1, "blocks", 0, "confirmationNumber"],
        oi: "NEW456",
        od: "OLD123",
      },
    ]);
    const [updated] = flightsOf(fake.currentTrip());
    expect(updated).toEqual({
      ...original,
      depart: { ...original.depart, time: "08:05" },
      arrive: { ...original.arrive, time: "09:49" },
      confirmationNumber: "NEW456",
    });
  });

  it("replaces the airport object and adds notes to a block without text", async () => {
    const fake = makeFakeContext(tripWithFlights(flight(700, "UA", 3553, "2027-01-28")));

    const result = await editFlight(fake.ctx, {
      trip_key: "trip",
      flight: "ewr-yyz",
      arrive_airport: "yyz",
      depart_airport: "lga",
      notes: "Gate C",
    });

    expect(result.isError).toBeUndefined();
    const [updated] = flightsOf(fake.currentTrip());
    expect(must(updated?.depart).airport).toEqual({ iata: "LGA" });
    expect(must(updated?.arrive).airport).toEqual({
      iata: "YYZ",
      name: "Pearson",
      cityName: "Toronto",
    });
    expect((updated as { text?: unknown }).text).toEqual({ ops: [{ insert: "Gate C\n" }] });
    expect(formatTrip(fake.currentTrip(), "detailed")).toContain("📝 Gate C");
  });

  it("rejects an ambiguous reference without mutating, and resolves refinements", async () => {
    const trip = tripWithFlights(
      flight(701, "UA", 3553, "2027-02-04"),
      flight(700, "UA", 3553, "2027-01-28"),
    );
    const fake = makeFakeContext(trip);

    const ambiguous = await editFlight(fake.ctx, {
      trip_key: "trip",
      flight: "UA 3553",
      confirmation_number: "X",
    });
    expect(ambiguous.isError).toBe(true);
    expect(must(ambiguous.content[0]).text).toContain(
      'The flight reference "UA 3553" is ambiguous',
    );
    expect(must(ambiguous.content[0]).text).toContain("1. UA 3553 EWR → YYZ 2027-01-28 07:45");
    expect(fake.submittedOps).toHaveLength(0);

    const byDate = resolveFlightRef(trip, "UA3553 on 2027-02-04");
    expect(byDate.kind === "unique" && byDate.match.block.id).toBe(701);
    const first = resolveFlightRef(trip, "1st flight");
    expect(first.kind === "unique" && first.match.block.id).toBe(700);
    expect(resolveFlightRef(trip, "the flight").kind).toBe("ambiguous");
  });

  it("reports an unknown flight and validates the merged chronology", async () => {
    const fake = makeFakeContext(tripWithFlights(flight(700, "UA", 3553, "2027-01-28")));

    const unknown = await editFlight(fake.ctx, {
      trip_key: "trip",
      flight: "DL 1710",
      depart_time: "08:00",
    });
    expect(unknown.isError).toBe(true);
    expect(must(unknown.content[0]).text).toContain('No flight matching "DL 1710"');

    const backwards = await editFlight(fake.ctx, {
      trip_key: "trip",
      flight: "UA3553",
      arrive_date: "2027-01-26",
    });
    expect(backwards.isError).toBe(true);

    const empty = await editFlight(fake.ctx, { trip_key: "trip", flight: "UA3553" });
    expect(empty.isError).toBe(true);
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("parseFlightCode", () => {
  it.each([
    ["3553", { number: "3553" }],
    ["105", { number: "105" }],
    ["7", { number: "7" }],
    ["0042", { number: "42" }],
    ["0", { number: "0" }],
    ["15a", { number: "15a" }],
    ["UA 3553", { airline: "ua", number: "3553" }],
    ["ua-0042", { airline: "ua", number: "42" }],
    ["U2 1", { airline: "u2", number: "1" }],
    ["3K512b", { airline: "3k", number: "512b" }],
    ["12345", null],
    ["35ab", null],
    ["ua", null],
    ["ua12345", null],
    ["ua12ab", null],
    ["ual12", null],
    ["x ua12", null],
    ["ua12!", null],
    ["!12", null],
    ["12!", null],
  ])("parses %j", (input, expected) => {
    expect(parseFlightCode(input)).toEqual(expected);
  });
});

describe("describeFlight", () => {
  it.each<[string, Partial<FlightBlock>, string]>([
    ["a full booking", flight(1, "UA", 3553, "2027-01-28"), "UA 3553 EWR → YYZ 2027-01-28 07:45"],
    ["only an airline name", { flightInfo: { airline: { name: "United" } } }, "United ? → ?"],
    ["only a number", { flightInfo: { number: 0 } }, "0 ? → ?"],
    ["nothing", {}, "flight ? → ?"],
    ["empty endpoints", { depart: {}, arrive: {} }, "flight ? → ?"],
    ["a time without a date", { depart: { time: "07:45" } }, "flight ? → ? 07:45"],
    ["a date without a time", { depart: { date: "2027-01-28" } }, "flight ? → ? 2027-01-28"],
  ])("labels %s", (_name, block, expected) => {
    expect(describeFlight({ id: 1, type: "flight", ...block })).toBe(expected);
  });
});

describe("resolveFlightRef – matching", () => {
  const leg = (id: number, over: Partial<FlightBlock>): FlightBlock => ({
    id,
    type: "flight",
    ...over,
  });
  const route = (from: string, to: string) => ({
    depart: { airport: { iata: from } },
    arrive: { airport: { iata: to } },
  });

  /** The ids a ref resolves to, in order. */
  function ids(trip: TripPlan, ref: string): number[] {
    const result = resolveFlightRef(trip, ref);
    if (result.kind === "none") return [];
    if (result.kind === "unique") return [result.match.block.id];
    return result.candidates.map((c) => c.block.id);
  }

  const trip = tripWithFlights(
    // Deliberately out of departure order; 2 and 3 share a date.
    flight(3, "UA", 3553, "2027-02-02", { ...route("YYZ", "EWR") }),
    flight(1, "UA", 100, "2027-01-28"),
    flight(2, "AC", 3553, "2027-02-02"),
  );
  must(trip.itinerary.sections[1]).blocks[0] = {
    ...(must(trip.itinerary.sections[1]).blocks[0] as FlightBlock),
    depart: { date: "2027-02-02", time: "09:00", airport: { iata: "YYZ" } },
  };

  it.each<[string, number[]]>([
    ["flight", [1, 2, 3]],
    ["  The   Flight ", [1, 2, 3]],
    ["my flight", [1, 2, 3]],
    ["flights", [1, 2, 3]],
    ["1st flight", [1]],
    ["second flight", [2]],
    ["last flight", [3]],
    ["4th flight", []],
    ["3553", [2, 3]],
    ["flight 3553", [2, 3]],
    ["flight   UA-3553", [3]],
    ["ua 0100", [1]],
    ["ua flight 100", []],
    ["2nd 3553", [3]],
    ["LH 3553", []],
    ["9999", []],
    ["EWR-YYZ", [1, 2]],
    ["ewr - yyz", [1, 2]],
    ["ewr – yyz", [1, 2]],
    ["ewr — yyz", [1, 2]],
    ["ewr → yyz", [1, 2]],
    ["ewr->yyz", [1, 2]],
    ["ewr > yyz", [1, 2]],
    ["ewr to yyz", [1, 2]],
    ["ewrtoyyz", [1, 2]],
    ["yyz to ewr", [3]],
    ["ewr to ewr", []],
    ["xewr-yyz", []],
    ["ewr-yyzx", []],
    ["flight on 2027-02-02", [2, 3]],
    ["flight  on  2027-01-28", [1]],
    ["ua3553 on 2027-02-02", [3]],
    ["ua3553 on 2027-01-28", []],
    ["1st flight on 2027-02-02", [2]],
    ["flight on x2027-02-02", []],
    ["flight on 2027-02-02x", []],
    ["flight on someday", []],
    ["gibberish", []],
    ["", []],
    ["   ", []],
  ])("%j finds %j", (ref, expected) => {
    expect(ids(trip, ref)).toEqual(expected);
  });

  it("reports the coordinates of a match", () => {
    const result = resolveFlightRef(trip, "ua100");
    expect(result).toEqual({
      kind: "unique",
      match: {
        sectionIndex: 1,
        blockIndex: 1,
        section: trip.itinerary.sections[1],
        block: must(trip.itinerary.sections[1]).blocks[1],
      },
    });
  });

  it("resolves a day reference in the date filter", () => {
    expect(ids(tripWithFlights(flight(1, "UA", 1, "2025-11-14")), "flight on day 2")).toEqual([1]);
  });

  it("only considers flight blocks", () => {
    expect(ids(mixedBlocksTrip, "flight")).toEqual([893453814]);
  });

  it("caps ambiguous candidates at ten", () => {
    const many = tripWithFlights(
      ...Array.from({ length: 11 }, (_, i) => flight(i, "UA", i + 1, "2027-01-28")),
    );
    expect(ids(many, "flight")).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("copes with flights that lack details", () => {
    const sparse = tripWithFlights(
      leg(1, {}),
      leg(2, { flightInfo: {}, depart: {}, arrive: {} }),
      leg(3, { flightInfo: { number: "15A" }, ...route("EWR", "YYZ") }),
    );
    expect(ids(sparse, "ewr-yyz")).toEqual([3]);
    expect(ids(sparse, "15a")).toEqual([3]);
    expect(ids(sparse, "ua15a")).toEqual([]);
    expect(ids(sparse, "null")).toEqual([]);
    expect(ids(sparse, "flight")).toEqual([1, 2, 3]);
  });

  it("skips flights missing part of a route or an airline code", () => {
    const sparse = tripWithFlights(
      leg(1, { depart: {}, arrive: {} }),
      leg(2, { depart: { airport: {} }, arrive: { airport: {} } }),
      leg(3, { depart: { airport: { iata: "EWR" } } }),
      leg(4, { depart: { airport: { iata: "EWR" } }, arrive: {} }),
      leg(5, { depart: { airport: { iata: "EWR" } }, arrive: { airport: {} } }),
      leg(6, { flightInfo: { number: 5, airline: { name: "United" } } }),
    );
    expect(ids(sparse, "ewr-yyz")).toEqual([]);
    expect(ids(sparse, "ua5")).toEqual([]);
    expect(ids(sparse, "flight on 2027-01-28")).toEqual([]);
  });

  it("orders same-day flights by time, a missing time counting as midnight", () => {
    const at = (id: number, time?: string) =>
      leg(id, { depart: { date: "2027-01-28", ...(time && { time }) } });
    const sameDay = tripWithFlights(at(1, "00:01"), at(3, "00:00"), at(2));
    expect(ids(sameDay, "flight")).toEqual([3, 2, 1]);
    expect(ids(sameDay, "last flight")).toEqual([3, 2, 1]);
    expect(ids(tripWithFlights(at(1, "00:01"), at(3, "00:00")), "last flight")).toEqual([1]);
  });

  it("leaves flights ambiguous when 'on May 4' can mean two years", () => {
    const long = tripWithFlights(
      flight(1, "UA", 1, "2026-05-04"),
      flight(2, "UA", 1, "2027-05-04"),
    );
    long.itinerary.sections.push(
      ...["2026-05-04", "2027-05-04"].map((date, i) => ({
        id: 90 + i,
        type: "normal",
        mode: "dayPlan" as const,
        heading: "",
        date,
        blocks: [],
      })),
    );
    expect(resolveFlightRef(long, "UA1 on May 4")).toMatchObject({ kind: "ambiguous" });
  });

  it("sorts flights without a departure date after dated ones", () => {
    const mixed = tripWithFlights(leg(1, {}), flight(2, "UA", 1, "2027-01-28"));
    expect(ids(mixed, "flight")).toEqual([2, 1]);
    // The undated one could be before or after, so no ordinal can be trusted
    for (const ref of ["1st flight", "the second flight", "last flight"]) {
      expect(resolveFlightRef(mixed, ref).kind).toBe("ambiguous");
    }
    expect(ids(mixed, "3rd flight")).toEqual([]);
    expect(ids(tripWithFlights(leg(1, {})), "last flight")).toEqual([1]);
  });

  it("keeps undated flights in document order, after every dated one", () => {
    const mixed = tripWithFlights(
      leg(1, {}),
      flight(2, "UA", 1, "2027-01-28"),
      leg(3, { depart: {} }),
      flight(4, "UA", 1, "2026-12-31"),
    );
    expect(ids(mixed, "flight")).toEqual([4, 2, 1, 3]);
    expect(ids(mixed, "last flight")).toEqual([4, 2, 1, 3]);
  });

  it.each(["0042", "42", "042"])(
    "matches a flight number stored as 0042 when asked for %s",
    (ref) => {
      const padded = tripWithFlights(leg(1, { flightInfo: { number: "0042" } }));
      expect(ids(padded, ref)).toEqual([1]);
    },
  );
});
