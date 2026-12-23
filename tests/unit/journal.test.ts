import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { RestClient } from "../../src/transport/rest.ts";
import type { JournalStop, PlaceData, TripPlan } from "../../src/types.ts";
import {
  findStopMatches,
  findTripPlaces,
  formatStop,
  formatStopCandidateList,
  getJournalStops,
  placeItineraryDate,
} from "../../src/tools/journal-shared.ts";
import { listJournal } from "../../src/tools/list-journal.ts";
import { addJournal } from "../../src/tools/add-journal.ts";
import { editJournal } from "../../src/tools/edit-journal.ts";
import { removeJournal } from "../../src/tools/remove-journal.ts";
import { journalTrip } from "../fixtures/journal-trip.ts";
import { must } from "../support/must.ts";
import { failed, said, toolContext, type ContextOptions } from "../support/tool-context.ts";
import {
  anyId,
  blocksOf,
  KEY,
  LISBON,
  lisbonTrip,
  place,
  placeBlock,
  S,
} from "../support/trips.ts";

function fresh(trip: TripPlan): TripPlan {
  return structuredClone(trip);
}

type RestMock = Partial<Pick<RestClient, "searchPlacesAutocomplete" | "getPlaceDetails">>;

function makeFakeContext(
  trip: TripPlan,
  rest: RestMock = {},
): { ctx: AppContext; submittedOps: Json0Op[][] } {
  const submittedOps: Json0Op[][] = [];
  const entry = {
    snapshot: structuredClone(trip),
    version: 1,
    geos: [{ id: 1, name: "Fukuoka", latitude: 33.59, longitude: 130.4 }],
  };
  const ctx = {
    userId: 555,
    rest: {
      searchPlacesAutocomplete:
        rest.searchPlacesAutocomplete ??
        (() => Promise.resolve([{ place_id: "ChIJnew", description: "X" }])),
      getPlaceDetails:
        rest.getPlaceDetails ??
        ((id: string) => Promise.resolve({ name: "New Place", place_id: id })),
    },
    pool: {
      get: () => ({
        isSubscribed: true,
        version: 1,
        submit(ops: Json0Op[]) {
          submittedOps.push(ops);
          return Promise.resolve();
        },
      }),
    },
    tripCache: {
      get: () => Promise.resolve(entry.snapshot),
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;
  return { ctx, submittedOps };
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

describe("getJournalStops / findStopMatches / formatStop", () => {
  it("returns indexed stops", () => {
    const stops = getJournalStops(fresh(journalTrip));
    expect(stops).toHaveLength(3);
    expect(must(stops[0]).index).toBe(0);
  });

  it("returns empty when there is no journal", () => {
    const trip = fresh(journalTrip);
    delete (trip.itinerary as { journal?: unknown }).journal;
    expect(getJournalStops(trip)).toHaveLength(0);
  });

  it("matches a title substring case-insensitively", () => {
    expect(findStopMatches(fresh(journalTrip), { title: "FUSHIMI" })).toHaveLength(1);
  });

  it("returns multiple matches for a shared title", () => {
    expect(findStopMatches(fresh(journalTrip), { title: "ganso" })).toHaveLength(2);
  });

  it("matches across diacritics (Senso-ji finds Sensō-ji)", () => {
    const trip = fresh(journalTrip);
    must(trip.itinerary.journal?.stops?.[0]).title = "Sensō-ji";
    expect(findStopMatches(trip, { title: "senso-ji" })).toHaveLength(1);
  });

  it("narrows duplicates with a date filter", () => {
    const m = findStopMatches(fresh(journalTrip), { title: "ganso", date: "2026-05-31" });
    expect(m).toHaveLength(1);
    expect(must(m[0]).index).toBe(2);
  });

  it("formats a stop with title, datetime, and text preview", () => {
    const stop = must(fresh(journalTrip).itinerary.journal?.stops?.[0]);
    expect(formatStop(stop)).toBe(
      'Ganso Hakata Mentaiju — 2026-05-29 09:00 — "Best mentaiko rice in the city."',
    );
  });
});

// ---------------------------------------------------------------------------
// listJournal
// ---------------------------------------------------------------------------

describe("listJournal", () => {
  it("lists stops and the summary", async () => {
    const { ctx } = makeFakeContext(journalTrip);
    const res = await listJournal(ctx, { trip_key: "journaltripkey" });
    expect(res.isError).toBeUndefined();
    const text = must(res.content[0]).text;
    expect(text).toContain("3 journal stops");
    expect(text).toContain("Fushimi Inari Taisha");
    expect(text).toContain("Journal summary:");
  });

  it("filters by title", async () => {
    const { ctx } = makeFakeContext(journalTrip);
    const res = await listJournal(ctx, { trip_key: "journaltripkey", title: "fushimi" });
    expect(must(res.content[0]).text).toContain("1 journal stop");
    expect(must(res.content[0]).text).not.toContain("Ganso");
  });

  it("returns a friendly message when there are no stops", async () => {
    const trip = fresh(journalTrip);
    must(trip.itinerary.journal).stops = [];
    const { ctx } = makeFakeContext(trip);
    const res = await listJournal(ctx, { trip_key: "journaltripkey" });
    expect(res.isError).toBeUndefined();
    expect(must(res.content[0]).text).toContain("no journal stops yet");
  });
});

// ---------------------------------------------------------------------------
// addJournal
// ---------------------------------------------------------------------------

describe("addJournal", () => {
  const noSearch = {
    searchPlacesAutocomplete: () => {
      return Promise.reject(new Error("should not search"));
    },
  };

  it("reuses an existing itinerary place without searching", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip, noSearch);
    const res = await addJournal(ctx, {
      trip_key: "journaltripkey",
      place: "Ohori", // matches "Ōhori Park" via diacritic folding
      text: "Cherry blossoms by the lake.",
      date: "2026-05-31",
    });
    expect(res.isError).toBeUndefined();
    expect(must(res.content[0]).text).toContain("reused a place already in your trip");

    const op = must(submittedOps[0])[0] as { p: (string | number)[]; li: JournalStop };
    expect(op.p).toEqual(["itinerary", "journal", "stops", 3]); // appended after 3 existing
    expect(op.li.type).toBe("confirmed");
    expect(op.li.title).toBe("Ōhori Park"); // defaults to the reused place name
    expect(op.li.place).toEqual({ name: "Ōhori Park", place_id: "ChIJohori" });
    expect(op.li.dateTime).toBe("2026-05-31T09:00+09:00"); // offset reused from existing stops
    expect(op.li.media).toEqual([]);
    expect(op.li.text).toEqual({ ops: [{ insert: "Cherry blossoms by the lake." }] });
  });

  it("reuses an existing place without searching when allow_new_place is set", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip, noSearch);
    const res = await addJournal(ctx, {
      trip_key: "journaltripkey",
      place: "Ohori",
      allow_new_place: true,
    });

    expect(res.isError).toBeUndefined();
    expect(submittedOps).toHaveLength(1);
    const op = must(submittedOps[0])[0] as { li: { place: { place_id: string } } };
    expect(op.li.place.place_id).toBe("ChIJohori");
  });

  it("defaults the date to the place's itinerary day when reused", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip, noSearch);
    const res = await addJournal(ctx, {
      trip_key: "journaltripkey",
      place: "Tocho", // "Tōchō-ji Temple", scheduled on 2026-05-29
      text: "A quiet temple.",
    });
    expect(res.isError).toBeUndefined();
    const op = must(submittedOps[0])[0] as {
      li: { dateTime: string; place: { place_id: string } };
    };
    expect(op.li.dateTime).toBe("2026-05-29T09:00+09:00"); // the day it's planned on
    expect(op.li.place.place_id).toBe("ChIJtochoji");
  });

  it("reuses a place from an existing journal stop", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip, noSearch);
    const res = await addJournal(ctx, { trip_key: "journaltripkey", place: "ganso" });
    expect(res.isError).toBeUndefined();
    const op = must(submittedOps[0])[0] as { li: { place: { place_id: string } } };
    expect(op.li.place.place_id).toBe("ChIJmentaiju");
  });

  it("prompts (no mutation) when the place isn't in the trip", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip, noSearch);
    const res = await addJournal(ctx, { trip_key: "journaltripkey", place: "Canal City" });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("isn't a place in");
    expect(must(res.content[0]).text).toContain("allow_new_place");
    expect(submittedOps).toHaveLength(0);
  });

  it("adds a new place when allow_new_place is set", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip, {
      searchPlacesAutocomplete: () =>
        Promise.resolve([{ place_id: "ChIJcanal", description: "Canal City" }]),
      getPlaceDetails: (id) => Promise.resolve({ name: "Canal City Hakata", place_id: id }),
    });
    const res = await addJournal(ctx, {
      trip_key: "journaltripkey",
      place: "Canal City",
      allow_new_place: true,
      date: "2026-05-31",
    });
    expect(res.isError).toBeUndefined();
    expect(must(res.content[0]).text).toContain("new place");
    const op = must(submittedOps[0])[0] as { li: { place: PlaceData; dateTime: string } };
    expect(op.li.place).toEqual({ name: "Canal City Hakata", place_id: "ChIJcanal" });
    expect(op.li.dateTime).toBe("2026-05-31T09:00+09:00");
  });

  it("errors when the override search finds nothing", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip, {
      searchPlacesAutocomplete: () => Promise.resolve([]),
    });
    const res = await addJournal(ctx, {
      trip_key: "journaltripkey",
      place: "nowhere_xyz",
      allow_new_place: true,
    });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("No place found");
    expect(submittedOps).toHaveLength(0);
  });

  it("is ambiguous when multiple trip places match", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await addJournal(ctx, { trip_key: "journaltripkey", place: "tai" });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("matches 2 places");
    expect(submittedOps).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// removeJournal
// ---------------------------------------------------------------------------

describe("removeJournal", () => {
  it("returns not-found when nothing matches", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await removeJournal(ctx, { trip_key: "journaltripkey", title: "nope" });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("not found");
    expect(submittedOps).toHaveLength(0);
  });

  it("returns a candidate list and does not mutate when ambiguous", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await removeJournal(ctx, { trip_key: "journaltripkey", title: "ganso" });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("matches 2 journal stops");
    expect(submittedOps).toHaveLength(0);
  });

  it("deletes the matched stop with a JSON0 ld carrying the full object", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await removeJournal(ctx, { trip_key: "journaltripkey", title: "fushimi" });
    expect(res.isError).toBeUndefined();
    const op = must(submittedOps[0])[0] as { p: (string | number)[]; ld: { id: number } };
    expect(op.p).toEqual(["itinerary", "journal", "stops", 1]);
    expect(op.ld.id).toBe(571059555);
    // applies cleanly, removing only that stop
    const next = applyOp(fresh(journalTrip), must(submittedOps[0]));
    expect(must(next.itinerary.journal?.stops).map((s) => s.title)).toEqual([
      "Ganso Hakata Mentaiju",
      "Ganso Hakata Mentaiju",
    ]);
  });
});

