import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import {
  assertBlockAtPath,
  buildChecklistBlock,
  buildFlightBlock,
  buildNoteBlock,
  buildNoteDelta,
  buildNoteReplaceDelta,
  buildPlaceBlock,
  buildRentalCarBlock,
  buildSectionObject,
  buildTransitBlock,
  describeSection,
  findBlockById,
  findBlockTargetSection,
  findDaySectionByDate,
  findHotelsSection,
  findPlacesToVisitSection,
  findSectionByRef,
  findTargetSection,
  findTripCenter,
  generateBlockId,
  isCustomSection,
  isSystemSection,
  isValidDate,
  normalizeNote,
  quillLength,
  requireUserId,
  resolveEndpointPlace,
  resolveSectionRef,
  sectionInsertOp,
  validateChronology,
  validateDateRange,
  validateTimeInputs,
} from "../../src/tools/shared.ts";
import { WanderlogError } from "../../src/errors.ts";
import type { Section, TripPlan } from "../../src/types.ts";
import { startWorld } from "../support/harness.ts";
import { must } from "../support/must.ts";
import { CATALOG, LISBON, lisbonTrip, place, placeBlock, S } from "../support/trips.ts";

/** The WanderlogError `run` throws, as the fields an agent is shown. */
function thrown(run: () => unknown): { code: string; message: string } {
  try {
    run();
  } catch (err) {
    if (!(err instanceof WanderlogError)) throw err;
    return { code: err.code, message: err.toUserMessage() };
  }
  throw new Error("nothing was thrown");
}

const invalid = (message: string) => ({ code: "validation", message });

const bare = (extra: Partial<Section>): Section => ({
  id: 1,
  type: "normal",
  mode: "placeList",
  heading: "",
  date: null,
  blocks: [],
  ...extra,
});

const tripOf = (...sections: Section[]): TripPlan => ({
  ...lisbonTrip(),
  itinerary: { sections },
});

const section = (trip: TripPlan, index: number) => must(trip.itinerary.sections[index]);

/** Math.random pinned so block ids are exact. */
const pinIds = () => vi.spyOn(Math, "random").mockReturnValue(0.123456789);
const ID = 123_456_789;

describe("ids and new sections", () => {
  it("makes a nine-digit id", () => {
    pinIds();
    expect(generateBlockId()).toBe(ID);
  });

  it("builds a custom list the way the website inserts one", () => {
    pinIds();
    expect(buildSectionObject("Food")).toStrictEqual({
      id: ID,
      type: "normal",
      mode: "placeList",
      heading: "Food",
      date: null,
      blocks: [],
      text: { ops: [{ insert: "\n" }] },
      placeMarkerColor: "#3498db",
      placeMarkerIcon: "map-marker",
    });
  });
});

