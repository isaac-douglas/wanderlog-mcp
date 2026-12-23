import { expect } from "vitest";
import type { Block, Geo, PlaceData, QuillDelta, Section, TripPlan } from "../../src/types.ts";
import { must } from "./must.ts";

export const KEY = "lisbontripkey";

export const blocksOf = (trip: TripPlan, section: number): Block[] =>
  must(trip.itinerary.sections[section]).blocks;

/** The block at that position, asserted to be the kind the caller is about to edit. */
export function blockAt<T extends Block>(
  trip: TripPlan,
  section: number,
  index: number,
  is: (block: Block) => block is T,
): T {
  const block = must(blocksOf(trip, section)[index]);
  if (!is(block)) throw new Error(`unexpected ${block.type} block at ${String(index)}`);
  return block;
}

export const hasText = (block: Block): block is Block & { text: QuillDelta } => "text" in block;

export const LISBON: Geo = {
  id: 55,
  name: "Lisbon",
  countryName: "Portugal",
  latitude: 38.72,
  longitude: -9.14,
  popularity: 90,
  bounds: [-9.3, 38.6, -9.0, 38.8],
};

export function place(name: string, extra: Partial<PlaceData> = {}): PlaceData {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return {
    name,
    place_id: `pid-${slug}`,
    formatted_address: `${name} Street, Lisbon`,
    geometry: { location: { lat: 38.7, lng: -9.1 } },
    ...extra,
  };
}

/** Places the fake's search knows about. The first five are not in the trip. */
export const CATALOG = [
  place("Time Out Market", { rating: 4.5 }),
  place("Hotel Avenida"),
  place("Santa Apolonia Station"),
  place("Porto Campanha"),
  place("Lisbon Airport Rentals"),
];

export const text = (value: string): QuillDelta => ({ ops: [{ insert: value }] });

export const noteOps = (value: string) => [{ insert: `${value}\n` }];

// What the write tools create. Random ids are left open; expectTrip checks they are unique.
export const anyId = expect.any(Number) as unknown as number;
export const addedBy = { type: "user", userId: 4242 };

export const addedNote = (value: string): Block => ({
  id: anyId,
  type: "note",
  text: { ops: noteOps(value) },
  addedBy,
  attachments: [],
});

/** The block add_place and add_hotel write. */
export const newPlaceBlock = (name: string, extra: object = {}): Block => {
  const found = must(CATALOG.find((p) => p.name === name));
  return {
    id: anyId,
    type: "place",
    place: found,
    text: text("\n"),
    addedBy,
    imageSize: "small",
    upvotedBy: [],
    travelMode: null,
    attachments: [],
    imageKeys: [`photo-${found.place_id}`],
    ...extra,
  } as Block;
};

export const newSection = (
  type: string,
  heading: string,
  icon: string,
  color: string,
  blocks: Block[],
) => ({
  id: anyId,
  type,
  mode: "placeList",
  heading,
  date: null,
  blocks,
  placeMarkerColor: color,
  placeMarkerIcon: icon,
  text: text("\n"),
});

export const placeBlock = (id: number, name: string, extra: object = {}): Block => ({
  id,
  type: "place",
  place: place(name),
  text: text("\n"),
  ...extra,
});

export const noteBlock = (id: number, value: string): Block => ({
  id,
  type: "note",
  text: text(value),
});

const section = (id: number, heading: string, blocks: Block[], extra: Partial<Section> = {}) => ({
  id,
  type: "normal",
  mode: "placeList",
  heading,
  date: null,
  blocks,
  ...extra,
});

const day = (id: number, date: string, blocks: Block[]) =>
  section(id, "", blocks, { mode: "dayPlan", date });

/** Section indices into lisbonTrip(), for readable assertions. */
export const S = {
  notes: 0,
  flights: 1,
  hotels: 2,
  places: 3,
  food: 4,
  sights: 5,
  day1: 6,
  day2: 7,
  day3: 8,
} as const;

export function lisbonTrip(): TripPlan {
  return structuredClone({
    id: 1234,
    key: KEY,
    editKey: "editkey123",
    viewKey: "viewkey123",
    suggestKey: "suggestkey123",
    title: "Lisbon Getaway",
    userId: 4242,
    privacy: "private",
    startDate: "2026-05-03",
    endDate: "2026-05-05",
    days: 3,
    placeCount: 5,
    schemaVersion: 2,
    createdAt: "2026-04-01T00:00:00Z",
    updatedAt: "2026-04-02T00:00:00Z",
    itinerary: {
      sections: [
        section(10, "Notes", [noteBlock(101, "Carry cash for trams\n")], { type: "textOnly" }),
        section(
          11,
          "Flights",
          [
            {
              id: 111,
              type: "flight",
              flightInfo: { airline: { iata: "TP", name: "TAP" }, number: 202 },
              depart: { date: "2026-05-03", time: "08:00", airport: { iata: "EWR" } },
              arrive: { date: "2026-05-03", time: "20:00", airport: { iata: "LIS" } },
              text: text("\n"),
            },
          ],
          { type: "flights" },
        ),
        section(
          12,
          "Hotels and lodging",
          [
            placeBlock(121, "Bairro Hotel", {
              hotel: {
                checkIn: "2026-05-03",
                checkOut: "2026-05-05",
                travelerNames: [],
                confirmationNumber: null,
              },
            }),
          ],
          { type: "hotels" },
        ),
        section(13, "Places to visit", [placeBlock(131, "Castle"), placeBlock(132, "Aquarium")]),
        section(14, "Food", []),
        section(15, "Sights", []),
        day(21, "2026-05-03", [
          placeBlock(211, "Belem Tower", {
            startTime: "14:00",
            endTime: "15:00",
            text: text("Buy tickets online\n"),
          }),
          noteBlock(212, "Take tram 15\n"),
          placeBlock(213, "Jeronimos Monastery", { startTime: "09:00" }),
          {
            id: 214,
            type: "checklist",
            title: "Day one",
            items: [
              { id: 1, checked: false, text: text("Buy transit card\n") },
              { id: 2, checked: true, text: text("Charge camera\n") },
            ],
          },
        ]),
        day(22, "2026-05-04", []),
        day(23, "2026-05-05", []),
      ],
      budget: {
        expenses: [
          {
            id: 301,
            amount: { amount: 30, currencyCode: "EUR" },
            category: "food",
            description: "Seafood dinner",
            date: "2026-05-03",
            associatedDate: "2026-05-03",
            blockId: null,
          },
        ],
      },
      journal: {
        stops: [
          {
            id: 401,
            type: "confirmed",
            title: "Castle",
            dateTime: "2026-05-03T10:00+01:00",
            place: place("Castle"),
            text: text("Great views"),
            media: [],
          },
        ],
      },
    },
  });
}