// ---------------------------------------------------------------------------
// editJournal
// ---------------------------------------------------------------------------

describe("editJournal", () => {
  it("rejects when no new_* value is supplied", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await editJournal(ctx, { trip_key: "journaltripkey", title: "fushimi" });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("Nothing to edit");
    expect(submittedOps).toHaveLength(0);
  });

  it("requires a title when editing stop fields", async () => {
    const { ctx } = makeFakeContext(journalTrip);
    const res = await editJournal(ctx, { trip_key: "journaltripkey", new_text: "x" });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("Provide 'title'");
  });

  it("returns a candidate list and does not mutate when ambiguous", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await editJournal(ctx, {
      trip_key: "journaltripkey",
      title: "ganso",
      new_text: "x",
    });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("matches 2 journal stops");
    expect(submittedOps).toHaveLength(0);
  });

  it("edits title and text with od+oi for only those fields", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await editJournal(ctx, {
      trip_key: "journaltripkey",
      title: "fushimi",
      new_title: "Fushimi Inari (early)",
      new_text: "Beat the crowds.",
    });
    expect(res.isError).toBeUndefined();
    const ops = must(submittedOps[0]);
    expect(ops).toContainEqual({
      p: ["itinerary", "journal", "stops", 1, "title"],
      od: "Fushimi Inari Taisha",
      oi: "Fushimi Inari (early)",
    });
    expect(ops).toContainEqual({
      p: ["itinerary", "journal", "stops", 1, "text"],
      od: { ops: [{ insert: "Hiked the torii gates at dawn." }] },
      oi: { ops: [{ insert: "Beat the crowds." }] },
    });
  });

  it("edits the date while preserving the timezone offset", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await editJournal(ctx, {
      trip_key: "journaltripkey",
      title: "fushimi",
      new_date: "2026-05-28",
    });
    expect(res.isError).toBeUndefined();
    expect(must(submittedOps[0])[0]).toEqual({
      p: ["itinerary", "journal", "stops", 1, "dateTime"],
      od: "2026-05-30T09:00+09:00",
      oi: "2026-05-28T09:00+09:00",
    });
  });

  it("edits the trip-level summary without a stop title", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    const res = await editJournal(ctx, {
      trip_key: "journaltripkey",
      new_summary: "Best food trip ever.",
    });
    expect(res.isError).toBeUndefined();
    expect(must(submittedOps[0])[0]).toEqual({
      p: ["itinerary", "journal", "summary"],
      od: "Three days of food in Fukuoka.",
      oi: "Best food trip ever.",
    });
  });

  it("preserves place and media when applied via applyOp", async () => {
    const { ctx, submittedOps } = makeFakeContext(journalTrip);
    await editJournal(ctx, {
      trip_key: "journaltripkey",
      title: "fushimi",
      new_title: "Fushimi Inari (early)",
      new_text: "Beat the crowds.",
    });
    const next = applyOp(fresh(journalTrip), must(submittedOps[0]));
    const stop = must(next.itinerary.journal?.stops?.[1]);
    expect(stop.title).toBe("Fushimi Inari (early)");
    expect(stop.place).toEqual({ name: "Fushimi Inari Taisha", place_id: "ChIJfushimi" });
    expect(stop.media).toHaveLength(1);
  });
});

