// A login that lapses while the server runs. Wanderlog answers it with 200 {success: false},
// which must never read as an empty account, an unknown trip or a finished action.
import { describe, expect, it } from "vitest";
import { startWorld } from "../../support/harness.ts";
import { KEY, lisbonTrip } from "../../support/trips.ts";
import { seed, TOOL_CASES } from "./tool-cases.ts";

const expired = {
  isError: true,
  text: "Wanderlog session invalid or expired\n\nIn your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app).\n\nNext steps:\n• Ask the user to do this, then restart Claude (or their MCP app).",
};

async function signedIn() {
  const world = await startWorld(lisbonTrip());
  seed(world);
  await world.call("wanderlog_list_trips");
  return world;
}

describe("an expired login", () => {
  it.each(Object.entries(TOOL_CASES))("is what %s reports", async (tool, c) => {
    const world = await signedIn();
    const before = world.fake.trip(KEY);
    world.fake.expireAuth();

    expect(await world.call(tool, c.args)).toEqual(expired);
    expect(world.fake.trip(KEY)).toEqual(before);
    expect(world.fake.deletedTrips).toEqual([]);
    expect(world.fake.ops).toEqual([]);
  });
});

describe("once a login is found to have expired", () => {
  it("serves nothing from the cache either", async () => {
    const world = await signedIn();
    // Cached, so these reads make no request of their own
    await world.call("wanderlog_get_trip", { trip_key: KEY });
    world.fake.expireAuth();
    expect(await world.call("wanderlog_list_trips")).toEqual(expired);

    const after = await world.call("wanderlog_get_trip", { trip_key: KEY });

    expect(after.isError).toBe(true);
    expect(after.text).toContain("did not accept the sign-in cookie");
  });
});

describe("a refused delete", () => {
  it("is not reported as done", async () => {
    const world = await signedIn();
    // Cached first, so that the refusal lands on the delete and not on reading the trip
    await world.call("wanderlog_get_trip", { trip_key: KEY });
    world.fake.failNextRequest(`/api/tripPlans/${KEY}`, 200);

    const result = await world.call("wanderlog_delete_trip", {
      trip_key: KEY,
      confirm_title: "Lisbon Getaway",
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("Wanderlog refused to delete trip");
    expect(world.fake.deletedTrips).toEqual([]);
  });
});

describe("deleting a trip someone else owns", () => {
  it("sends nothing, so the user stays on the trip", async () => {
    const world = await startWorld({ trip: { ...lisbonTrip(), userId: 7 }, friend: true });

    const result = await world.call("wanderlog_delete_trip", {
      trip_key: KEY,
      confirm_title: "Lisbon Getaway",
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("you do not own");
    expect(world.fake.requests.filter((r) => r.method === "DELETE")).toEqual([]);
    expect(world.fake.leftTrips).toEqual([]);
    expect((await world.call("wanderlog_list_trips")).text).toContain(KEY);
  });
});