describe("section lookup", () => {
  it.each(["places to visit", "places", "  Places To Visit "])(
    "reads %j as the default list, even when it is untitled",
    (ref) => {
      const untitled = bare({ id: 2 });
      const trip = tripOf(bare({ type: "textOnly", heading: "Notes" }), untitled);
      expect(resolveSectionRef(trip, ref)).toStrictEqual({
        kind: "unique",
        match: { index: 1, section: untitled },
      });
    },
  );

  it("finds nothing for the alias when there is no default list", () => {
    const trip = tripOf(bare({ type: "textOnly", heading: "places" }));
    expect(resolveSectionRef(trip, "places")).toStrictEqual({ kind: "none" });
  });

  it("matches a heading ignoring case and surrounding space on both sides", () => {
    const food = bare({ heading: " Food " });
    const trip = tripOf(bare({ heading: "Sights" }), food);
    expect(resolveSectionRef(trip, "FOOD  ")).toStrictEqual({
      kind: "unique",
      match: { index: 1, section: food },
    });
    expect(findSectionByRef(trip, "food")).toStrictEqual({ index: 1, section: food });
  });

  it("reports every duplicate and picks none", () => {
    const [a, b] = [bare({ id: 1, heading: "Food" }), bare({ id: 2, heading: "food" })];
    const trip = tripOf(a, b);
    expect(resolveSectionRef(trip, "Food")).toStrictEqual({
      kind: "ambiguous",
      candidates: [
        { index: 0, section: a },
        { index: 1, section: b },
      ],
    });
    expect(findSectionByRef(trip, "Food")).toBeNull();
  });

  it("returns none for an unknown heading", () => {
    expect(resolveSectionRef(lisbonTrip(), "Nightlife")).toStrictEqual({ kind: "none" });
    expect(findSectionByRef(lisbonTrip(), "Nightlife")).toBeNull();
  });

  it.each([
    ["hotels", true],
    ["flights", true],
    ["transit", true],
    ["rentalCars", true],
    ["normal", false],
    ["textOnly", false],
  ])("counts a %s section as a system one: %s", (type, expected) => {
    expect(isSystemSection(bare({ type }))).toBe(expected);
  });

  it.each([
    ["a custom list", S.food, true],
    ["the default list", S.places, false],
    ["a system section", S.hotels, false],
    ["a day", S.day1, false],
    ["an index past the end", 99, false],
  ])("says whether %s is the user's to edit", (_what, index, expected) => {
    expect(isCustomSection(lisbonTrip(), index)).toBe(expected);
  });

  it("treats every list as custom when there is no default one", () => {
    expect(isCustomSection(tripOf(bare({ heading: "Food" })), 0)).toBe(true);
  });

  it.each<[Partial<Section>, string]>([
    [{ mode: "dayPlan", date: "2026-05-03" }, "day 2026-05-03"],
    [{ mode: "dayPlan", heading: "Loose" }, 'section "Loose"'],
    [{ date: "2026-05-03", heading: "Dated list" }, 'section "Dated list"'],
    [{}, 'section "(untitled)"'],
  ])("describes %j as %s", (fields, expected) => {
    expect(describeSection(bare(fields))).toBe(expected);
  });

  it.each<[string, Partial<Section>, boolean]>([
    ["headed", { heading: "Places to visit" }, true],
    ["untitled", { heading: "" }, true],
    ["otherwise headed", { heading: "Food" }, false],
    ["not a normal section", { type: "textOnly" }, false],
    ["not a list", { mode: "dayPlan" }, false],
  ])("takes a %s section as the default list: %#", (_what, fields, expected) => {
    const only = bare(fields);
    expect(findPlacesToVisitSection(tripOf(only))).toStrictEqual(
      expected ? { index: 0, section: only } : null,
    );
  });

  it("finds the hotels section by type", () => {
    const trip = lisbonTrip();
    expect(findHotelsSection(trip)).toStrictEqual({
      index: S.hotels,
      section: section(trip, S.hotels),
    });
    expect(findHotelsSection(tripOf(bare({})))).toBeNull();
  });

  it("finds a day by date among day plans only", () => {
    const listWithDate = bare({ date: "2026-05-04" });
    const day = bare({ mode: "dayPlan", date: "2026-05-04" });
    const trip = tripOf(listWithDate, bare({ mode: "dayPlan", date: "2026-05-03" }), day);
    expect(findDaySectionByDate(trip, "2026-05-04")).toStrictEqual({ index: 2, section: day });
    expect(findDaySectionByDate(trip, "2026-05-09")).toBeNull();
  });
});

describe("block lookup", () => {
  it("locates a block by id", () => {
    const trip = lisbonTrip();
    expect(findBlockById(trip, 132)).toStrictEqual({
      sectionIndex: S.places,
      blockIndex: 1,
      section: section(trip, S.places),
      block: section(trip, S.places).blocks[1],
    });
    expect(findBlockById(trip, 999)).toBeNull();
  });

  it("returns the block still at the path", () => {
    const trip = lisbonTrip();
    expect(assertBlockAtPath(trip, S.places, 1, 132)).toBe(section(trip, S.places).blocks[1]);
  });

  it.each([
    ["another block is there", S.places, 0],
    ["the block index is past the end", S.places, 9],
    ["the section is gone", 99, 0],
  ])("refuses a stale path when %s", (_what, sectionIndex, blockIndex) => {
    expect(thrown(() => assertBlockAtPath(lisbonTrip(), sectionIndex, blockIndex, 132))).toEqual({
      code: "stale_target",
      message: "Block 132 moved while preparing the mutation",
    });
  });
});

