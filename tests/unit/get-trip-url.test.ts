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

  it.each(["view", "suggest"] as const)("never passes the edit key off as the %s key", (mode) => {
    const trip: TripPlan = { ...queenstownTrip, viewKey: "", suggestKey: "" };
    expect(pickKey(trip, mode)).toBeUndefined();
    expect(buildTripUrl(trip, mode)).toBeUndefined();
    delete trip.viewKey;
    delete trip.suggestKey;
    expect(pickKey(trip, mode)).toBeUndefined();
  });

  it("edit mode falls back to the trip's own key", () => {
    const trip: TripPlan = { ...queenstownTrip };
    delete trip.editKey;
    expect(pickKey(trip, "edit")).toBe(queenstownTrip.key);
  });
});

describe("pickKey with keys that can't be trusted", () => {
  const edit = queenstownTrip.editKey;
  it.each(["view", "suggest"] as const)("treats a %s key that would edit as missing", (mode) => {
    const field = mode === "view" ? "viewKey" : "suggestKey";
    for (const value of ["  ", edit, ` ${String(edit)} `]) {
      expect(pickKey({ ...queenstownTrip, [field]: value }, mode)).toBeUndefined();
    }
    expect(pickKey({ ...queenstownTrip, editKey: "e", [field]: "e" }, mode)).toBeUndefined();
    // The trip's own key edits too, whatever the edit key says
    const trip = { ...queenstownTrip, key: "own", [field]: "own" };
    expect(pickKey(trip, mode)).toBeUndefined();
  });

  it("treats a view key that is also the suggest key as missing", () => {
    for (const viewKey of ["s", " s "]) {
      expect(pickKey({ ...queenstownTrip, viewKey, suggestKey: "s" }, "view")).toBeUndefined();
      expect(pickKey({ ...queenstownTrip, viewKey: "s", suggestKey: viewKey }, "view")).toBe(
        undefined,
      );
    }
  });

  it.each(["", "  "])("uses the trip's own key for an edit key of %j", (editKey) => {
    expect(pickKey({ ...queenstownTrip, editKey }, "edit")).toBe(queenstownTrip.key);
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

const VIEW = "\n(View-only link: whoever has it can see the trip but not change it.)";
const EDIT = "\n(Edit link: anyone who has it can change the trip.)";

describe("getTripUrl", () => {
  it.each([
    [{}, "viewkey123", VIEW],
    [{ mode: "view" }, "viewkey123", VIEW],
    [{ mode: "edit" }, "editkey123", EDIT],
    [
      { mode: "suggest" },
      "suggestkey123",
      "\n(Suggest-mode link: whoever has it can propose changes.)",
    ],
  ])("answers %j with that link", async (args, key, note) => {
    const w = await toolWorld();

    expect(await w.call("wanderlog_get_trip_url", { trip_key: KEY, ...args })).toEqual(
      ok(`${w.ctx.config.baseUrl}/plan/${key}${note}`),
    );
  });

  it("gives the view-only link when the handler gets no mode", async () => {
    const w = await toolWorld();
    expect(await getTripUrl(w.ctx, { trip_key: KEY })).toStrictEqual({
      content: [{ type: "text", text: `${w.ctx.config.baseUrl}/plan/viewkey123${VIEW}` }],
    });
  });

  it("does not call the other link an edit link when that is not known", async () => {
    const w = await toolWorld();
    const trip = w.fake.trip(KEY);
    delete trip.editKey;
    delete trip.viewKey;
    w.fake.addTrip(trip);

    expect(await w.call("wanderlog_get_trip_url", { trip_key: KEY })).toEqual({
      isError: true,
      text: `Wanderlog sent no view-only link for "Lisbon Getaway". The link from mode "edit" may let anyone who has it change the trip: ask the user before using that one.`,
    });
  });

  describe("for a trip with no view-only or suggest key", () => {
    const world = async () => {
      const w = await toolWorld();
      const trip = w.fake.trip(KEY);
      delete trip.viewKey;
      delete trip.suggestKey;
      w.fake.addTrip(trip);
      return w;
    };

    it("does not hand out the edit link unasked", async () => {
      const w = await world();

      expect(await w.call("wanderlog_get_trip_url", { trip_key: KEY })).toEqual({
        isError: true,
        text: `Wanderlog sent no view-only link for "Lisbon Getaway". The edit link (mode "edit") lets anyone who has it change the trip: ask the user before using that one.`,
      });
    });

    it.each([
      ["view", "view-only"],
      ["suggest", "suggest-mode"],
    ])("gives no other link in place of the %s one", async (mode, name) => {
      const w = await world();

      expect(await w.call("wanderlog_get_trip_url", { trip_key: KEY, mode })).toEqual({
        isError: true,
        text: `Wanderlog sent no ${name} link for "Lisbon Getaway". The edit link (mode "edit") lets anyone who has it change the trip: ask the user before using that one.`,
      });
    });
  });

  it.each([undefined, "  "])(
    "does not call the trip's own key an edit link when the edit key is %j",
    async (editKey) => {
      const w = await toolWorld();
      const trip = w.fake.trip(KEY);
      delete trip.editKey;
      w.fake.addTrip({ ...trip, ...(editKey === undefined ? {} : { editKey }) });

      expect(await w.call("wanderlog_get_trip_url", { trip_key: KEY, mode: "edit" })).toEqual(
        ok(
          `${w.ctx.config.baseUrl}/plan/${KEY}\n(Wanderlog did not say what this link allows. It may let anyone who has it change the trip.)`,
        ),
      );
    },
  );

  it.each([{ trip_key: "" }, { mode: "admin" }])("refuses %j", async (args) => {
    const w = await toolWorld();
    const result = await w.call("wanderlog_get_trip_url", { trip_key: KEY, ...args });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
