import { describe, expect, it } from "vitest";
import { applyOp } from "../../src/ot/apply.ts";
import { deltaToMarkdown } from "../../src/rich-text.ts";
import type { QuillDelta, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { blockPath, ok, sentOps, toolWorld } from "../support/tool-world.ts";
import { KEY, lisbonTrip, placeBlock, S } from "../support/trips.ts";

// Stored rich text comes as `{ops: [...]}` or as the bare array of ops.
const bare = (value: string) => [{ insert: value }] as unknown as QuillDelta;

function withBare(block: object): TripPlan {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.day2]).blocks.push(block as never);
  return trip;
}

const note = () => ({ id: 900, type: "note", text: bare("Ferry at noon\n") });
const stored = (trip: TripPlan) => must(trip.itinerary.sections[S.day2]).blocks[0] as object;

describe("a rich-text payload over a stored bare array", () => {
  it("is composed onto it, and leaves {ops} behind as the server does", () => {
    const doc = { text: [{ insert: "b" }] } as unknown as TripPlan;

    const next = applyOp(doc, [{ p: ["text"], t: "rich-text", o: [{ insert: "a" }] }]);

    expect(next).toEqual({ text: { ops: [{ insert: "ab" }] } });
  });
});

describe("rich text stored as a bare array of ops", () => {
  it("is rendered", () => {
    expect(deltaToMarkdown(bare("Ferry at noon\n"))).toBe("Ferry at noon\n");
  });

  it("is shown by get_trip", async () => {
    const w = await toolWorld(withBare(note()));

    const result = await w.call("wanderlog_get_trip", { trip_key: KEY });

    expect(result.text).toContain("Ferry at noon");
  });

  it("is edited by replacing the stored value with one of the same shape", async () => {
    const w = await toolWorld(withBare(note()));

    const result = await w.call("wanderlog_edit_note", {
      trip_key: KEY,
      old_text: "noon",
      new_text: "one",
    });

    expect(result.isError).toBe(false);
    expect(sentOps(w)).toEqual([
      [
        {
          p: blockPath(S.day2, 0, "text"),
          od: bare("Ferry at noon\n"),
          oi: bare("Ferry at one\n"),
        },
      ],
    ]);
    expect(stored(must(w.fake.trip(KEY)))).toHaveProperty("text", bare("Ferry at one\n"));
  });

  it("is replaced, not prepended to, by annotate_place", async () => {
    const w = await toolWorld(withBare(placeBlock(900, "Kiosk", { text: bare("Old\n") })));

    const result = await w.call("wanderlog_annotate_place", {
      trip_key: KEY,
      place: "Kiosk",
      note: "New",
    });

    expect(result.isError).toBe(false);
    expect(sentOps(w)).toEqual([
      [{ p: blockPath(S.day2, 0, "text"), od: bare("Old\n"), oi: bare("New\n") }],
    ]);
  });

  it("is replaced, not prepended to, by edit_flight", async () => {
    const trip = lisbonTrip();
    const flight = must(must(trip.itinerary.sections[S.flights]).blocks[0]) as { text?: unknown };
    flight.text = bare("Seat 1\n");
    const w = await toolWorld(trip);

    const result = await w.call("wanderlog_edit_flight", {
      trip_key: KEY,
      flight: "TP202",
      notes: "Gate C",
    });

    expect(result.isError).toBe(false);
    expect(sentOps(w)).toEqual([
      [{ p: blockPath(S.flights, 0, "text"), od: bare("Seat 1\n"), oi: bare("Gate C\n") }],
    ]);
  });

  it("is listed, rewritten and compared by the journal tools", async () => {
    const trip = lisbonTrip();
    trip.itinerary.journal = {
      stops: [{ id: 1, type: "stop", title: "Alfama", text: bare("Steep") }],
    };
    const w = await toolWorld(trip);
    const edit = (new_text: string) =>
      w.call("wanderlog_edit_journal", { trip_key: KEY, title: "Alfama", new_text });

    expect((await w.call("wanderlog_list_journal", { trip_key: KEY })).text).toContain("Steep");
    expect(await edit("Steep")).toMatchObject({ isError: false });
    expect(sentOps(w)).toEqual([]);
    expect(await edit("Flat")).toMatchObject({ isError: false });
    expect(sentOps(w)).toEqual([
      [
        {
          p: ["itinerary", "journal", "stops", 0, "text"],
          od: bare("Steep"),
          oi: bare("Flat"),
        },
      ],
    ]);
  });

  it("is found by remove_note and set_checklist_item", async () => {
    const trip = withBare(note());
    must(trip.itinerary.sections[S.day2]).blocks.push({
      id: 901,
      type: "checklist",
      title: "Pack",
      items: [{ id: 1, checked: false, text: bare("Sunhat\n") }],
    } as never);
    const w = await toolWorld(trip);

    const ticked = await w.call("wanderlog_set_checklist_item", {
      trip_key: KEY,
      item: "Sunhat",
      checked: true,
    });
    const removed = await w.call("wanderlog_remove_note", { trip_key: KEY, text: "Ferry" });

    expect(ticked.isError).toBe(false);
    expect(removed).toEqual(ok(expect.stringContaining("Removed") as string));
  });
});
