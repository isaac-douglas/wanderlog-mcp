import { describe, expect, it, vi } from "vitest";
import { addHotel } from "../../src/tools/add-hotel.ts";
import type { PlaceData, TripPlan } from "../../src/types.ts";
import { anyId, blocksOf, KEY, LISBON, lisbonTrip, place, S } from "../support/trips.ts";
import {
  failure,
  success,
  toolContext,
  type ContextOptions,
  reply,
  placeSearch,
} from "../support/tool-context.ts";

const AVENIDA = place("Hotel Avenida");
const STAY = { trip_key: KEY, hotel: "Avenida", check_in: "2026-05-03", check_out: "2026-05-04" };

const booked = success(
  'Added Hotel Avenida to "Lisbon Getaway" · check-in 2026-05-03 → check-out 2026-05-04.',
);

const block = {
  id: anyId,
  type: "place",
  place: AVENIDA,
  text: { ops: [{ insert: "\n" }] },
  addedBy: { type: "user", userId: 4242 },
  imageSize: "small",
  upvotedBy: [],
  travelMode: null,
  attachments: [],
  hotel: {
    checkIn: "2026-05-03",
    checkOut: "2026-05-04",
    travelerNames: [],
    confirmationNumber: null,
  },
};

function world(
  trip: TripPlan = lisbonTrip(),
  options: ContextOptions & { found?: PlaceData[]; photos?: string[] } = {},
) {
  const { found = [AVENIDA], photos = [], ...context } = options;
  const { rest, requests } = placeSearch({ found, photos });
  return { ...toolContext(trip, { geos: [LISBON], rest, ...context }), requests };
}

describe("addHotel", () => {
  it("searches near the trip, then appends to the hotels section with its photos", async () => {
    const made = world(lisbonTrip(), { photos: ["k1"] });

    const result = await addHotel(made.ctx, STAY);

    expect(reply(result)).toEqual(booked);
    expect(made.requests).toEqual([
      [
        "search",
        {
          input: "Avenida",
          sessionToken: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
          location: { latitude: 38.7, longitude: -9.1 },
          radius: 15000,
        },
      ],
      ["details", AVENIDA.place_id],
      ["photos", AVENIDA],
    ]);
    const path = ["itinerary", "sections", S.hotels, "blocks", 1];
    expect(made.submitted).toStrictEqual([
      [
        { p: path, li: block },
        { p: [...path, "imageKeys"], oi: ["k1"] },
      ],
    ]);
  });

  it("writes no image keys when the hotel has no photos", async () => {
    const made = world();

    await addHotel(made.ctx, STAY);

    expect(made.submitted).toStrictEqual([
      [{ p: ["itinerary", "sections", S.hotels, "blocks", 1], li: block }],
    ]);
  });

  it.each<[string, number, number]>([
    ["after the first section", S.places, 1],
    ["first in a trip without sections", 0, 0],
  ])("creates the section %s", async (_name, keep, index) => {
    const trip = lisbonTrip();
    trip.itinerary.sections = trip.itinerary.sections
      .filter((s) => s.type !== "hotels")
      .slice(0, keep);
    const made = world(trip, { photos: ["k1"] });
    vi.spyOn(Math, "random").mockReturnValue(0.25);

    const result = await addHotel(made.ctx, STAY);
    vi.restoreAllMocks();

    expect(reply(result)).toEqual(booked);
    const path = ["itinerary", "sections", index];
    expect(made.submitted).toStrictEqual([
      [
        {
          p: path,
          li: {
            id: 250_000_000,
            type: "hotels",
            mode: "placeList",
            heading: "Hotels and lodging",
            date: null,
            blocks: [block],
            placeMarkerColor: "#7045af",
            placeMarkerIcon: "bed",
            text: { ops: [{ insert: "\n" }] },
          },
        },
        { p: [...path, "blocks", 0, "imageKeys"], oi: ["k1"] },
      ],
    ]);
  });

  it.each(["2026-05-03", "2026-05-02"])("rejects a check-out of %s", async (check_out) => {
    const made = world();

    const result = await addHotel(made.ctx, { ...STAY, check_out });

    expect(reply(result)).toEqual(
      failure(`check_out (${check_out}) must be after check_in (2026-05-03)`),
    );
    expect(made.requests).toEqual([]);
  });

  it("needs a signed-in user", async () => {
    const made = world(lisbonTrip(), { signedIn: false });

    const result = await addHotel(made.ctx, STAY);

    expect(reply(result)).toEqual(failure("User ID not available — auth probe has not completed"));
    expect(made.requests).toEqual([]);
  });

  it("cannot search for a trip that is nowhere", async () => {
    const trip = lisbonTrip();
    for (let i = 0; i < trip.itinerary.sections.length; i++) blocksOf(trip, i).splice(0);
    const made = world(trip, { geos: [] });

    const result = await addHotel(made.ctx, STAY);

    expect(reply(result)).toEqual(
      failure(
        'Cannot add hotel to "Lisbon Getaway" because no location anchor is available\n\nThis trip has no associated geo and no existing places.',
      ),
    );
    expect(made.requests).toEqual([]);
  });

  it("says when the search finds nothing", async () => {
    const made = world(lisbonTrip(), { found: [] });

    const result = await addHotel(made.ctx, STAY);

    expect(reply(result)).toEqual(
      failure(
        'No hotel found matching "Avenida" near Lisbon Getaway\n\nTry a more specific name or check the spelling.',
      ),
    );
    expect(made.submitted).toEqual([]);
  });
});
