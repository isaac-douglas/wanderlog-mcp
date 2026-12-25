// Through the server, so that the input schema and the tool are checked together
import { describe, expect, it } from "vitest";
import { startWorld } from "../support/harness.ts";
import { KEY, LISBON, lisbonTrip } from "../support/trips.ts";

const hotel = { hotel: "Avenida", check_in: "2026-05-03", check_out: "2026-05-04" };
const search = { geo_id: 1, check_in: "2026-05-03", check_out: "2026-05-04" };
const trip = { destination: "Lisbon", start_date: "2026-05-03", end_date: "2026-05-04" };

async function call(tool: string, args: object) {
  const w = await startWorld({ trip: lisbonTrip(), geos: [LISBON] });
  const withKey = ["create_trip", "search_hotels"].includes(tool) ? {} : { trip_key: KEY };
  const result = await w.call(`wanderlog_${tool}`, { ...withKey, ...args });
  return { result, w };
}

describe("dates and times that do not exist", () => {
  it.each<[string, object, string]>([
    ["add_hotel", { ...hotel, check_in: "2026-02-30" }, "check_in"],
    ["add_hotel", { ...hotel, check_out: "2026-06-31" }, "check_out"],
    ["search_hotels", { ...search, check_in: "2026-02-30" }, "check_in"],
    ["search_hotels", { ...search, check_out: "2026-13-01" }, "check_out"],
    ["create_trip", { ...trip, start_date: "2026-02-30" }, "start_date"],
    ["create_trip", { ...trip, end_date: "2027-02-29" }, "end_date"],
    ["add_journal", { place: "Belem", date: "2026-02-30" }, "date"],
    ["add_journal", { place: "Belem", time: "99:99" }, "time"],
    ["add_journal", { place: "Belem", time: "24:00" }, "time"],
    ["edit_journal", { title: "Castle", new_date: "2026-02-30" }, "new_date"],
    ["edit_journal", { title: "Castle", new_time: "25:61" }, "new_time"],
    ["edit_journal", { title: "Castle", date: "2026-02-30", new_title: "x" }, "date"],
    ["list_journal", { date: "2026-04-31" }, "date"],
    ["remove_journal", { title: "Castle", date: "2026-04-31" }, "date"],
    ["add_expense", { amount: 1, description: "x", date: "2026-02-30" }, "date"],
    ["edit_expense", { description: "Seafood", new_date: "2026-02-30" }, "new_date"],
    ["edit_expense", { description: "Seafood", date: "2026-02-30", new_amount: 1 }, "date"],
    ["list_expenses", { date: "2026-00-10" }, "date"],
    ["remove_expense", { description: "Seafood", date: "2026-05-00" }, "date"],
  ])("%s refuses %j", async (tool, args, field) => {
    const { result, w } = await call(tool, args);

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(new RegExp(`^Invalid ${field}: ".*" is not a`));
    expect(w.fake.ops).toEqual([]);
    expect(w.fake.requests.map((r) => r.path).filter((p) => p !== "/api/user")).toEqual([]);
  });

  it.each<[string, object]>([
    ["add_expense", { amount: 1, description: "x", date: "2028-02-29" }],
    ["list_journal", { date: "2028-02-29" }],
    ["edit_journal", { title: "Castle", new_time: "23:59" }],
    ["edit_journal", { title: "Castle", new_time: "00:00" }],
  ])("%s accepts %j", async (tool, args) => {
    const { result } = await call(tool, args);

    expect(result.isError).toBe(false);
  });
});