describe("requireUserId", () => {
  it("returns the id, zero included", async () => {
    const { ctx } = await startWorld();
    ctx.userId = 0;
    expect(requireUserId(ctx)).toBe(0);
  });

  it("fails before the auth probe has run", async () => {
    const { ctx }: { ctx: AppContext } = await startWorld();
    expect(thrown(() => requireUserId(ctx))).toEqual({
      code: "no_user_id",
      message: "User ID not available — auth probe has not completed",
    });
  });
});

describe("block builders", () => {
  const addedBy = { type: "user", userId: 7 };
  const empty = { ops: [{ insert: "\n" }] };
  const castle = place("Castle");
  const placeFields = {
    id: ID,
    type: "place",
    place: castle,
    text: empty,
    addedBy,
    imageSize: "small",
    upvotedBy: [],
    travelMode: null,
    attachments: [],
  };

  it("builds a bare place", () => {
    pinIds();
    expect(buildPlaceBlock(castle, 7)).toStrictEqual(placeFields);
  });

  it("adds times to a place", () => {
    pinIds();
    expect(buildPlaceBlock(castle, 7, { startTime: "09:00", endTime: "10:00" })).toStrictEqual({
      ...placeFields,
      startTime: "09:00",
      endTime: "10:00",
    });
  });

  it.each<[string, object, object]>([
    ["no travellers or number", {}, { travelerNames: [], confirmationNumber: null }],
    [
      "both",
      { travelerNames: ["Ana"], confirmationNumber: "X1" },
      { travelerNames: ["Ana"], confirmationNumber: "X1" },
    ],
  ])("adds a hotel stay with %s", (_what, given, stored) => {
    pinIds();
    const stay = { checkIn: "2026-05-03", checkOut: "2026-05-05" };
    expect(buildPlaceBlock(castle, 7, { hotel: { ...stay, ...given } })).toStrictEqual({
      ...placeFields,
      hotel: { ...stay, ...stored },
    });
  });

  it("builds a note, empty by default", () => {
    pinIds();
    const note = { id: ID, type: "note", addedBy, attachments: [] };
    expect(buildNoteBlock(7)).toStrictEqual({ ...note, text: empty });
    expect(buildNoteBlock(7, "Hi")).toStrictEqual({ ...note, text: { ops: [{ insert: "Hi\n" }] } });
  });

  it("builds a checklist of unticked items", () => {
    pinIds();
    expect(buildChecklistBlock(["One", "**Two**"], "Pack", 7)).toStrictEqual({
      id: ID,
      type: "checklist",
      title: "Pack",
      items: [
        { id: ID, checked: false, text: { ops: [{ insert: "One\n" }] } },
        {
          id: ID,
          checked: false,
          text: { ops: [{ insert: "Two", attributes: { bold: true } }, { insert: "\n" }] },
        },
      ],
      addedBy,
      attachments: [],
    });
  });

  const extras = {
    confirmationNumber: "ABC",
    travelerNames: ["Ana"],
    notes: "Window seat",
  };
  const stored = {
    confirmationNumber: "ABC",
    travelerNames: ["Ana"],
    text: { ops: [{ insert: "Window seat\n" }] },
  };
  const depart = { date: "2026-05-03", time: "08:00" };
  const arrive = { date: "2026-05-03", time: "10:00" };

  const builders: [string, (more: object) => unknown, object][] = [
    [
      "transit leg",
      (more) => buildTransitBlock("bus", 7, { carrier: "CP", depart, arrive, ...more }),
      { type: "bus", carrier: "CP", depart, arrive },
    ],
    [
      "rental car",
      (more) => buildRentalCarBlock(7, { pickUp: depart, dropOff: arrive, ...more }),
      { type: "rentalCar", pickUp: depart, dropOff: arrive },
    ],
    [
      "flight",
      (more) =>
        buildFlightBlock(7, { airline: { iata: "TP" }, number: 202, depart, arrive, ...more }),
      { type: "flight", flightInfo: { airline: { iata: "TP" }, number: 202 }, depart, arrive },
    ],
  ];

  it.each(builders)("stores every detail of a %s", (_what, build, fields) => {
    pinIds();
    expect(build(extras)).toStrictEqual({
      id: ID,
      addedBy,
      attachments: [],
      ...fields,
      ...stored,
    });
  });

  it.each(builders)("leaves absent details off a %s", (_what, build, fields) => {
    pinIds();
    const plain = { id: ID, addedBy, attachments: [], text: empty, ...fields };
    expect(build({})).toStrictEqual(plain);
    expect(build({ travelerNames: [], confirmationNumber: "" })).toStrictEqual(plain);
  });
});

