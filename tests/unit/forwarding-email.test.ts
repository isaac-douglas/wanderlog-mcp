import { KEY } from "../support/trips.ts";
import { ok, toolWorld } from "../support/tool-world.ts";
import { describe, expect, it } from "vitest";
import { tripForwardingEmail } from "../../src/forwarding-email.js";

describe("tripForwardingEmail", () => {
  it("uses the trip+<id>@wanderlog.com pattern", () => {
    expect(tripForwardingEmail(17986391)).toBe("trip+17986391@wanderlog.com");
    expect(tripForwardingEmail(1)).toBe("trip+1@wanderlog.com");
  });
});

describe("wanderlog_get_trip_forwarding_email", () => {
  it("answers with the address for the trip's numeric id", async () => {
    const w = await toolWorld();
    expect(await w.call("wanderlog_get_trip_forwarding_email", { trip_key: KEY })).toEqual(
      ok("trip+1234@wanderlog.com"),
    );
  });

  it("refuses an empty trip_key", async () => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_get_trip_forwarding_email", { trip_key: "" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