const STOP = must(must(lisbonTrip().itinerary.journal).stops?.[0]);
const STOP_PATH = ["itinerary", "journal", "stops", 0];
const CASTLE_LINE = 'Castle — 2026-05-03 10:00 — "Great views"';

function withStops(...stops: JournalStop[]): TripPlan {
  const trip = lisbonTrip();
  must(trip.itinerary.journal).stops = stops;
  return trip;
}

const bare = (id: number, extra: Partial<JournalStop> = {}): JournalStop => ({
  id,
  type: "confirmed",
  ...extra,
});

/** Leaves the cache as `change` makes it, whatever was sent. */
const cacheBecomes = (change: (trip: TripPlan) => void): ContextOptions => ({
  afterSubmit: (trip) => {
    const next = structuredClone(trip);
    change(next);
    return next;
  },
});

afterEach(() => {
  vi.useRealTimers();
});

const today = (now: string) => vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });

describe("formatStop", () => {
  const long = "x".repeat(61);

  it.each<[Partial<JournalStop>, string]>([
    [{}, "(untitled stop) — (no date)"],
    [{ title: "  ", place: place("Castle") }, "Castle — (no date)"],
    [{ title: " Tea ", place: place("Castle") }, "Tea — (no date)"],
    [{ title: "T", place: { name: "", place_id: "p" } }, "T — (no date)"],
    [{ dateTime: "2026-05-03T10:00+01:00" }, "(untitled stop) — 2026-05-03 10:00"],
    [{ title: "T", text: { ops: [{ insert: " \n " }] } }, "T — (no date)"],
    [
      { title: "T", text: { ops: [{ insert: " a\nb\n" }, { insert: { image: "k" } }, {}] } },
      'T — (no date) — "a b"',
    ],
    [{ title: "T", text: { ops: [{ insert: "a" }, { insert: "b" }] } }, 'T — (no date) — "ab"'],
    [{ title: "T", text: {} }, "T — (no date)"],
    [
      { title: "T", text: { ops: [{ insert: "x".repeat(60) }] } },
      `T — (no date) — "${"x".repeat(60)}"`,
    ],
    [{ title: "T", text: { ops: [{ insert: long }] } }, `T — (no date) — "${"x".repeat(57)}…"`],
  ])("labels %j", (extra, label) => {
    expect(formatStop(bare(1, extra))).toBe(label);
  });
});

