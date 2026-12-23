import { describe, expect, it } from "vitest";
import { listTrips } from "../../src/tools/list-trips.ts";
import { ok, toolWorld } from "../support/tool-world.ts";

const CONCISE = "• Lisbon Getaway · 2026-05-03 → 2026-05-05 · 5 places [key: lisbontripkey]";

describe("listTrips", () => {
  it("is concise by default, through the server and from the handler", async () => {
    const w = await toolWorld();
    expect(await w.call("wanderlog_list_trips")).toEqual(ok(CONCISE));
    expect(await listTrips(w.ctx, {})).toStrictEqual({
      content: [{ type: "text", text: CONCISE }],
    });
  });

  it("gives ids and the forwarding address when detailed", async () => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_list_trips", { response_format: "detailed" });
    expect(result).toEqual(
      ok(
        "Title:    Lisbon Getaway\nKey:      lisbontripkey\nID:       1234\nDates:    2026-05-03 → 2026-05-05\nPlaces:   5\nEmail:    trip+1234@wanderlog.com\nOwner:    traveller\nEdited:   2026-04-02T00:00:00Z",
      ),
    );
  });

  it("refuses an unknown format", async () => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_list_trips", { response_format: "full" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
