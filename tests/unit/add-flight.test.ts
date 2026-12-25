import { describe, expect, it } from "vitest";
import { addFlight } from "../../src/tools/add-flight.ts";
import {
  resolveAirport,
  resolveFlightIdentity,
  validateFlightChronology,
} from "../../src/tools/flight-shared.ts";
import { anyId, KEY, lisbonTrip, S, blocksOf } from "../support/trips.ts";
import { failure, success, toolContext, reply } from "../support/tool-context.ts";

const BOOKING = {
  trip_key: KEY,
  airline: "tp",
  flight_number: "201",
  depart_airport: "lis",
  depart_date: "2026-05-05",
  depart_time: "10:00",
  arrive_airport: "ewr",
  arrive_date: "2026-05-05",
  arrive_time: "13:00",
};

describe("addFlight: what is sent and said", () => {
  it("appends the booking to the Flights section", async () => {
    const world = toolContext(lisbonTrip());

    const result = await addFlight(world.ctx, {
      ...BOOKING,
      confirmation_number: "ABC",
      notes: "Seat 1A",
    });

    expect(reply(result)).toEqual(
      success(
        'Added flight TP 201 to "Lisbon Getaway" · LIS → EWR · 2026-05-05 10:00 → 2026-05-05 13:00. Notes: "Seat 1A"',
      ),
    );
    expect(world.submitted).toStrictEqual([
      [
        {
          p: ["itinerary", "sections", S.flights, "blocks", 1],
          li: {
            id: anyId,
            type: "flight",
            flightInfo: { airline: { iata: "TP", name: "TAP" }, number: 201 },
            depart: { date: "2026-05-05", time: "10:00", airport: { iata: "LIS" } },
            arrive: { date: "2026-05-05", time: "13:00", airport: { iata: "EWR" } },
            addedBy: { type: "user", userId: 4242 },
            text: { ops: [{ insert: "Seat 1A\n" }] },
            attachments: [],
            confirmationNumber: "ABC",
          },
        },
      ],
    ]);
  });

  it("names an airline it only knows by name", async () => {
    const world = toolContext(lisbonTrip());

    const result = await addFlight(world.ctx, { ...BOOKING, airline: "Azores Air" });

    expect(reply(result)).toEqual(
      success(
        'Added flight Azores Air 201 to "Lisbon Getaway" · LIS → EWR · 2026-05-05 10:00 → 2026-05-05 13:00.',
      ),
    );
  });

  it("needs a signed-in user", async () => {
    const world = toolContext(lisbonTrip(), { signedIn: false });

    const result = await addFlight(world.ctx, BOOKING);

    expect(reply(result)).toEqual(failure("User ID not available — auth probe has not completed"));
    expect(world.submitted).toEqual([]);
  });
});