describe("formatStopCandidateList", () => {
  const matches = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      index,
      stop: bare(index, { title: `s${String(index + 1)}` }),
    }));
  const lines = Array.from(
    { length: 10 },
    (_, i) => `  ${String(i + 1)}. s${String(i + 1)} — (no date)`,
  );

  it("lists ten and no more, counting the rest", () => {
    expect(formatStopCandidateList(matches(10))).toBe(lines.join("\n"));
    expect(formatStopCandidateList(matches(13))).toBe([...lines, "  (3 more…)"].join("\n"));
  });
});

describe("findStopMatches with parts missing", () => {
  const trip = withStops(bare(1));

  it.each([{ title: "a" }, { date: "2026-05-03" }])("does not match a bare stop by %j", (f) => {
    expect(findStopMatches(trip, f)).toEqual([]);
  });

  it("matches a bare stop against no filter", () => {
    expect(findStopMatches(trip, { title: "" })).toEqual([{ index: 0, stop: bare(1) }]);
  });
});

describe("findTripPlaces", () => {
  it("lists a place once, from the itinerary and the journal alike", () => {
    const noId = { name: "Kiosk", place_id: "" };
    const trip = withStops(
      bare(1, { place: place("Castle") }),
      bare(2, { place: noId }),
      bare(3, { place: { ...noId } }),
      bare(4, { place: { name: "Kiosk Two", place_id: "" } }),
      bare(5, { place: { name: "", place_id: "nameless" } }),
      bare(6),
    );

    expect(findTripPlaces(trip, "castle")).toEqual([place("Castle")]);
    expect(findTripPlaces(trip, "KIOSK").map((p) => p.name)).toEqual(["Kiosk", "Kiosk Two"]);
    expect(findTripPlaces(trip, "").map((p) => p.place_id)).not.toContain("nameless");
  });

  it("keeps the itinerary's copy of a place over the journal's", () => {
    const trip = withStops(bare(1, { place: place("Castle", { rating: 1 }) }));

    expect(findTripPlaces(trip, "castle")).toStrictEqual([place("Castle")]);
  });

  it("takes places from place blocks only, ignoring accents", () => {
    const trip = withStops();
    // An unknown block type that happens to carry a place
    const odd = { id: 9, type: "mystery", place: place("Ghost") };
    blocksOf(trip, S.food).push(odd);
    blocksOf(trip, S.food).push(placeBlock(10, "Pastéis"));

    expect(findTripPlaces(trip, "ghost")).toEqual([]);
    expect(findTripPlaces(trip, "pasteis").map((p) => p.name)).toEqual(["Pastéis"]);
  });
});

