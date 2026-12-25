import { describe, expect, it } from "vitest";
import { addCarRental } from "../../src/tools/add-car-rental.ts";
import { addTransit } from "../../src/tools/add-transit.ts";
import { anyId, KEY, LISBON, lisbonTrip, place } from "../support/trips.ts";
import { failure, success, toolContext, reply, placeSearch } from "../support/tool-context.ts";

const FROM = place("Santa Apolonia Station");
const TO = place("Porto Campanha");

const LEG = {
  trip_key: KEY,
  type: "train" as const,
  carrier: "CP",
  from: "Apolonia",
  to: "Campanha",
  depart_date: "2026-05-04",
  depart_time: "08:00",
  arrive_date: "2026-05-04",
  arrive_time: "11:00",
};

const RENTAL = {
  trip_key: KEY,
  pickup_location: "Apolonia",
  pickup_date: "2026-05-03",
  pickup_time: "09:00",
  dropoff_location: "Campanha",
  dropoff_date: "2026-05-05",
  dropoff_time: "18:00",
};

/** The search answers each query with the one place whose name contains it. */
function world(options: { signedIn?: boolean } = {}) {
  const { rest, requests } = placeSearch({ found: [FROM, TO] });
  const searchPlacesAutocomplete = (args: { input: string }) => {
    requests.push(["search", args]);
    const hit = [FROM, TO].find((p) => p.name.includes(args.input));
    return Promise.resolve(hit ? [{ place_id: hit.place_id, description: hit.name }] : []);
  };
  const made = toolContext(lisbonTrip(), {
    ...options,
    geos: [LISBON],
    rest: { ...rest, searchPlacesAutocomplete },
  });
  return { ...made, requests };
}

const searched = (input: string) => [
  "search",
  {
    input,
    sessionToken: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    location: { latitude: 38.7, longitude: -9.1 },
    radius: 15000,
  },
];

const newSectionOp = (heading: string, type: string, block: object) => ({
  p: ["itinerary", "sections", expect.any(Number) as number],
  li: expect.objectContaining({ heading, type, blocks: [block] }) as unknown,
});

describe("addTransit", () => {
  it("searches both ends and writes the leg", async () => {
    const made = world();

    const result = await addTransit(made.ctx, {
      ...LEG,
      confirmation_number: "R1",
      notes: "Car 3",
    });

    expect(reply(result)).toEqual(
      success(
        'Added train CP to "Lisbon Getaway" · Santa Apolonia Station → Porto Campanha · 2026-05-04 08:00. Notes: "Car 3"',
      ),
    );
    expect(made.requests).toEqual([
      searched("Apolonia"),
      searched("Campanha"),
      ["details", FROM.place_id],
      ["details", TO.place_id],
    ]);
    expect(made.submitted).toStrictEqual([
      [
        newSectionOp("Transit", "transit", {
          id: anyId,
          type: "train",
          carrier: "CP",
          depart: { place: FROM, date: "2026-05-04", time: "08:00" },
          arrive: { place: TO, date: "2026-05-04", time: "11:00" },
          addedBy: { type: "user", userId: 4242 },
          text: { ops: [{ insert: "Car 3\n" }] },
          attachments: [],
          confirmationNumber: "R1",
        }),
      ],
    ]);
  });

  it.each<[Partial<typeof LEG>, string]>([
    [
      { depart_date: "2026-02-30" },
      'Invalid depart_date: "2026-02-30" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      { arrive_date: "2026-02-30" },
      'Invalid arrive_date: "2026-02-30" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      { depart_time: "8:00" },
      'Invalid depart_time: "8:00" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
    [
      { arrive_time: "8:00" },
      'Invalid arrive_time: "8:00" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
    [
      { arrive_time: "07:00" },
      "arrive (2026-05-04 07:00) must be on or after depart (2026-05-04 08:00).",
    ],
  ])("rejects %j before searching", async (change, message) => {
    const made = world();

    const result = await addTransit(made.ctx, { ...LEG, ...change });

    expect(reply(result)).toEqual(failure(message));
    expect(made.requests).toEqual([]);
    expect(made.submitted).toEqual([]);
  });

  it("needs a signed-in user", async () => {
    const made = world({ signedIn: false });

    const result = await addTransit(made.ctx, LEG);

    expect(reply(result)).toEqual(failure("User ID not available — auth probe has not completed"));
    expect(made.requests).toEqual([]);
  });
});

describe("addCarRental", () => {
  it("searches both ends and writes the rental", async () => {
    const made = world();

    const result = await addCarRental(made.ctx, {
      ...RENTAL,
      confirmation_number: "R2",
      notes: "Full tank",
    });

    expect(reply(result)).toEqual(
      success(
        'Added rental car to "Lisbon Getaway" · pick-up Santa Apolonia Station 2026-05-03 09:00 → drop-off Porto Campanha 2026-05-05 18:00. Notes: "Full tank"',
      ),
    );
    expect(made.requests).toEqual([
      searched("Apolonia"),
      searched("Campanha"),
      ["details", FROM.place_id],
      ["details", TO.place_id],
    ]);
    expect(made.submitted).toStrictEqual([
      [
        newSectionOp("Rental cars", "rentalCars", {
          id: anyId,
          type: "rentalCar",
          addedBy: { type: "user", userId: 4242 },
          pickUp: { date: "2026-05-03", time: "09:00", place: FROM },
          dropOff: { date: "2026-05-05", time: "18:00", place: TO },
          text: { ops: [{ insert: "Full tank\n" }] },
          attachments: [],
          confirmationNumber: "R2",
        }),
      ],
    ]);
  });

  it.each<[Partial<typeof RENTAL>, string]>([
    [
      { pickup_date: "2026-02-30" },
      'Invalid pickup_date: "2026-02-30" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      { dropoff_date: "2026-02-30" },
      'Invalid dropoff_date: "2026-02-30" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      { dropoff_date: "2026-05-02" },
      "dropoff (2026-05-02 18:00) must be on or after pickup (2026-05-03 09:00).",
    ],
  ])("rejects %j before searching", async (change, message) => {
    const made = world();

    const result = await addCarRental(made.ctx, { ...RENTAL, ...change });

    expect(reply(result)).toEqual(failure(message));
    expect(made.requests).toEqual([]);
    expect(made.submitted).toEqual([]);
  });

  it("needs a signed-in user", async () => {
    const made = world({ signedIn: false });

    const result = await addCarRental(made.ctx, RENTAL);

    expect(reply(result)).toEqual(failure("User ID not available — auth probe has not completed"));
    expect(made.requests).toEqual([]);
  });
});