describe("sectionInsertOp", () => {
  const block = placeBlock(5, "Station");

  it("appends to the section of that type", () => {
    expect(sectionInsertOp(lisbonTrip(), "flights", block)).toStrictEqual({
      p: ["itinerary", "sections", S.flights, "blocks", 1],
      li: block,
    });
  });

  it("appends to a matching section that comes first", () => {
    const trip = tripOf(bare({ type: "transit" }), bare({}));
    expect(sectionInsertOp(trip, "transit", block).p).toEqual([
      "itinerary",
      "sections",
      0,
      "blocks",
      0,
    ]);
  });

  const made = (type: string, heading: string, icon: string, color: string) => ({
    id: ID,
    type,
    mode: "placeList",
    heading,
    date: null,
    blocks: [block],
    placeMarkerColor: color,
    placeMarkerIcon: icon,
    text: { ops: [{ insert: "\n" }] },
  });
  const two = () => tripOf(bare({}), bare({}));

  it.each([
    ["flights", 1, made("flights", "Flights", "plane", "#3498db")],
    ["transit", 2, made("transit", "Transit", "subway", "#17b978")],
    ["rentalCars", 2, made("rentalCars", "Rental cars", "car", "#38a4a6")],
  ] as const)("creates a missing %s section at %i", (type, at, expected) => {
    pinIds();
    expect(sectionInsertOp(two(), type, block)).toStrictEqual({
      p: ["itinerary", "sections", at],
      li: expected,
    });
  });

  it("creates the flights section first in a trip with no sections", () => {
    expect(sectionInsertOp(tripOf(), "flights", block).p).toEqual(["itinerary", "sections", 0]);
  });
});

describe("findTripCenter", () => {
  it("uses the first place that has a location, before the destination", () => {
    const trip = tripOf(
      bare({
        blocks: [
          { id: 1, type: "note" },
          { id: 2, type: "place", place: { name: "Nowhere", place_id: "n" } },
          placeBlock(3, "Castle"),
        ],
      }),
    );
    expect(findTripCenter(trip, [LISBON])).toStrictEqual({ lat: 38.7, lng: -9.1 });
  });

  it("falls back to the first destination, then to nothing", () => {
    const trip = tripOf(bare({}));
    expect(findTripCenter(trip, [LISBON, { ...LISBON, latitude: 1 }])).toStrictEqual({
      lat: 38.72,
      lng: -9.14,
    });
    expect(findTripCenter(trip, [])).toBeNull();
    expect(findTripCenter(trip)).toBeNull();
  });
});

describe("resolveEndpointPlace", () => {
  async function setup() {
    const w = await startWorld();
    w.fake.places = CATALOG;
    return w;
  }

  it("searches around the trip and fetches the top match", async () => {
    const w = await setup();
    const found = await resolveEndpointPlace(w.ctx, tripOf(bare({})), [LISBON], "market");

    expect(found).toStrictEqual(CATALOG[0]);
    const [search] = w.fake.requestsTo("/api/placesAPI/autocomplete");
    const sent = JSON.parse(must(must(search).query.get("request"))) as Record<string, unknown>;
    expect(sent).toStrictEqual({
      input: "market",
      sessiontoken: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      location: { latitude: 38.72, longitude: -9.14 },
      radius: 15000,
      language: "en",
    });
  });

  it("says when the trip gives nowhere to search around", async () => {
    const w = await setup();
    await expect(
      resolveEndpointPlace(w.ctx, tripOf(bare({})), undefined, "market"),
    ).rejects.toMatchObject({
      code: "validation",
      message:
        'Cannot resolve "market" in "Lisbon Getaway" because no location anchor is available',
      hint: "This trip has no associated geo and no existing places.",
    });
    expect(w.fake.requests).toEqual([]);
  });

  it("says when nothing matches", async () => {
    const w = await setup();
    await expect(resolveEndpointPlace(w.ctx, lisbonTrip(), [], "xyzzy")).rejects.toMatchObject({
      code: "place_not_found",
      message: 'No place found matching "xyzzy" near Lisbon Getaway',
      hint: "Try a more specific name or check the spelling.",
    });
  });
});