describe("placeItineraryDate", () => {
  it("gives the day that schedules the place, and nothing for a listed or unknown one", () => {
    const trip = lisbonTrip();

    expect(placeItineraryDate(trip, place("Belem Tower"))).toBe("2026-05-03");
    expect(placeItineraryDate(trip, place("Castle"))).toBeUndefined();
    expect(placeItineraryDate(trip, place("Nowhere"))).toBeUndefined();
  });

  it("needs a day section, with a date, holding a place block", () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.places]).date = "2026-05-04";
    const odd = { id: 9, type: "mystery", place: place("Castle") };
    blocksOf(trip, S.day2).push(odd);
    must(trip.itinerary.sections[S.day1]).date = null;

    expect(placeItineraryDate(trip, place("Castle"))).toBeUndefined();
    expect(placeItineraryDate(trip, place("Belem Tower"))).toBeUndefined();
  });
});

describe("list_journal reply", () => {
  const list = (filters: object, trip = lisbonTrip()) =>
    listJournal(toolContext(trip).ctx, { trip_key: KEY, ...filters });

  it("lists one stop without a summary", async () => {
    expect(await list({})).toEqual(
      said(`1 journal stop in "Lisbon Getaway":\n  1. ${CASTLE_LINE}`),
    );
  });

  it("lists several stops and the trimmed summary", async () => {
    const trip = withStops(STOP, bare(2, { title: "Tea" }));
    must(trip.itinerary.journal).summary = "  Good week \n";

    expect(await list({}, trip)).toEqual(
      said(
        `2 journal stops in "Lisbon Getaway":\n  1. ${CASTLE_LINE}\n  2. Tea — (no date)\n\nJournal summary: "Good week"`,
      ),
    );
  });

  it.each([{ title: "zzz" }, { date: "2026-05-04" }])("says nothing matches %j", async (filter) => {
    expect(await list(filter)).toEqual(
      said('No journal stops match those filters in "Lisbon Getaway".'),
    );
  });

  it.each<[string, (trip: TripPlan) => void]>([
    ["no journal", (trip) => delete trip.itinerary.journal],
    ["no stops", (trip) => (must(trip.itinerary.journal).stops = [])],
  ])("points at add_journal for %s", async (_name, change) => {
    const trip = lisbonTrip();
    change(trip);

    expect(await list({}, trip)).toEqual(
      said('"Lisbon Getaway" has no journal stops yet. Add one with wanderlog_add_journal.'),
    );
  });
});

describe("remove_journal reply", () => {
  const remove = async (args: object, trip = lisbonTrip(), options: ContextOptions = {}) => {
    const made = toolContext(trip, options);
    const result = await removeJournal(made.ctx, { trip_key: KEY, title: "castle", ...args });
    return { result, sent: made.sent };
  };

  it("names what it removed", async () => {
    const { result, sent } = await remove({});

    expect(result).toEqual(said(`Removed journal stop ${CASTLE_LINE} from "Lisbon Getaway".`));
    expect(sent).toStrictEqual([[{ p: STOP_PATH, ld: STOP }]]);
  });

  it("honours the date filter", async () => {
    const { result, sent } = await remove({ date: "2026-05-04" });

    expect(result).toEqual(failed("Journal stop 'castle' not found"));
    expect(sent).toEqual([]);
  });

  it("lists the candidates and how to choose", async () => {
    const { result, sent } = await remove({}, withStops(STOP, bare(2, { title: "Castle gate" })));

    expect(result).toEqual(
      failed(
        `"castle" matches 2 journal stops:\n  1. ${CASTLE_LINE}\n  2. Castle gate — (no date)\n\nRe-call with a more specific title, or add a date filter to pick one.`,
      ),
    );
    expect(sent).toEqual([]);
  });

  it("does not claim success while the stop is still there", async () => {
    const { result } = await remove({}, lisbonTrip(), { afterSubmit: (trip) => trip });

    expect(result).toEqual(failed("Removed journal stop is still present"));
  });

  it.each<[string, (trip: TripPlan) => void]>([
    ["journal", (trip) => delete trip.itinerary.journal],
    ["list of stops", (trip) => delete must(trip.itinerary.journal).stops],
  ])("succeeds when the %s is gone afterwards", async (_name, change) => {
    const { result } = await remove({}, lisbonTrip(), cacheBecomes(change));

    expect(result.isError).toBeUndefined();
  });
});

