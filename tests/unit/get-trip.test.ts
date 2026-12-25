import { describe, expect, it } from "vitest";
import { getTrip } from "../../src/tools/get-trip.ts";
import { KEY } from "../support/trips.ts";
import { toolWorld } from "../support/tool-world.ts";

describe("getTrip", () => {
  it("is concise by default, through the server and from the handler", async () => {
    const w = await toolWorld();
    const concise = await w.call("wanderlog_get_trip", {
      trip_key: KEY,
      response_format: "concise",
    });
    const detailed = await w.call("wanderlog_get_trip", {
      trip_key: KEY,
      response_format: "detailed",
    });

    expect(concise.text).not.toContain("Key:");
    expect(detailed.text).toContain("Key: lisbontripkey");
    // Anyone with the forwarding address can add to the trip: only its own tool gives it
    expect(detailed.text).not.toContain("trip+");
    expect(await w.call("wanderlog_get_trip", { trip_key: KEY })).toEqual(concise);
    expect(await getTrip(w.ctx, { trip_key: KEY })).toStrictEqual({
      content: [{ type: "text", text: concise.text }],
    });
  });

  it("narrows to one day", async () => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_get_trip", { trip_key: KEY, day: "day 2" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Mon May 4");
    expect(result.text).not.toContain("Castle");
    expect(result.text).not.toContain("Sun May 3");
  });

  it.each([{ trip_key: "" }, { response_format: "full" }])("refuses %j", async (args) => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_get_trip", { trip_key: KEY, ...args });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