describe("target sections", () => {
  it("defaults to Places to visit", () => {
    const trip = lisbonTrip();
    const expected = {
      index: S.places,
      section: section(trip, S.places),
      label: "places to visit",
    };
    expect(findTargetSection(trip)).toStrictEqual(expected);
    expect(findBlockTargetSection(trip, {}, "note")).toStrictEqual(expected);
  });

  it("targets a day", () => {
    const trip = lisbonTrip();
    const expected = { index: S.day2, section: section(trip, S.day2), label: "day 2026-05-04" };
    expect(findTargetSection(trip, "day 2")).toStrictEqual(expected);
    expect(findBlockTargetSection(trip, { day: "May 4" }, "note")).toStrictEqual(expected);
  });

  it("says when there is no default list", () => {
    expect(thrown(() => findTargetSection(tripOf()))).toEqual({
      code: "no_places_section",
      message:
        "Trip has no 'Places to visit' list\n\nThis is unexpected — Wanderlog usually creates one automatically. Try adding to a specific day instead.",
    });
  });

  it("lets a named section win over a day", () => {
    const trip = lisbonTrip();
    expect(findBlockTargetSection(trip, { section: "food", day: "day 1" }, "note")).toStrictEqual({
      index: S.food,
      section: section(trip, S.food),
      label: 'section "Food"',
    });
  });

  it("does not pass an untitled list off as the one asked for", () => {
    const untitled = bare({});
    expect(findBlockTargetSection(tripOf(untitled), { section: "Places" }, "note")).toStrictEqual({
      index: 0,
      section: untitled,
      label: "the (untitled) list",
    });
  });

  it.each(["Nightlife", ""])("says when section %j does not exist", (name) => {
    const trip = tripOf(bare({ heading: "Food" }));
    expect(thrown(() => findBlockTargetSection(trip, { section: name }, "note"))).toEqual(
      invalid(
        `Section "${name}" not found in trip "Lisbon Getaway". Use wanderlog_get_trip to see available sections.`,
      ),
    );
  });

  it("refuses a dated section, naming it as the trip spells it", () => {
    const trip = tripOf(bare({ mode: "dayPlan", date: "2026-05-03", heading: "Sintra" }));
    expect(thrown(() => findBlockTargetSection(trip, { section: "sintra" }, "checklist"))).toEqual(
      invalid(
        'Section "Sintra" is a dated section. Use the "day" parameter to add a checklist to an itinerary day.',
      ),
    );
  });

  it("refuses an unheaded dated section asked for by its empty heading", () => {
    const trip = tripOf(bare({ mode: "dayPlan", date: "2026-05-03" }));
    expect(thrown(() => findBlockTargetSection(trip, { section: "" }, "note"))).toEqual(
      invalid(
        'Section "" is a dated section. Use the "day" parameter to add a note to an itinerary day.',
      ),
    );
  });
});

