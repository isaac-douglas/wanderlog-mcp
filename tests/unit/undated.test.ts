import { describe, expect, it } from "vitest";
import { formatTrip, formatTripList } from "../../src/formatters/trip-summary.ts";
import type { TripPlan, TripPlanSummary } from "../../src/types.ts";
import { lisbonTrip } from "../support/trips.ts";

/** As a guide without dates arrives: nulls where types.ts claims values. */
function undated(changes: Record<string, unknown> = {}): TripPlan {
  return {
    ...lisbonTrip(),
    title: "Eat Lisbon",
    startDate: null,
    endDate: null,
    days: null,
    placeCount: 13,
    itinerary: { sections: [] },
    ...changes,
  } as unknown as TripPlan;
}

describe("a trip or guide with no dates", () => {
  it("leaves dates and days out of the header", () => {
    expect(formatTrip(undated(), "concise")).toBe("Eat Lisbon · 13 places");
  });

  it("leaves out each missing part by itself", () => {
    expect(formatTrip(undated({ placeCount: null }), "concise")).toBe("Eat Lisbon");
    expect(formatTrip(undated({ startDate: "2026-05-01" }), "concise")).toBe(
      "Eat Lisbon · from 2026-05-01 · 13 places",
    );
    expect(formatTrip(undated({ endDate: "2026-05-02" }), "concise")).toBe(
      "Eat Lisbon · until 2026-05-02 · 13 places",
    );
    expect(formatTrip(undated({ days: 0, placeCount: 0 }), "concise")).toBe(
      "Eat Lisbon · 0 places",
    );
  });

  it("leaves an unknown privacy out of the detailed header", () => {
    expect(formatTrip(undated({ privacy: null }), "detailed", undefined, true)).toBe(
      "Eat Lisbon · 13 places",
    );
  });

  it("leaves unknown dates and counts out of the detailed trip list", () => {
    const trip = { id: 1, key: "abc", title: "Someday" } as TripPlanSummary;
    expect(formatTripList([trip], "detailed")).toBe(
      "Title:    Someday\nKey:      abc\nID:       1",
    );
    expect(
      formatTripList([{ ...trip, endDate: "2026-05-02", placeCount: 0 }], "detailed"),
    ).toContain("Dates:    ? → 2026-05-02\nPlaces:   0");
  });

  it("marks the one date missing from a trip in the list", () => {
    const trip = { id: 1, key: "abc", title: "Someday", startDate: "2026-05-01" };

    expect(formatTripList([trip], "detailed")).toContain("Dates:    2026-05-01 → ?");
  });
});