describe("edit_journal: what is sent and said", () => {
  type Edit = Partial<Parameters<typeof editJournal>[1]>;
  const edit = async (args: Edit, trip = lisbonTrip(), options: ContextOptions = {}) => {
    const made = toolContext(trip, options);
    const result = await editJournal(made.ctx, { trip_key: KEY, ...args });
    return { result, sent: made.sent };
  };
  const updated = (changes: string) =>
    said(`Updated stop ${CASTLE_LINE} in "Lisbon Getaway": ${changes}.`);
  const field = (name: string) => [...STOP_PATH, name];

  it.each<[Edit, object, string]>([
    [{ new_title: "Fort" }, { p: field("title"), od: "Castle", oi: "Fort" }, 'title → "Fort"'],
    [
      { new_text: "Rain" },
      { p: field("text"), od: STOP.text, oi: { ops: [{ insert: "Rain" }] } },
      "text",
    ],
    [
      { new_date: "2026-05-04" },
      { p: field("dateTime"), od: STOP.dateTime, oi: "2026-05-04T10:00+01:00" },
      "when → 2026-05-04 10:00",
    ],
    [
      { new_time: "18:45" },
      { p: field("dateTime"), od: STOP.dateTime, oi: "2026-05-03T18:45+01:00" },
      "when → 2026-05-03 18:45",
    ],
  ])("sends only what %j changes", async (args, op, changes) => {
    const { result, sent } = await edit({ title: "castle", ...args });

    expect(result).toEqual(updated(changes));
    expect(sent).toStrictEqual([[op]]);
  });

  it.each<Edit>([
    { title: "castle", new_title: "Castle" },
    { title: "castle", new_text: "Great views" },
    { title: "castle", new_date: "2026-05-03", new_time: "10:00" },
    { new_summary: "" },
  ])("sends nothing when %j is already so", async (args) => {
    const trip = lisbonTrip();
    must(trip.itinerary.journal).summary = "";

    const { result, sent } = await edit(args, trip);

    expect(result).toEqual(said('No changes — those values already match in "Lisbon Getaway".'));
    expect(sent).toEqual([]);
  });

  it("changes a stop and the summary together", async () => {
    const { result, sent } = await edit({
      title: "castle",
      new_title: "Fort",
      new_summary: "Fine",
    });

    expect(result).toEqual(updated('title → "Fort", journal summary'));
    expect(sent).toStrictEqual([
      [
        { p: field("title"), od: "Castle", oi: "Fort" },
        { p: ["itinerary", "journal", "summary"], oi: "Fine" },
      ],
    ]);
  });

  it("replaces the summary alone", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.journal).summary = "Old";

    const { result, sent } = await edit({ new_summary: "New" }, trip);

    expect(result).toEqual(said('Updated journal in "Lisbon Getaway": journal summary.'));
    expect(sent).toStrictEqual([
      [{ p: ["itinerary", "journal", "summary"], od: "Old", oi: "New" }],
    ]);
  });

  it("writes a summary for a trip with no journal yet", async () => {
    const trip = lisbonTrip();
    delete trip.itinerary.journal;

    // The write cannot apply to such a trip (a listed bug), so the cache is left alone here
    const { result } = await edit({ new_summary: "New" }, trip, { afterSubmit: (t) => t });

    expect(result).toEqual(said('Updated journal in "Lisbon Getaway": journal summary.'));
  });

  it.each<[string, string | undefined, Edit, string]>([
    ["no time of day", undefined, { new_date: "2026-05-04" }, "2026-05-04T09:00"],
    ["no date", undefined, { new_time: "07:00" }, "2027-03-09T07:00"],
    ["only a date", "2026-05-03", { new_time: "07:00" }, "2026-05-03T07:00"],
    [
      "something after its offset",
      "2026-05-03T10:00+01:00x",
      { new_time: "07:00" },
      "2026-05-03T07:00",
    ],
    [
      "a negative offset",
      "2026-05-03T10:00-03:30",
      { new_time: "07:00" },
      "2026-05-03T07:00-03:30",
    ],
  ])("dates a stop that has %s", async (_name, dateTime, args, next) => {
    today("2027-03-09T23:59:59Z");
    const trip = withStops(bare(1, { title: "Castle", ...(dateTime && { dateTime }) }));

    const { sent } = await edit({ title: "castle", ...args }, trip);

    expect(sent).toStrictEqual([
      [{ p: field("dateTime"), oi: next, ...(dateTime && { od: dateTime }) }],
    ]);
  });

  it("inserts the text of a stop that had none", async () => {
    const { sent } = await edit(
      { title: "castle", new_text: "" },
      withStops(bare(1, { title: "Castle" })),
    );

    expect(sent).toStrictEqual([[{ p: field("text"), oi: { ops: [{ insert: "" }] } }]]);
  });

  it.each<[Edit, string]>([
    [
      {},
      "Nothing to edit — supply at least one of new_title, new_text, new_date, new_time, or new_summary.",
    ],
    [
      { title: "castle" },
      "Nothing to edit — supply at least one of new_title, new_text, new_date, new_time, or new_summary.",
    ],
    [{ new_time: "07:00" }, "Provide 'title' to identify which journal stop to edit."],
    [{ title: "zzz", new_time: "07:00" }, "Journal stop 'zzz' not found"],
    [{ title: "castle", date: "2026-05-04", new_time: "07:00" }, "Journal stop 'castle' not found"],
  ])("refuses %j", async (args, message) => {
    const { result, sent } = await edit(args);

    expect(result).toEqual(failed(message));
    expect(sent).toEqual([]);
  });

  it("lists the candidates and how to choose", async () => {
    const { result, sent } = await edit(
      { title: "castle", new_time: "07:00" },
      withStops(STOP, bare(2, { title: "Castle gate" })),
    );

    expect(result).toEqual(
      failed(
        `"castle" matches 2 journal stops:\n  1. ${CASTLE_LINE}\n  2. Castle gate — (no date)\n\nRe-call with a more specific title, or add a date filter to pick one.`,
      ),
    );
    expect(sent).toEqual([]);
  });
});

