import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RestClient } from "../../src/transport/rest.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

describe("RestClient (live)", () => {
  let session: LiveSession | undefined;
  let client: RestClient;
  let tripKey: string;

  beforeAll(async () => {
    session = await openLiveSession();
    client = must(session).ctx.rest;
    tripKey = await session.createTrip({
      label: "rest",
      destination: "Lisbon",
      start: "2099-04-01",
      end: "2099-04-02",
    });
  });

  afterAll(async () => {
    await session?.close();
  });

  it("getUser returns the authenticated user", async () => {
    // Single fields only: a failed assertion on the whole object would log the email address
    const user = await client.getUser();
    expect(user.id).toBe(must(session).user.id);
    expect(user.username).toBe(must(session).user.username);
  });

  it("listTrips includes the throwaway trip", async () => {
    const trips = await client.listTrips();
    expect(trips.find((t) => t.key === tripKey)?.title).toMatch(/^MCP test - .+ rest$/);
  });

  it("getTrip returns the trip as created", async () => {
    const trip = await client.getTrip(tripKey);
    expect(trip.key).toBe(tripKey);
    expect(trip.startDate).toBe("2099-04-01");
    expect(trip.endDate).toBe("2099-04-02");
    expect(trip.itinerary.sections.length).toBeGreaterThan(0);
    expect(trip.schemaVersion).toBe(2);
  });

  it("searchPlacesAutocomplete returns suggestions near Queenstown", async () => {
    const predictions = await client.searchPlacesAutocomplete({
      input: "queenstown gardens",
      sessionToken: crypto.randomUUID(),
      location: { latitude: -45.0312, longitude: 168.6626 },
      radius: 15000,
    });
    expect(predictions.length).toBeGreaterThan(0);
    expect(predictions.every((p) => typeof p.place_id === "string" && p.place_id.length > 0)).toBe(
      true,
    );
    const hasGardens = predictions.some((p) => /gardens/i.test(p.description));
    expect(hasGardens).toBe(true);
  });

  it("getPlaceDetails returns Queenstown Gardens detail", async () => {
    const detail = await client.getPlaceDetails("ChIJrwm7l7Tj1KkRtwIpvNpNEQs");
    expect(detail.name).toContain("Gardens");
    expect(detail.rating).toBeGreaterThan(0);
  });
});