describe("validateFlightChronology", () => {
  const check = (dd: string, dt: string, ad: string, at: string) => () => {
    validateFlightChronology(dd, dt, ad, at);
  };

  it.each([
    [
      "x2026-05-05",
      "10:00",
      "2026-05-05",
      "11:00",
      'Invalid depart_date: "x2026-05-05" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      "2026-05-05",
      "10:00",
      "2026-02-30",
      "11:00",
      'Invalid arrive_date: "2026-02-30" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      "2026-05-05",
      "24:00",
      "2026-05-05",
      "11:00",
      'Invalid depart_time: "24:00" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
    [
      "2026-05-05",
      "x10:00",
      "2026-05-05",
      "11:00",
      'Invalid depart_time: "x10:00" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
    [
      "2026-05-05",
      "10:00",
      "2026-05-05",
      "11:000",
      'Invalid arrive_time: "11:000" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
  ])("rejects %s %s → %s %s", (dd, dt, ad, at, message) => {
    expect(check(dd, dt, ad, at)).toThrow(message);
  });

  it("allows landing exactly a day earlier on the clock, and no more", () => {
    expect(check("2026-05-05", "10:00", "2026-05-04", "10:00")).not.toThrow();
    expect(check("2026-05-05", "10:00", "2026-05-04", "09:59")).toThrow(
      "arrive (2026-05-04 09:59) is more than 24 hours before depart (2026-05-05 10:00)",
    );
  });

  it("reads every hour and minute of a day", () => {
    for (const time of ["00:00", "09:59", "19:00", "20:00", "23:59"]) {
      expect(check("2026-05-05", time, "2026-05-05", time)).not.toThrow();
    }
  });
});

describe("resolveFlightIdentity", () => {
  const trip = () => lisbonTrip();

  it.each<[string, string, object]>([
    ["TP", "7", { airline: { iata: "TP", name: "TAP" }, number: 7 }],
    [" tap ", "7", { airline: { iata: "TP", name: "tap" }, number: 7 }],
    ["TAP", "TP7", { airline: { iata: "TP", name: "TAP" }, number: 7 }],
    ["U2", "7", { airline: { iata: "U2" }, number: 7 }],
    ["Nobody Air", "7", { airline: { name: "Nobody Air" }, number: 7 }],
    ["Nobody Air", "NB7", { airline: { iata: "NB", name: "Nobody Air" }, number: 7 }],
    // Only exactly two letters or digits are a code
    ["ABC", "7", { airline: { name: "ABC" }, number: 7 }],
    ["A!", "7", { airline: { name: "A!" }, number: 7 }],
    ["!AB", "7", { airline: { name: "!AB" }, number: 7 }],
    ["AB!", "7", { airline: { name: "AB!" }, number: 7 }],
    // A name and a code that were both given are kept, whatever the trip knows of either
    ["Azores Air", "TP7", { airline: { iata: "TP", name: "Azores Air" }, number: 7 }],
    ["TAP", "XX7", { airline: { iata: "XX", name: "TAP" }, number: 7 }],
    ["TP", "15a", { airline: { iata: "TP", name: "TAP" }, number: "15a" }],
  ])("reads airline %j flight %j", (airline, number, expected) => {
    expect(resolveFlightIdentity(trip(), airline, number)).toStrictEqual(expected);
  });

  it("explains a number it cannot read", () => {
    expect(() => resolveFlightIdentity(trip(), "TP", "nope")).toThrow(
      'Invalid flight_number: "nope". Use the number with an optional airline code, e.g. "3553" or "UA3553".',
    );
  });

  it("refuses a number that names another airline", () => {
    expect(() => resolveFlightIdentity(trip(), "DL", "ua7")).toThrow(
      'flight_number "ua7" has airline code UA, but airline is DL.',
    );
  });

  it("borrows nothing from blocks without an airline", () => {
    const sparse = trip();
    blocksOf(sparse, S.flights).unshift(
      { id: 1, type: "flight" },
      { id: 2, type: "flight", flightInfo: {} },
      { id: 3, type: "flight", flightInfo: { airline: {} } },
    );
    expect(resolveFlightIdentity(sparse, "TAP", "7").airline).toStrictEqual({
      iata: "TP",
      name: "TAP",
    });
  });
});

describe("resolveAirport", () => {
  const withAirports = () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.flights).unshift(
      { id: 1, type: "flight" },
      { id: 2, type: "flight", depart: {}, arrive: { airport: {} } },
      { id: 3, type: "flight", depart: { airport: { iata: "LIS" } } },
    );
    blocksOf(trip, S.flights).push({
      id: 4,
      type: "flight",
      depart: { airport: { iata: "lis", name: "Humberto Delgado" } },
      arrive: { airport: { iata: "OPO", cityName: "Porto" } },
    });
    // Not a flight, whatever it carries
    const note = { id: 5, type: "note", depart: { airport: { iata: "FAO", name: "Faro" } } };
    blocksOf(trip, S.notes).push(note);
    return trip;
  };

  it.each<[string, object]>([
    ["lis", { iata: "lis", name: "Humberto Delgado" }],
    ["opo", { iata: "OPO", cityName: "Porto" }],
    ["fao", { iata: "FAO" }],
  ])("finds what the trip knows about %s", (code, expected) => {
    expect(resolveAirport(withAirports(), code)).toStrictEqual(expected);
  });

  it("hands out a copy, not the trip's own object", () => {
    const trip = withAirports();
    const airport = resolveAirport(trip, "opo");
    airport.name = "changed";
    expect(resolveAirport(trip, "opo")).toStrictEqual({ iata: "OPO", cityName: "Porto" });
  });
});
