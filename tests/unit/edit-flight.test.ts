import { describe, expect, it } from "vitest";
import { editFlight } from "../../src/tools/edit-flight.ts";
import type { FlightBlock, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import {
  failure,
  success,
  toolContext,
  type ContextOptions,
  reply,
} from "../support/tool-context.ts";
import { blocksOf, KEY, lisbonTrip, S } from "../support/trips.ts";

const BLOCK = ["itinerary", "sections", S.flights, "blocks", 0];
const at = (...path: string[]) => [...BLOCK, ...path];

/** The Lisbon trip with its one flight (TP 202, EWR → LIS, 3 May 08:00 → 20:00) replaced. */
function withFlight(change: (flight: Record<string, unknown>) => void): TripPlan {
  const trip = lisbonTrip();
  change(must(blocksOf(trip, S.flights)[0]) as unknown as Record<string, unknown>);
  return trip;
}

type Edit = Omit<Parameters<typeof editFlight>[1], "trip_key" | "flight">;

async function edit(args: Edit, trip = lisbonTrip(), options: ContextOptions = {}) {
  const world = toolContext(trip, options);
  const result = await editFlight(world.ctx, { trip_key: KEY, flight: "TP202", ...args });
  return { result, sent: world.submitted };
}

const updated = (label: string) => success(`Updated flight in "Lisbon Getaway" · ${label}.`);
const unchanged = success(
  'Flight TP 202 EWR → LIS 2026-05-03 08:00 in "Lisbon Getaway" already has those values; nothing changed.',
);

describe("editFlight: what is sent and said", () => {
  it.each<[Edit, object, string]>([
    [
      { depart_date: "2026-05-02" },
      { p: at("depart", "date"), od: "2026-05-03", oi: "2026-05-02" },
      "TP 202 EWR → LIS 2026-05-02 08:00 → 2026-05-03 20:00",
    ],
    [
      { depart_time: "09:30" },
      { p: at("depart", "time"), od: "08:00", oi: "09:30" },
      "TP 202 EWR → LIS 2026-05-03 09:30 → 2026-05-03 20:00",
    ],
    [
      { arrive_date: "2026-05-04" },
      { p: at("arrive", "date"), od: "2026-05-03", oi: "2026-05-04" },
      "TP 202 EWR → LIS 2026-05-03 08:00 → 2026-05-04 20:00",
    ],
    [
      { arrive_time: "21:15" },
      { p: at("arrive", "time"), od: "20:00", oi: "21:15" },
      "TP 202 EWR → LIS 2026-05-03 08:00 → 2026-05-03 21:15",
    ],
    [
      { depart_airport: "jfk" },
      { p: at("depart", "airport"), od: { iata: "EWR" }, oi: { iata: "JFK" } },
      "TP 202 JFK → LIS 2026-05-03 08:00 → 2026-05-03 20:00",
    ],
    [
      { arrive_airport: "OPO" },
      { p: at("arrive", "airport"), od: { iata: "LIS" }, oi: { iata: "OPO" } },
      "TP 202 EWR → OPO 2026-05-03 08:00 → 2026-05-03 20:00",
    ],
    [
      { confirmation_number: "  ABC123 " },
      { p: at("confirmationNumber"), oi: "ABC123" },
      "TP 202 EWR → LIS 2026-05-03 08:00 → 2026-05-03 20:00 · conf. ABC123",
    ],
  ])("changes only %j", async (args, op, label) => {
    const { result, sent } = await edit(args);

    expect(reply(result)).toEqual(updated(label));
    expect(sent).toStrictEqual([[op]]);
  });

  it.each<Edit>([
    { depart_airport: "EWR" },
    { depart_airport: "ewr" },
    { arrive_airport: "lis" },
    { depart_date: "2026-05-03", depart_time: "08:00" },
    { confirmation_number: "" },
    { confirmation_number: "   " },
  ])("sends nothing when %j is already so", async (args) => {
    const { result, sent } = await edit(args);

    expect(reply(result)).toEqual(unchanged);
    expect(sent).toEqual([]);
  });

  it("keeps an airport written in lower case when given the same code", async () => {
    const trip = withFlight((f) => (f["depart"] = { airport: { iata: "ewr" } }));

    const { result, sent } = await edit({ depart_airport: "EWR" }, trip);

    expect(reply(result)).toEqual(
      success(
        'Flight TP 202 ewr → LIS in "Lisbon Getaway" already has those values; nothing changed.',
      ),
    );
    expect(sent).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["has no airport", { time: "08:00" }],
    ["has an airport without a code", { airport: { name: "Somewhere" } }],
  ])("sets the airport of a departure that %s", async (_name, depart) => {
    const trip = withFlight((f) => (f["depart"] = depart));
    const od = depart["airport"];

    const { result, sent } = await edit({ depart_airport: "ewr" }, trip);

    expect(result.isError).toBeUndefined();
    expect(sent).toStrictEqual([
      [{ p: at("depart", "airport"), oi: { iata: "EWR" }, ...(od ? { od } : {}) }],
    ]);
  });
});

describe("editFlight: endpoints that are missing", () => {
  it.each<[string, unknown, object]>([
    ["absent", undefined, {}],
    ["null", null, { od: null }],
  ])("writes a whole %s arrival", async (_name, stored, od) => {
    const trip = withFlight((f) => {
      if (stored === undefined) delete f["arrive"];
      else f["arrive"] = stored;
    });

    const { result, sent } = await edit({ arrive_time: "21:00", arrive_airport: "opo" }, trip);

    expect(reply(result)).toEqual(updated("TP 202 EWR → OPO 2026-05-03 08:00 → 21:00"));
    expect(sent).toStrictEqual([
      [{ p: at("arrive"), oi: { time: "21:00", airport: { iata: "OPO" } }, ...od }],
    ]);
  });

  it.each([undefined, null])("leaves an arrival of %j alone for other edits", async (stored) => {
    const trip = withFlight((f) => {
      if (stored === undefined) delete f["arrive"];
      else f["arrive"] = stored;
    });

    const { result, sent } = await edit({ confirmation_number: "Z" }, trip);

    expect(reply(result)).toEqual(updated("TP 202 EWR → ? 2026-05-03 08:00 · conf. Z"));
    expect(sent).toStrictEqual([[{ p: at("confirmationNumber"), oi: "Z" }]]);
  });

  it("shows an arrival date without a time", async () => {
    const trip = withFlight((f) => (f["arrive"] = { date: "2026-05-03" }));

    const { result } = await edit({ confirmation_number: "Z" }, trip);

    expect(reply(result)).toEqual(
      updated("TP 202 EWR → ? 2026-05-03 08:00 → 2026-05-03 · conf. Z"),
    );
  });

  it("leaves a text arrival alone for other edits", async () => {
    const trip = withFlight((f) => (f["arrive"] = "TBD"));

    const { sent } = await edit({ confirmation_number: "Z" }, trip);

    expect(sent).toStrictEqual([[{ p: at("confirmationNumber"), oi: "Z" }]]);
  });

  it("replaces a text arrival without spelling it out", async () => {
    const trip = withFlight((f) => (f["arrive"] = "TBD"));

    const { sent } = await edit({ arrive_time: "21:00" }, trip);

    expect(sent).toStrictEqual([[{ p: at("arrive"), od: "TBD", oi: { time: "21:00" } }]]);
  });

  it("replaces a numeric arrival, naming what was there", async () => {
    const trip = withFlight((f) => (f["arrive"] = 7));

    const { sent } = await edit({ arrive_time: "21:00" }, trip);

    expect(sent).toStrictEqual([[{ p: at("arrive"), od: 7, oi: { time: "21:00" } }]]);
  });
});

describe("editFlight: confirmation number and notes", () => {
  const confirmed = () => withFlight((f) => (f["confirmationNumber"] = "OLD"));

  it("removes a confirmation number", async () => {
    const { result, sent } = await edit({ confirmation_number: "" }, confirmed());

    expect(reply(result)).toEqual(updated("TP 202 EWR → LIS 2026-05-03 08:00 → 2026-05-03 20:00"));
    expect(sent).toStrictEqual([[{ p: at("confirmationNumber"), od: "OLD" }]]);
  });

  it("sends nothing for the confirmation number it has, padded or not", async () => {
    const { result, sent } = await edit({ confirmation_number: " OLD " }, confirmed());

    expect(reply(result)).toEqual(unchanged);
    expect(sent).toEqual([]);
  });

  it("changes nothing when clearing a confirmation number that is stored as null", async () => {
    const trip = withFlight((f) => (f["confirmationNumber"] = null));

    const { result, sent } = await edit({ confirmation_number: "" }, trip);

    expect(reply(result)).toEqual(unchanged);
    expect(sent).toEqual([]);
  });

  it("rewrites existing notes as a text edit", async () => {
    const { sent } = await edit(
      { notes: "Gate C" },
      withFlight((f) => (f["text"] = { ops: [{ insert: "Seat 1\n" }] })),
    );

    expect(sent).toStrictEqual([
      [{ p: at("text"), t: "rich-text", o: [{ delete: 6 }, { insert: "Gate C" }] }],
    ]);
  });

  it("clears the notes with an empty string", async () => {
    const trip = withFlight((f) => (f["text"] = { ops: [{ insert: "Seat 1\n" }] }));
    const world = toolContext(trip);

    const result = await editFlight(world.ctx, { trip_key: KEY, flight: "TP202", notes: "" });

    expect(reply(result)).toEqual(
      success(
        'Updated flight in "Lisbon Getaway" · TP 202 EWR → LIS 2026-05-03 08:00 → 2026-05-03 20:00. Notes now: ""',
      ),
    );
    expect(world.submitted).toStrictEqual([
      [{ p: at("text"), t: "rich-text", o: [{ delete: 6 }] }],
    ]);
    expect(blocksOf(world.snapshot(), S.flights)[0]).toMatchObject({
      text: { ops: [{ insert: "\n" }] },
    });
  });

  it.each<[string, unknown, object]>([
    ["no text", undefined, {}],
    ["null text", null, { od: null }],
    ["text without ops", {}, { od: {} }],
    ["text whose ops are no list", { ops: "x" }, { od: { ops: "x" } }],
  ])("writes fresh notes over %s", async (_name, stored, od) => {
    const trip = withFlight((f) => {
      if (stored === undefined) delete f["text"];
      else f["text"] = stored;
    });

    const { result, sent } = await edit({ notes: "Gate C" }, trip);

    expect(result.isError).toBeUndefined();
    expect(sent).toStrictEqual([[{ p: at("text"), oi: { ops: [{ insert: "Gate C\n" }] }, ...od }]]);
  });
});

describe("editFlight: refusals", () => {
  it("lists the fields when none is given", async () => {
    const { result, sent } = await edit({});

    expect(reply(result)).toEqual(
      failure(
        "At least one of depart_airport, depart_date, depart_time, arrive_airport, arrive_date, arrive_time, confirmation_number, notes must be provided",
      ),
    );
    expect(sent).toEqual([]);
  });

  it.each(["depart_date", "arrive_date"] as const)("rejects an impossible %s", async (field) => {
    // Without a time on the other side the chronology check would not look at the date
    const trip = withFlight((f) => {
      f["depart"] = {};
      f["arrive"] = {};
    });

    const { result, sent } = await edit({ [field]: "2026-02-30" }, trip);

    expect(reply(result)).toEqual(
      failure(
        `Invalid ${field}: "2026-02-30" is not a date on the calendar. Use a real date as YYYY-MM-DD.`,
      ),
    );
    expect(sent).toEqual([]);
  });

  it("refuses a change that lands a flight more than a day before it left", async () => {
    const { result, sent } = await edit({ arrive_date: "2026-05-01" });

    expect(reply(result)).toEqual(
      failure(
        "arrive (2026-05-01 20:00) is more than 24 hours before depart (2026-05-03 08:00), which no time-zone difference can explain.\n\nCheck the arrival date — times are local to each airport.",
      ),
    );
    expect(sent).toEqual([]);
  });

  it.each(["depart.date", "depart.time", "arrive.date", "arrive.time"])(
    "cannot judge the order of a flight without %s",
    async (missing) => {
      const [side, part] = missing.split(".") as ["depart" | "arrive", string];
      const trip = withFlight((f) => {
        // Arrives a week before it leaves, but for the part that is missing
        f["depart"] = { date: "2026-05-10", time: "08:00" };
        f["arrive"] = { date: "2026-05-03", time: "08:00" };
        f[side] = Object.fromEntries(
          Object.entries(f[side] as object).filter(([key]) => key !== part),
        );
      });

      const { result, sent } = await edit({ confirmation_number: "Z" }, trip);

      expect(result.isError).toBeUndefined();
      expect(sent).toStrictEqual([[{ p: at("confirmationNumber"), oi: "Z" }]]);
    },
  );

  it("says how to refer to a flight when the reference matches none", async () => {
    const world = toolContext(lisbonTrip());

    const result = await editFlight(world.ctx, { trip_key: KEY, flight: "DL 1", notes: "x" });

    expect(reply(result)).toEqual(
      failure(
        `No flight matching "DL 1" found in "Lisbon Getaway"\n\nRefer to the flight by code ('UA3553'), route ('EWR-YYZ'), or ordinal ('1st flight').\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "${KEY}" to see the trip's flights.`,
      ),
    );
    expect(world.submitted).toEqual([]);
  });

  it("numbers the candidates of an ambiguous reference", async () => {
    const trip = lisbonTrip();
    const first = must(blocksOf(trip, S.flights)[0]) as FlightBlock;
    blocksOf(trip, S.flights).push({ ...first, id: 112, depart: { date: "2026-05-05" } });
    const world = toolContext(trip);

    const result = await editFlight(world.ctx, { trip_key: KEY, flight: "TP202", notes: "x" });

    expect(reply(result)).toEqual(
      failure(
        'The flight reference "TP202" is ambiguous:\n  1. TP 202 EWR → LIS 2026-05-03 08:00\n  2. TP 202 ? → LIS 2026-05-05\n\nRetry with a flight code, an ordinal prefix such as "1st TP202", or "TP202 on YYYY-MM-DD".',
      ),
    );
    expect(world.submitted).toEqual([]);
  });

  it.each<[string, (trip: TripPlan) => void]>([
    ["has gone", (trip) => blocksOf(trip, S.flights).splice(0)],
    [
      "is no longer a flight",
      (trip) => blocksOf(trip, S.flights).splice(0, 1, { id: 111, type: "note" }),
    ],
  ])("does not claim success when the flight %s afterwards", async (_name, change) => {
    const { result } = await edit({ notes: "x" }, lisbonTrip(), {
      apply: (trip) => {
        const next = structuredClone(trip);
        change(next);
        return next;
      },
    });

    expect(reply(result)).toEqual(failure("Updated flight could not be verified"));
  });
});