describe("date and time validation", () => {
  const hours = "is not a time of day. Use HH:mm from 00:00 to 23:59.";

  it.each(["09:00", "19:59", "20:00", "23:59", "00:00"])("accepts %s", (time) => {
    expect(() => {
      validateTimeInputs(time, undefined);
      validateTimeInputs(undefined, time);
    }).not.toThrow();
  });

  it.each(["24:00", "9:00", "09:60", "109:00", "09:000", "x09:00"])("rejects %j", (time) => {
    expect(
      thrown(() => {
        validateTimeInputs(time);
      }),
    ).toEqual(invalid(`Invalid start_time: "${time}" ${hours}`));
    expect(
      thrown(() => {
        validateTimeInputs(undefined, time);
      }),
    ).toEqual(invalid(`Invalid end_time: "${time}" ${hours}`));
  });

  it("rejects a range with no length", () => {
    expect(
      thrown(() => {
        validateTimeInputs("10:00", "10:00");
      }),
    ).toEqual(invalid("start_time and end_time are both 10:00; they must differ."));
  });

  it("accepts a range that runs overnight", () => {
    expect(() => {
      validateTimeInputs("10:01", "10:00");
    }).not.toThrow();
  });

  it("accepts a one-minute range", () => {
    expect(() => {
      validateTimeInputs("10:00", "10:01");
    }).not.toThrow();
  });

  const chronology = (startDate: string, startTime: string, endDate: string, endTime: string) => {
    validateChronology("depart", startDate, startTime, "arrive", endDate, endTime);
  };

  it.each<[string, [string, string, string, string], string]>([
    [
      "start date",
      ["2026-02-30", "10:00", "2026-05-03", "11:00"],
      'Invalid depart_date: "2026-02-30" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      "end date",
      ["2026-05-03", "10:00", "May 3", "11:00"],
      'Invalid arrive_date: "May 3" is not a date on the calendar. Use a real date as YYYY-MM-DD.',
    ],
    [
      "start time",
      ["2026-05-03", "25:00", "2026-05-03", "11:00"],
      'Invalid depart_time: "25:00" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
    [
      "end time",
      ["2026-05-03", "10:00", "2026-05-03", "1100"],
      'Invalid arrive_time: "1100" is not a time of day. Use HH:mm from 00:00 to 23:59.',
    ],
    [
      "order",
      ["2026-05-03", "10:00", "2026-05-03", "09:59"],
      "arrive (2026-05-03 09:59) must be on or after depart (2026-05-03 10:00).",
    ],
  ])("rejects a bad %s in a journey", (_what, args, message) => {
    expect(
      thrown(() => {
        chronology(...args);
      }),
    ).toEqual(invalid(message));
  });

  it.each<[string, string, string, string]>([
    ["2026-05-03", "10:00", "2026-05-03", "10:00"],
    ["2026-05-03", "23:00", "2026-05-04", "01:00"],
  ])("accepts a journey from %s %s to %s %s", (...args) => {
    expect(() => {
      chronology(...args);
    }).not.toThrow();
  });

  it.each([
    ["2024-02-29", true],
    ["2026-12-31", true],
    ["2026-01-01", true],
    ["2026-02-29", false],
    ["2026-13-01", false],
    ["2026-00-10", false],
    ["2026-05-00", false],
    ["2026-5-03", false],
    ["x2026-05-03", false],
    ["2026-05-031", false],
    ["2026/05/03", false],
    ["2026-05-03/2026-05-04", false],
  ])("isValidDate(%j) is %s", (date, expected) => {
    expect(isValidDate(date)).toBe(expected);
  });

  it("allows a one-day range and refuses a backwards one", () => {
    expect(() => {
      validateDateRange("2026-05-03", "2026-05-03");
    }).not.toThrow();
    expect(
      thrown(() => {
        validateDateRange("2026-05-04", "2026-05-03");
      }),
    ).toEqual(invalid("end_date (2026-05-03) must be on or after start_date (2026-05-04)."));
  });
});

describe("rich text helpers", () => {
  it.each([
    ["a\n\n\n", "a"],
    ["a\nb", "a\nb"],
    ["\na", "\na"],
  ])("strips only trailing newlines from %j", (note, expected) => {
    expect(normalizeNote(note)).toBe(expected);
  });

  it("measures an embed as one and ignores ops without an insert", () => {
    expect(quillLength({ ops: [{ insert: "ab" }, { insert: { image: "k" } }, {}] })).toBe(3);
    expect(quillLength({})).toBe(0);
    expect(quillLength(undefined)).toBe(0);
  });

  it.each([undefined, ""])("writes a blank delta for %j", (value) => {
    expect(buildNoteDelta(value)).toStrictEqual({ ops: [{ insert: "\n" }] });
  });

  it("treats a delta with no ops as empty", () => {
    expect(buildNoteReplaceDelta({}, "new")).toStrictEqual([{ insert: "new\n" }]);
  });

  it("replaces a note ending in an embed, keeping nothing", () => {
    expect(buildNoteReplaceDelta({ ops: [{ insert: { image: "k" } }] }, "new")).toEqual([
      { delete: 1 },
      { insert: "new\n" },
    ]);
  });

  it("keeps a matching list format without reformatting the newline", () => {
    const existing = { ops: [{ insert: "a" }, { insert: "\n", attributes: { list: "bullet" } }] };
    expect(buildNoteReplaceDelta(existing, "- b")).toStrictEqual([{ delete: 1 }, { insert: "b" }]);
  });

  it("keeps blank lines ahead of the kept newline", () => {
    expect(buildNoteReplaceDelta({ ops: [{ insert: "\n" }] }, "a\n\nb")).toStrictEqual([
      { insert: "a\n\nb" },
    ]);
  });
});
