// The fake server stocked with what the live tests search for, so they can run offline.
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
  ];
  server.places = [
    ...PLACE_NAMES.map((name, i) => place(name, `pid-${String(i)}`)),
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
  server.lodgingPages = [
    {
      isComplete: true,
      offers: [
        {
          lodging: {
            id: { type: "google", lodgingId: "h1" },
            name: "Test Hotel",
            location: { latitude: 13.7, longitude: 100.5 },
          },
          priceRate: {
            site: "google",
            amount: 100,
            currencyCode: "USD",
            bookingUrl: "https://example.com/h1",
          },
        },
        {
          // A second price: one alone is not taken as the account's currency
          lodging: {
            id: { type: "google", lodgingId: "h2" },
            name: "Other Hotel",
            location: { latitude: 13.8, longitude: 100.6 },
          },
          priceRate: {
            site: "google",
            amount: 150,
            currencyCode: "USD",
            bookingUrl: "https://example.com/h2",
          },
        },
      ],
    },
  ];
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
