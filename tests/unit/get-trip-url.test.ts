import { getTripUrl } from "../../src/tools/get-trip-url.ts";
import { KEY } from "../support/trips.ts";
import { ok, toolWorld } from "../support/tool-world.ts";
import { describe, expect, it } from "vitest";
import { buildTripUrl, pickKey } from "../../src/tools/get-trip-url.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import type { TripPlan } from "../../src/types.ts";

describe("pickKey", () => {
  it("edit mode returns editKey", () => {
    expect(pickKey(queenstownTrip, "edit")).toBe("vzyrsyhgxvonvxcz");
  });

  it("view mode returns viewKey", () => {
    expect(pickKey(queenstownTrip, "view")).toBe("qsqxrlrzov");
  });

  it("suggest mode returns suggestKey", () => {
    expect(pickKey(queenstownTrip, "suggest")).toBe("zztknrxgjxrv");
  });

  it("view mode falls back to editKey when viewKey is missing", () => {
    const trip: TripPlan = { ...queenstownTrip };
    delete trip.viewKey;
    expect(pickKey(trip, "view")).toBe("vzyrsyhgxvonvxcz");
  });

  it("suggest mode falls back to editKey when suggestKey is missing", () => {
    const trip: TripPlan = { ...queenstownTrip };
    delete trip.suggestKey;
    expect(pickKey(trip, "suggest")).toBe("vzyrsyhgxvonvxcz");
  });

  it("falls back to trip.key when neither editKey nor mode-specific key exists", () => {
    const trip: TripPlan = { ...queenstownTrip };
    delete trip.editKey;
    delete trip.viewKey;
    delete trip.suggestKey;
    expect(pickKey(trip, "edit")).toBe("vzyrsyhgxvonvxcz");
    expect(pickKey(trip, "view")).toBe("vzyrsyhgxvonvxcz");
    expect(pickKey(trip, "suggest")).toBe("vzyrsyhgxvonvxcz");
  });
});

describe("buildTripUrl", () => {
  it("builds an edit URL with the default base", () => {
    expect(buildTripUrl(queenstownTrip, "edit")).toBe(
      "https://wanderlog.com/plan/vzyrsyhgxvonvxcz",
    );
  });

  it("builds a view URL", () => {
    expect(buildTripUrl(queenstownTrip, "view")).toBe("https://wanderlog.com/plan/qsqxrlrzov");
  });

  it("builds a suggest URL", () => {
    expect(buildTripUrl(queenstownTrip, "suggest")).toBe("https://wanderlog.com/plan/zztknrxgjxrv");
  });

  it("honors a custom base URL", () => {
    expect(buildTripUrl(queenstownTrip, "edit", "https://staging.wanderlog.com")).toBe(
      "https://staging.wanderlog.com/plan/vzyrsyhgxvonvxcz",
    );
  });
});

describe("getTripUrl", () => {
  it.each([
    [{}, "editkey123", ""],
    [{ mode: "edit" }, "editkey123", ""],
    [{ mode: "view" }, "viewkey123", "\n(Read-only link — safe to share.)"],
    [
      { mode: "suggest" },
      "suggestkey123",
      "\n(Suggest-mode link — collaborators can propose changes.)",
    ],
  ])("answers %j with that link", async (args, key, note) => {
    const w = await toolWorld();

    expect(await w.call("wanderlog_get_trip_url", { trip_key: KEY, ...args })).toEqual(
      ok(`${w.ctx.config.baseUrl}/plan/${key}${note}`),
    );
  });

  it("defaults to the edit link when the handler gets no mode", async () => {
    const w = await toolWorld();
    expect(await getTripUrl(w.ctx, { trip_key: KEY })).toStrictEqual({
      content: [{ type: "text", text: `${w.ctx.config.baseUrl}/plan/editkey123` }],
    });
  });

  it.each([{ trip_key: "" }, { mode: "admin" }])("refuses %j", async (args) => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_get_trip_url", { trip_key: KEY, ...args });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