describe("add_journal: what is sent and said", () => {
  type Stop = Partial<Parameters<typeof addJournal>[1]>;
  const MARKET = place("Time Out Market");

  const add = async (args: Stop, trip = lisbonTrip(), options: ContextOptions = {}) => {
    const made = toolContext(trip, { geos: [LISBON], found: [MARKET], ...options });
    const result = await addJournal(made.ctx, { trip_key: KEY, place: "market", ...args });
    return { result, sent: made.sent, requests: made.requests };
  };

  const stop = (extra: object) => ({
    id: anyId,
    type: "confirmed",
    title: "Time Out Market",
    place: MARKET,
    media: [],
    ...extra,
  });
  const at = (index: number) => ["itinerary", "journal", "stops", index];

  it("searches near the trip for a new place, dates it today and takes the trip's offset", async () => {
    today("2027-03-09T23:59:59Z");

    const { result, sent, requests } = await add({ allow_new_place: true, text: "Yum" });

    expect(result).toEqual(
      said(
        'Added journal stop "Time Out Market" (2027-03-09) at Time Out Market in "Lisbon Getaway" (new place — Time Out Market wasn\'t in your itinerary).',
      ),
    );
    expect(requests).toEqual([
      [
        "search",
        {
          input: "market",
          sessionToken: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
          location: { latitude: 38.7, longitude: -9.1 },
          radius: 15000,
        },
      ],
      ["details", MARKET.place_id],
    ]);
    expect(sent).toStrictEqual([
      [
        {
          p: at(1),
          li: stop({ dateTime: "2027-03-09T09:00+01:00", text: { ops: [{ insert: "Yum" }] } }),
        },
      ],
    ]);
  });

  it("uses the title, date and time it is given", async () => {
    const { result, sent } = await add({
      allow_new_place: true,
      title: "Lunch",
      text: "",
      date: "2026-05-04",
      time: "13:30",
    });

    expect(result).toEqual(
      said(
        'Added journal stop "Lunch" (2026-05-04) at Time Out Market in "Lisbon Getaway" (new place — Time Out Market wasn\'t in your itinerary).',
      ),
    );
    expect(sent).toStrictEqual([
      [{ p: at(1), li: stop({ title: "Lunch", dateTime: "2026-05-04T13:30+01:00" }) }],
    ]);
  });

  it.each<[string, (string | undefined)[], string]>([
    ["no stop has one", [undefined, "2026-05-03T10:00", "2026-05-03T10:00+01:00x"], ""],
    ["a later stop has it", [undefined, "2026-05-03T10:00-03:30"], "-03:30"],
  ])("sends the offset when %s", async (_name, times, offset) => {
    const trip = withStops(
      ...times.map((dateTime, i) => bare(i, { ...(dateTime && { dateTime }) })),
    );

    const { sent } = await add({ allow_new_place: true, date: "2026-05-04" }, trip);

    expect(sent).toStrictEqual([
      [{ p: at(times.length), li: stop({ dateTime: `2026-05-04T09:00${offset}` }) }],
    ]);
  });

  it("reuses a scheduled place on its day without searching", async () => {
    const { result, sent, requests } = await add({ place: "belem", allow_new_place: true });

    expect(result).toEqual(
      said(
        'Added journal stop "Belem Tower" (2026-05-03) at Belem Tower in "Lisbon Getaway" (reused a place already in your trip).',
      ),
    );
    expect(requests).toEqual([]);
    expect(sent).toStrictEqual([
      [
        {
          p: at(1),
          li: stop({
            title: "Belem Tower",
            place: place("Belem Tower"),
            dateTime: "2026-05-03T09:00+01:00",
          }),
        },
      ],
    ]);
  });

  it("does not search unless a new place is allowed", async () => {
    const { result, sent, requests } = await add({});

    expect(result).toEqual(
      failed(
        '"market" isn\'t a place in "Lisbon Getaway" yet. Add it to the trip first with wanderlog_add_place and then journal it, or re-call wanderlog_add_journal with allow_new_place: true to add it as a new (unplanned) journal place.',
      ),
    );
    expect(requests).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([3, 12])("numbers up to ten of %i matching places", async (count) => {
    const trip = lisbonTrip();
    const names = Array.from({ length: count }, (_, i) => `Market ${String(i + 1)}`);
    blocksOf(trip, S.food).push(...names.map((name, i) => placeBlock(900 + i, name)));

    const { result, sent } = await add({}, trip);

    const lines = names.slice(0, 10).map((name, i) => `  ${String(i + 1)}. ${name}`);
    expect(result).toEqual(
      failed(
        `"market" matches ${String(count)} places already in "Lisbon Getaway":\n${lines.join("\n")}\n\nRe-call with a more specific name.`,
      ),
    );
    expect(sent).toEqual([]);
  });

  // BUG: trip places are matched by substring only, so a name that is part of another can never be
  // picked, and add_journal has no filter to narrow by.
  it.fails("takes the place whose whole name was given", async () => {
    const trip = lisbonTrip();
    blocksOf(trip, S.food).push(placeBlock(900, "Castle Cafe"));

    const { result } = await add({ place: "Castle" }, trip);

    expect(result.isError).toBeUndefined();
  });

  it("cannot search for a trip that is nowhere", async () => {
    const trip = lisbonTrip();
    for (let i = 0; i < trip.itinerary.sections.length; i++) blocksOf(trip, i).splice(0);

    const { result, requests } = await add({ allow_new_place: true }, trip, { geos: [] });

    expect(result).toEqual(
      failed(
        'Cannot resolve a new place for the journal stop in "Lisbon Getaway"\n\nThis trip has no associated geo and no existing places to anchor the search. Add a place to the trip first.',
      ),
    );
    expect(requests).toEqual([]);
  });

  it("says how to widen a search that finds nothing", async () => {
    const { result, sent } = await add({ allow_new_place: true }, lisbonTrip(), { found: [] });

    expect(result).toEqual(
      failed(
        `No place found matching "market" near Lisbon Getaway\n\nTry a more specific name, or widen the search with wanderlog_search_places first.\n\nNext steps:\n• Call wanderlog_search_places with trip_key "${KEY}" and a broader query to see candidates.`,
      ),
    );
    expect(sent).toEqual([]);
  });

  it("writes nothing when the place it would reuse is removed meanwhile", async () => {
    const without = lisbonTrip();
    blocksOf(without, S.day1).splice(0);

    const { result, sent } = await add({ place: "belem", allow_new_place: true }, lisbonTrip(), {
      later: without,
    });

    expect(result).toEqual(failed('No place found matching "belem" near Lisbon Getaway'));
    expect(sent).toEqual([]);
  });

  // The write cannot apply to such a trip (a listed bug), so the cache is left alone here
  it.each<[string, (trip: TripPlan) => void]>([
    ["no journal", (trip) => delete trip.itinerary.journal],
    ["a journal without stops", (trip) => delete must(trip.itinerary.journal).stops],
  ])("starts at the top of %s", async (_name, change) => {
    const trip = lisbonTrip();
    change(trip);

    const { result, sent } = await add({ place: "belem" }, trip, { afterSubmit: (t) => t });

    expect(result.isError).toBeUndefined();
    expect(must(sent[0]?.[0]).p).toEqual(at(0));
  });
});
