// The fake server stocked with what the live tests search for, so they can run offline.
import { must } from "./must.ts";
import type { Geo, PlaceData, TripPlan } from "../../src/types.ts";
import { FakeWanderlog, SESSION_SECRET } from "./fake-wanderlog.ts";

const geo = (id: number, name: string): Geo => ({
  id,
  name,
  countryName: "Testland",
  latitude: 38.7,
  longitude: -9.1,
  popularity: 90,
  bounds: [-9.3, 38.6, -9.0, 38.8],
});

const PLACE_NAMES = [
  "Belém Tower",
  "Castelo de São Jorge",
  "Coffee Lab",
  "Elevador de Santa Justa",
  "Mosteiro dos Jerónimos",
  "Oceanário de Lisboa",
  "Parque Eduardo VII",
  "Pastéis de Belém",
  "Pestana Palace Lisboa",
  "Pointe-à-Pitre Airport",
  "Praça do Comércio",
  "Saint-François",
  "Sainte-Anne",
  "Senso-ji",
  "Terre-de-Haut",
  "Time Out Market Lisboa",
  "Tokyo Tower",
  "Torre de Belém",
  "Trois-Rivières",
];

const place = (name: string, place_id: string): PlaceData => ({
  name,
  place_id,
  rating: 4.5,
  formatted_address: `${name}, Testland`,
  geometry: { location: { lat: 38.7, lng: -9.1 } },
});

const guide: TripPlan = {
  id: 1,
  key: "guidekey",
  title: "A long weekend in New York City",
  userId: 1,
  privacy: "public",
  startDate: "2099-01-01",
  endDate: "2099-01-02",
  days: 2,
  placeCount: 0,
  schemaVersion: 2,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  itinerary: { sections: [] },
};

export async function startSeededFake() {
  const server = await FakeWanderlog.start();
  server.geos = [
    geo(1, "Tokyo"),
    geo(2, "Lisbon"),
    geo(3, "Guadeloupe"),
    geo(4, "Bangkok"),
    geo(5, "New York City"),
    // A name held whole inside another's, the longer one the less popular
    { ...geo(6, "Las Vegas"), popularity: 95 },
    { ...geo(7, "North Las Vegas"), popularity: 40 },
  ];
  server.places = [
    ...PLACE_NAMES.map((name, i) => place(name, `pid-${String(i)}`)),
    // Found by what it is, which name completion cannot
    { ...place("Casa Nova", "pid-casa-nova"), types: ["restaurant"] },
    place("Queenstown Gardens", "ChIJrwm7l7Tj1KkRtwIpvNpNEQs"),
  ];
  server.guides.set(5, {
    geo: geo(5, "New York City"),
    guides: [
      {
        id: 1,
        key: guide.key,
        title: guide.title,
        user: { id: 1, username: "author", name: "Author" },
        keyType: "view",
        type: "guide",
      },
    ],
  });
  server.guideContent.set(guide.key, guide);
  // As the live search was seen to: in no order of price, scores on two scales, links without the
  // site in front, and (in the server itself) filters that change nothing
  const hotel = (id: string, name: string, amount: number, source: string, value: number) => ({
    lodging: {
      id: { type: "google", lodgingId: id },
      name,
      rating: { source, value },
      location: { latitude: 13.7, longitude: 100.5 },
    },
    priceRate: {
      site: "google",
      amount,
      currencyCode: "USD",
      frequency: "nightly",
      bookingUrl: `/hotels/details/${id}/stay`,
    },
  });
  // More than one price: one alone is not taken as the account's currency
  server.lodgingPages = [
    {
      isComplete: true,
      offers: [
        hotel("h1", "Riverside Hotel", 140, "google", 4.3),
        hotel("h2", "Garden Hostel", 38.35, "kayak", 8.7),
        hotel("h3", "Station Inn", 102.3, "google", 4.8),
        hotel("h4", "Riverside Annex", 58.39, "kayak", 7.1),
      ],
    },
  ];
  const undated = {
    ...guide,
    id: 2,
    key: "undatedguidekey",
    title: "Where to eat in New York City",
    startDate: null,
    endDate: null,
    days: null,
    placeCount: 13,
  } as unknown as TripPlan;
  server.guideContent.set(undated.key, undated);
  must(server.guides.get(5)).guides.push({
    id: 2,
    key: undated.key,
    title: undated.title,
    user: { id: 1, username: "author", name: "Author" },
    keyType: "view",
    type: "guide",
  });
  return {
    server,
    env: {
      WANDERLOG_COOKIE: SESSION_SECRET,
      WANDERLOG_BASE_URL: server.baseUrl,
      WANDERLOG_WS_BASE_URL: server.wsBaseUrl,
      WANDERLOG_TEST_USERNAME: server.user.username,
      WANDERLOG_TEST_PACE_MS: "0",
      WANDERLOG_FAKE: "1",
    },
  };
}
