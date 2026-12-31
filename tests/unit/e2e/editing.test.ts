import { describe, expect, it, vi } from "vitest";
import { startWorld, type World } from "../../support/harness.ts";
import {
  addedBy,
  anyId,
  blockAt,
  blocksOf,
  hasText,
  CATALOG,
  KEY,
  LISBON,
  lisbonTrip,
  noteBlock,
  newPlaceBlock,
  newSection,
  noteOps,
  placeBlock,
  place,
  S,
  text,
} from "../../support/trips.ts";
import { isChecklistBlock, isPlaceBlock, type TripPlan } from "../../../src/types.ts";
import { must } from "../../support/must.ts";

// Behaviour beyond the one success and one failure per tool in tools.test.ts.
const trip_key = KEY;
type Change = (trip: TripPlan) => void;

async function world(trip: TripPlan = lisbonTrip()) {
  const w = await startWorld({ trip, geos: [LISBON] });
  w.fake.places = CATALOG;
  w.fake.geos = [LISBON];
  return Object.assign(w, { before: trip });
}

/** A successful write whose cached snapshot still matches the server. */
async function ok(w: World, tool: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await w.call(tool, { trip_key, ...args });
  expect(result.isError, result.text).toBe(false);
  await w.expectInSync(KEY);
  return result.text;
}

const annotate = (note: string) => ({ tool: "wanderlog_annotate_place", place: "Belem", note });
const editNote = (old_text: string, new_text: string) => ({
  tool: "wanderlog_edit_note",
  old_text,
  new_text,
});

describe("repeated edits never duplicate text", () => {
  it.each<[string, Record<string, unknown>[], Change]>([
    [
      "annotate_place replaces a place note",
      [annotate("Bring water"), annotate("Water\nand hat"), annotate("Only **this**")],
      (t) =>
        (blockAt(t, S.day1, 0, hasText).text.ops = [
          { insert: "Only " },
          { insert: "this", attributes: { bold: true } },
          { insert: "\n" },
        ]),
    ],
    [
      "edit_note replaces a substring twice",
      [editNote("tram 15", "bus 15"), editNote("bus 15", "metro")],
      (t) => (blockAt(t, S.day1, 1, hasText).text.ops = noteOps("Take metro")),
    ],
    [
      "edit_note deletes a substring",
      [editNote(" for trams", "")],
      (t) => (blockAt(t, S.notes, 0, hasText).text.ops = noteOps("Carry cash")),
    ],
    [
      "edit_note changes a checklist item",
      [editNote("transit", "metro")],
      (t) =>
        (must(must(blockAt(t, S.day1, 3, isChecklistBlock).items[0]).text).ops =
          noteOps("Buy metro card")),
    ],
    [
      "edit_note changes a checklist title",
      [editNote("day one", "Arrival")],
      (t) => (blockAt(t, S.day1, 3, isChecklistBlock).title = "Arrival"),
    ],
    [
      "edit_flight replaces its notes",
      ["Seat 1A", "Seat 2B"].map((notes) => ({
        tool: "wanderlog_edit_flight",
        flight: "TP202",
        notes,
      })),
      (t) => (blockAt(t, S.flights, 0, hasText).text.ops = noteOps("Seat 2B")),
    ],
    [
      "edit_journal replaces entry text",
      ["First", "Second"].map((new_text) => ({
        tool: "wanderlog_edit_journal",
        title: "Castle",
        new_text,
      })),
      (t) => (must(must(t.itinerary.journal).stops?.[0]).text = text("Second")),
    ],
  ])("%s", async (_name, calls, change) => {
    const w = await world();

    for (const { tool, ...args } of calls) await ok(w, tool as string, args);

    w.expectTrip(w.before, change);
  });

  it("annotate_place accepts a note that ends in a list", async () => {
    const w = await world();

    await ok(w, "wanderlog_annotate_place", { place: "Belem", note: "- water\n- hat" });

    const item = [{ insert: "\n", attributes: { list: "bullet" } }];
    w.expectTrip(w.before, (t) => {
      blockAt(t, S.day1, 0, hasText).text.ops = [
        { insert: "water" },
        ...item,
        { insert: "hat" },
        ...item,
      ];
    });
  });

  it("edit_note refuses an ambiguous match, and edits across formatting", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks = [
      noteBlock(900, "Lunch early\n"),
      noteBlock(901, "Lunch late\n"),
      {
        id: 902,
        type: "note",
        text: { ops: [{ insert: "see " }, { insert: "map", attributes: { bold: true } }] },
      },
    ];
    const w = await world(trip);
    const edit = (old_text: string) =>
      w.call("wanderlog_edit_note", { trip_key, old_text, new_text: "x" });

    expect(await edit("Lunch")).toEqual({
      isError: true,
      text: '"Lunch" matches 2 notes:\n  1. Note: "Lunch early"\n  2. Note: "Lunch late"\n\nCall again with a more specific substring to identify the one you want.',
    });
    w.expectTrip(w.before);
    expect(w.fake.ops).toEqual([]);

    expect(await edit("see map")).toMatchObject({ isError: false });
    w.expectTrip(w.before, (t) => {
      blockAt(t, S.day2, 2, hasText).text.ops = [{ insert: "x" }];
    });
  });

  it("edit_note replaces the right characters after an embedded image", async () => {
    const image = { insert: { image: "k" } };
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).blocks = [
      { id: 900, type: "note", text: { ops: [image, { insert: "Meet at noon\n" }] } },
    ];
    const w = await world(trip);

    await ok(w, "wanderlog_edit_note", { old_text: "noon", new_text: "one" });

    w.expectTrip(
      w.before,
      (t) => (blockAt(t, S.day2, 0, hasText).text.ops = [image, ...noteOps("Meet at one")]),
    );
  });
});

describe("add_place", () => {
  it("adds the place_id it was given, to Places to visit, with a note on it", async () => {
    const w = await world();

    const reply = await ok(w, "wanderlog_add_place", {
      place_id: "pid-time-out-market",
      note: "Try the _pastel_",
    });

    expect(reply).toBe(
      'Added Time Out Market to places to visit in "Lisbon Getaway". Note: "Try the _pastel_"',
    );
    expect(w.fake.requestsTo("/api/placesAPI/autocomplete")).toEqual([]);
    w.expectTrip(w.before, (t) =>
      blocksOf(t, S.places).push(
        newPlaceBlock("Time Out Market", {
          text: {
            ops: [
              { insert: "Try the " },
              { insert: "pastel", attributes: { italic: true } },
              // One newline too many today; pinned below, so either is accepted here.
              { insert: expect.stringMatching(/^\n+$/) as string },
            ],
          },
        }),
      ),
    );
  });

  it.each(["- one\n- two", "Go hungry\n\n", "\n"])(
    "stores the note %j as written",
    async (note) => {
      const w = await world();

      await ok(w, "wanderlog_add_place", { place: "market", note });

      const stored = (w.fake.trips.get(KEY)?.doc.itinerary.sections[S.places]?.blocks.at(-1) ??
        {}) as {
        text?: { ops: { insert: string }[] };
      };
      const written = stored.text?.ops.map((op) => op.insert).join("");
      expect(written).toBe(
        note === "- one\n- two" ? "one\ntwo\n" : note === "\n" ? "\n" : "Go hungry\n",
      );
    },
  );

  it("stores its note without a trailing blank line", async () => {
    const w = await world();

    await ok(w, "wanderlog_add_place", { place: "market", note: "Go hungry" });

    w.expectTrip(w.before, (t) =>
      blocksOf(t, S.places).push(
        newPlaceBlock("Time Out Market", { text: { ops: noteOps("Go hungry") } }),
      ),
    );
  });

  it.each([
    [{}, "At least one of place or place_id must be provided"],
    [{ place: "market", start_time: "25:00" }, /^Invalid start_time: "25:00"/],
    [{ place: "market", start_time: "10:00", end_time: "10:00" }, /they must differ/],
    [{ place: "market", day: "day 4" }, /^Day reference out of range/],
  ])("rejects %j without writing", async (args, message) => {
    const w = await world();

    const result = await w.call("wanderlog_add_place", { trip_key, ...args });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
    w.expectTrip(w.before);
    expect(w.fake.ops).toEqual([]);
  });
});

describe("sections that do not exist yet", () => {
  const bare = () => {
    const trip = lisbonTrip();
    trip.itinerary.sections = trip.itinerary.sections.filter(
      (s) => !["flights", "hotels"].includes(s.type),
    );
    return trip;
  };

  it("add_hotel creates the hotels section after Notes, with the photo on the block", async () => {
    const w = await world(bare());

    await ok(w, "wanderlog_add_hotel", {
      hotel: "Avenida",
      check_in: "2026-05-03",
      check_out: "2026-05-04",
    });

    const hotel = {
      checkIn: "2026-05-03",
      checkOut: "2026-05-04",
      travelerNames: [],
      confirmationNumber: null,
    };
    w.expectTrip(w.before, (t) =>
      t.itinerary.sections.splice(
        1,
        0,
        newSection("hotels", "Hotels and lodging", "bed", "#7045af", [
          newPlaceBlock("Hotel Avenida", { hotel }),
        ]) as never,
      ),
    );
  });

  it("add_flight creates the flights section after Notes", async () => {
    const w = await world(bare());

    await ok(w, "wanderlog_add_flight", {
      airline: "United",
      flight_number: "12",
      depart_airport: "LIS",
      depart_date: "2026-05-05",
      depart_time: "10:00",
      arrive_airport: "JFK",
      arrive_date: "2026-05-05",
      arrive_time: "13:00",
    });

    w.expectTrip(w.before, (t) =>
      t.itinerary.sections.splice(
        1,
        0,
        newSection("flights", "Flights", "plane", "#3498db", [
          {
            id: anyId,
            type: "flight",
            flightInfo: { airline: { name: "United" }, number: 12 },
            depart: { date: "2026-05-05", time: "10:00", airport: { iata: "LIS" } },
            arrive: { date: "2026-05-05", time: "13:00", airport: { iata: "JFK" } },
            addedBy,
            text: text("\n"),
            attachments: [],
          },
        ]) as never,
      ),
    );
  });

  it("appends a second transit leg and rental car to the existing sections", async () => {
    const w = await world();
    const leg = {
      carrier: "Flix",
      from: "Santa",
      to: "Campanha",
      depart_date: "2026-05-04",
      depart_time: "08:00",
      arrive_date: "2026-05-04",
      arrive_time: "09:00",
    };
    const car = {
      pickup_location: "Rentals",
      pickup_date: "2026-05-04",
      pickup_time: "08:00",
      dropoff_location: "Rentals",
      dropoff_date: "2026-05-04",
      dropoff_time: "09:00",
      confirmation_number: "R1",
      notes: "Full tank",
    };

    for (const type of ["bus", "ferry"]) await ok(w, "wanderlog_add_transit", { ...leg, type });
    await ok(w, "wanderlog_add_car_rental", car);
    await ok(w, "wanderlog_add_car_rental", car);

    const stop = (name: string, time: string) => ({
      place: CATALOG.find((p) => p.name === name),
      date: "2026-05-04",
      time,
    });
    const transit = (type: string) => ({
      id: anyId,
      type,
      carrier: "Flix",
      depart: stop("Santa Apolonia Station", "08:00"),
      arrive: stop("Porto Campanha", "09:00"),
      addedBy,
      text: text("\n"),
      attachments: [],
    });
    const rental = {
      id: anyId,
      type: "rentalCar",
      addedBy,
      pickUp: stop("Lisbon Airport Rentals", "08:00"),
      dropOff: stop("Lisbon Airport Rentals", "09:00"),
      text: text("Full tank\n"),
      attachments: [],
      confirmationNumber: "R1",
    };
    w.expectTrip(w.before, (t) =>
      t.itinerary.sections.push(
        newSection("transit", "Transit", "subway", "#17b978", [transit("bus"), transit("ferry")]),
        newSection("rentalCars", "Rental cars", "car", "#38a4a6", [rental, rental]),
      ),
    );
  });
});

describe("trips that have never had a budget or journal", () => {
  const without = () => {
    const trip = lisbonTrip();
    delete trip.itinerary.budget;
    delete trip.itinerary.journal;
    return trip;
  };

  it("list tools say so", async () => {
    const w = await world(without());

    expect(await ok(w, "wanderlog_list_expenses")).toBe(
      'No expenses logged in "Lisbon Getaway" yet. Add one with wanderlog_add_expense.',
    );
    expect(await ok(w, "wanderlog_list_journal")).toBe(
      '"Lisbon Getaway" has no journal stops yet. Add one with wanderlog_add_journal.',
    );
  });

  it.each([
    ["wanderlog_add_expense", { amount: 5, description: "Coffee" }],
    ["wanderlog_add_journal", { place: "Castle" }],
    ["wanderlog_edit_journal", { new_summary: "Good" }],
  ] as const)("%s refuses rather than guessing its shape", async (tool, args) => {
    const w = await world(without());

    const result = await w.call(tool, { trip_key: KEY, ...args });

    const holder = tool.includes("expense") ? "budget" : "journal";
    expect(result).toEqual({
      isError: true,
      text: `This trip has no ${holder} yet, and this server cannot safely create one. Nothing was changed.\n\nAsk the user to open the ${holder} once on wanderlog.com, or to add it there, then retry.`,
    });
    expect(w.fake.ops).toEqual([]);
  });

  // Until a live trip without them shows what Wanderlog creates; see docs/findings.md
  it.fails.each([
    ["wanderlog_add_expense", { amount: 5, description: "Coffee" }],
    ["wanderlog_add_journal", { place: "Castle" }],
    ["wanderlog_edit_journal", { new_summary: "Good" }],
  ])("%s works on a trip without one", async (tool, args) => {
    const w = await world(without());

    await ok(w, tool, args);
  });
});

describe("dates", () => {
  it("force-shortens a trip, dropping only the excluded days", async () => {
    const w = await world();

    await ok(w, "wanderlog_update_trip_dates", {
      start_date: "2026-05-04",
      end_date: "2026-05-07",
      force: true,
    });

    const day = (date: string) => ({
      ...newSection("normal", "", "map-marker", "#3498db", []),
      mode: "dayPlan",
      date,
    });
    w.expectTrip(w.before, (t) => {
      Object.assign(t, { startDate: "2026-05-04", endDate: "2026-05-07", days: 4 });
      t.itinerary.sections.splice(S.day1, 1);
      t.itinerary.sections.push(day("2026-05-06"), day("2026-05-07"));
    });
  });

  it("reports unchanged dates without writing", async () => {
    const w = await world();

    expect(
      await ok(w, "wanderlog_update_trip_dates", {
        start_date: "2026-05-03",
        end_date: "2026-05-05",
      }),
    ).toBe('"Lisbon Getaway" already has dates 2026-05-03 → 2026-05-05. No changes made.');
    w.expectTrip(w.before);
    expect(w.fake.ops).toEqual([]);
  });

  it.each([
    ["wanderlog_update_trip_dates", { start_date: "2026-02-30", end_date: "2026-03-01" }],
    [
      "wanderlog_add_flight",
      {
        airline: "TP",
        flight_number: "1",
        depart_airport: "LIS",
        depart_date: "2026-02-30",
        depart_time: "10:00",
        arrive_airport: "JFK",
        arrive_date: "2026-03-01",
        arrive_time: "13:00",
      },
    ],
  ])("%s rejects a date that does not exist", async (tool, args) => {
    const w = await world();

    const result = await w.call(tool, { trip_key, ...args });

    expect(result).toMatchObject({
      isError: true,
      text: expect.stringMatching(/^Invalid .*date/) as unknown,
    });
    w.expectTrip(w.before);
    expect(w.fake.ops).toEqual([]);
  });

  it("add_hotel rejects a date that does not exist", async () => {
    const w = await world();

    const result = await w.call("wanderlog_add_hotel", {
      trip_key,
      hotel: "Avenida",
      check_in: "2026-02-30",
      check_out: "2026-03-02",
    });

    expect(result.isError).toBe(true);
  });

  it("add_expense defaults to today, USD and 'other'", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-05-10T12:00:00Z") });
    const w = await world();

    await ok(w, "wanderlog_add_expense", { amount: 4, description: "Water" });
    vi.useRealTimers();

    w.expectTrip(w.before, (t) =>
      must(must(t.itinerary.budget).expenses).push({
        id: anyId,
        amount: { amount: 4, currencyCode: "USD" },
        category: "other",
        description: "Water",
        date: "2026-05-10",
        associatedDate: "2026-05-10",
        blockId: null,
        paidByUserId: 4242,
        paidByUser: { type: "registered", id: 4242 },
        splitWith: { type: "individuals", users: [] },
      }),
    );
  });
});

const twoCastles = () => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.day2]).blocks = [
    { id: 900, type: "place", place: place("Castle"), text: text("\n") },
  ];
  must(must(trip.itinerary.budget).expenses).push({
    ...must(must(must(trip.itinerary.budget).expenses)[0]),
    id: 302,
    description: "Seafood lunch",
  });
  must(must(trip.itinerary.journal).stops).push({
    ...must(must(must(trip.itinerary.journal).stops)[0]),
    id: 402,
  });
  return trip;
};

const expenseChoices =
  '"seafood" matches 2 expenses:\n  1. EUR 30 — Seafood dinner (food, 2026-05-03)\n  2. EUR 30 — Seafood lunch (food, 2026-05-03)\n\nRe-call with a more specific description, or add a date / amount / currency filter to pick one.';
const stopChoices =
  '"Castle" matches 2 journal stops:\n  1. Castle — 2026-05-03 10:00 — "Great views"\n  2. Castle — 2026-05-03 10:00 — "Great views"\n\nRe-call with a more specific title, or add a date filter to pick one. Some of these read too much alike to be picked here: change those on wanderlog.com.';
const castleChoices =
  'Multiple places match "Castle":\n  1. Castle (Places to visit)\n  2. Castle (day 2026-05-04)';

describe("ambiguous references", () => {
  it.each<[string, Record<string, unknown>, unknown, string]>([
    [
      "wanderlog_remove_place",
      { place_ref: "Castle" },
      true,
      '"Castle" matches 2 places:\n  1. Castle — "Places to visit" (1st)\n  2. Castle — day 2026-05-04 (2nd)\n\nCall this tool again with an ordinal to pick one, e.g. place_ref: "1st Castle" or "last Castle". You can also add a day filter, such as "... on day 2".',
    ],
    [
      "wanderlog_annotate_place",
      { place: "Castle", note: "x" },
      expect.any(Boolean),
      `${castleChoices}\n\nRetry with a more specific reference or an ordinal prefix (e.g. "1st Castle").`,
    ],
    [
      "wanderlog_add_expense",
      { amount: 1, description: "x", place: "Castle" },
      expect.any(Boolean),
      `${castleChoices}\n\nRetry with a more specific reference.`,
    ],
    [
      "wanderlog_move_block",
      { block: "Castle", position: 1 },
      true,
      'The block reference "Castle" is ambiguous:\n  1. Castle — "Places to visit"\n  2. Castle — day 2026-05-04\n\nRetry with an ordinal prefix such as "1st Castle" or add a day filter.',
    ],
    [
      "wanderlog_move_place",
      { place_ref: "Castle", target_section: "Food" },
      true,
      'Place reference "Castle" is ambiguous: 1. Castle in section "Places to visit"; 2. Castle in day 2026-05-04. Retry with an ordinal and/or day filter.',
    ],
    ["wanderlog_remove_expense", { description: "seafood" }, true, expenseChoices],
    ["wanderlog_edit_expense", { description: "seafood", new_amount: 1 }, true, expenseChoices],
    ["wanderlog_remove_journal", { title: "Castle" }, true, stopChoices],
    ["wanderlog_edit_journal", { title: "Castle", new_title: "x" }, true, stopChoices],
  ])("%s lists candidates and changes nothing", async (tool, args, isError, reply) => {
    const w = await world(twoCastles());

    expect(await w.call(tool, { trip_key, ...args })).toEqual({ isError, text: reply });
    w.expectTrip(w.before);
    expect(w.fake.ops).toEqual([]);
  });

  it.each([
    ["wanderlog_annotate_place", { place: "Castle", note: "x" }],
    ["wanderlog_add_expense", { amount: 1, description: "x", place: "Castle" }],
  ])("%s flags an ambiguous reference as an error", async (tool, args) => {
    const w = await world(twoCastles());

    expect((await w.call(tool, { trip_key, ...args })).isError).toBe(true);
  });

  it("an ordinal picks one of them", async () => {
    const w = await world(twoCastles());

    await ok(w, "wanderlog_remove_place", { place_ref: "2nd Castle" });

    w.expectTrip(w.before, (t) => blocksOf(t, S.day2).splice(0, 1));
  });
});

describe("reordering past other blocks", () => {
  const threePlaces = () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.places]).blocks.splice(1, 0, noteBlock(900, "Between\n"));
    must(trip.itinerary.sections[S.places]).blocks.push({
      id: 901,
      type: "place",
      place: place("Cathedral"),
      text: text("\n"),
    });
    return trip;
  };

  // Block order before: Castle, note, Aquarium, Cathedral.
  it.each<[string, number, number[]]>([
    ["Castle", 2, [1, 2, 0, 3]],
    ["Castle", 3, [1, 2, 3, 0]],
    ["Cathedral", 1, [3, 0, 1, 2]],
    ["Cathedral", 2, [0, 1, 3, 2]],
  ])("reorder_places moves %s to place position %i", async (place_ref, position, order) => {
    const w = await world(threePlaces());

    await ok(w, "wanderlog_reorder_places", { section: "Places to visit", place_ref, position });

    w.expectTrip(w.before, (t) => {
      const list = blocksOf(t, S.places);
      must(t.itinerary.sections[S.places]).blocks = order.map((i) => must(list[i]));
    });
  });
});

describe("requests for the state that already holds", () => {
  it.each<[string, Record<string, unknown>, string]>([
    [
      "wanderlog_rename_day",
      { day: "day 1", heading: "" },
      'Day 2026-05-03 heading is already "" — no change made.',
    ],
    [
      "wanderlog_update_section",
      { section: "Food", heading: "Food" },
      'Section heading is already "Food" — no change made.',
    ],
    [
      "wanderlog_set_checklist_item",
      { item: "camera" },
      '"Charge camera" is already ticked in day 2026-05-03 of "Lisbon Getaway". No change made.',
    ],
    [
      "wanderlog_move_block",
      { block: "Belem", position: 1 },
      'Belem Tower is already at position 1 in day 2026-05-03 of "Lisbon Getaway". No changes made.',
    ],
    [
      "wanderlog_move_place",
      { place_ref: "Castle", target_section: "Places to visit", position: 1 },
      'Already positioned Castle from section "Places to visit" to section "Places to visit" at place position 1 in "Lisbon Getaway".',
    ],
    [
      "wanderlog_reorder_places",
      { place_ref: "Castle", section: "Places to visit", position: 1 },
      'Placed Castle at position 1 in section "Places to visit" of "Lisbon Getaway".',
    ],
    [
      "wanderlog_reorder_sections",
      { section: "Food", position: 1 },
      'Placed custom section "Food" at position 1 in "Lisbon Getaway".',
    ],
    [
      "wanderlog_edit_expense",
      { description: "seafood", new_amount: 30 },
      "No changes — EUR 30 — Seafood dinner (food, 2026-05-03) already has those values.",
    ],
    [
      "wanderlog_edit_journal",
      { title: "Castle", new_text: "Great views" },
      'No changes — those values already match in "Lisbon Getaway".',
    ],
    [
      "wanderlog_edit_flight",
      { flight: "TP202", depart_time: "08:00" },
      'Flight TP 202 EWR → LIS 2026-05-03 08:00 in "Lisbon Getaway" already has those values; nothing changed.',
    ],
  ])("%s writes nothing", async (tool, args, reply) => {
    const w = await world();

    expect(await ok(w, tool, args)).toBe(reply);

    w.expectTrip(w.before);
    expect(w.fake.ops).toEqual([]);
  });

  it("set_checklist_item unticks", async () => {
    const w = await world();

    await ok(w, "wanderlog_set_checklist_item", { item: "camera", checked: false });

    w.expectTrip(
      w.before,
      (t) => (must(blockAt(t, S.day1, 3, isChecklistBlock).items[1]).checked = false),
    );
  });
});

describe("account-wide behaviour", () => {
  it("lists own and shared trips with the detail the model needs", async () => {
    const shared = { ...lisbonTrip(), key: "sharedkey", id: 5, title: "Shared trip" };
    const w = await startWorld(lisbonTrip(), { trip: shared, friend: true });
    const entry = (title: string, key: string, id: number, owner: string) =>
      `Title:    ${title}\nKey:      ${key}\nID:       ${String(id)}\nDates:    2026-05-03 → 2026-05-05\nPlaces:   5\nOwner:    ${owner}\nEdited:   2026-04-02T00:00:00Z`;

    expect(await w.call("wanderlog_list_trips", { response_format: "detailed" })).toEqual({
      isError: false,
      text: `${entry("Lisbon Getaway", KEY, 1234, "traveller")}\n\n${entry("Shared trip", "sharedkey", 5, "buddy")}`,
    });
  });

  it("tells the model how to recover from an unknown trip key", async () => {
    const w = await world();
    w.expectProblem(/^unknown trip GET \/api\/tripPlans\/nope$/);

    const result = await w.call("wanderlog_get_trip", { trip_key: "nope" });

    expect(result.text).toContain("wanderlog_list_trips");
  });

  it("search_places reports no results", async () => {
    const w = await world();

    expect(await ok(w, "wanderlog_search_places", { query: "zzz" })).toBe(
      'No results for "zzz" near Lisbon Getaway. Try broadening the query.',
    );
  });

  it("searches around the destination when a trip has no places", async () => {
    const trip = lisbonTrip();
    trip.itinerary.sections = trip.itinerary.sections.map((s) => ({ ...s, blocks: [] }));
    const w = await world(trip);

    await ok(w, "wanderlog_add_place", { place: "market" });

    const sent = JSON.parse(
      must(must(w.fake.requestsTo("/api/placesAPI/autocomplete")[0]).query.get("request")),
    ) as { location: unknown };
    expect(sent.location).toEqual({ latitude: LISBON.latitude, longitude: LISBON.longitude });
  });

  it("builds a new trip end to end", async () => {
    const w = await world();
    await w.call("wanderlog_create_trip", {
      destination: "Lisbon",
      start_date: "2026-07-01",
      end_date: "2026-07-02",
      title: "Summer",
    });
    const fresh = { trip_key: "newtripkey1" };

    for (const [tool, args] of [
      ["wanderlog_add_place", { place: "market", day: "day 2" }],
      [
        "wanderlog_add_hotel",
        { hotel: "Avenida", check_in: "2026-07-01", check_out: "2026-07-02" },
      ],
      ["wanderlog_add_expense", { amount: 9, description: "Tram" }],
    ] as const) {
      const result = await w.call(tool, { ...fresh, ...args });
      expect(result.isError, result.text).toBe(false);
    }

    // The server counts 2 places. The cache is stale if, as here, no change is pushed to it
    expect(await w.call("wanderlog_get_trip", fresh)).toEqual({
      isError: false,
      text: "Summer · 2026-07-01 → 2026-07-02 · 2 days · 0 places\n\n🏨 Hotels and lodging\n  • Hotel Avenida (check-in 2026-07-01, out 2026-07-02)\n\n📅 Wed Jul 1\n  (no plans)\n\n📅 Thu Jul 2\n  • Time Out Market ★4.5",
    });
    await w.expectInSync("newtripkey1");
  });

  it("search_hotels polls until the results are complete", async () => {
    const w = await world();
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) =>
      real(fn, ms === 800 ? 0 : ms),
    );
    w.fake.lodgingPages = [
      { isComplete: false, offers: [] },
      { isComplete: true, offers: [] },
    ];

    const { text: reply } = await w.call("wanderlog_search_hotels", {
      destination: "Lisbon",
      check_in: "2026-05-03",
      check_out: "2026-05-04",
    });

    expect(reply).toBe(
      "Lisbon, Portugal (geo_id 55) · 2026-05-03 → 2026-05-04\n0 of 0 offers Wanderlog sent",
    );
    expect(w.fake.requestsTo("/api/lodging/searchLodgings")).toHaveLength(2);
    expect(w.fake.requestsTo("/api/sessionStore")).toEqual([]);
  });
});

describe("what get_trip shows", () => {
  it("cuts long notes and checklists at the documented lengths in concise output", async () => {
    const trip = lisbonTrip();
    // Items carry no `checked`, which a variable may omit where a literal Block may not
    const bag = {
      id: 902,
      type: "checklist",
      title: "Bag",
      items: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
        id: 90 + n,
        text: text(`item ${String(n)}\n`),
      })),
    };
    must(trip.itinerary.sections[S.day2]).blocks = [
      noteBlock(900, `${"n".repeat(250)}\n`),
      placeBlock(901, "Cathedral", { text: text(`${"p".repeat(150)}\n`) }),
      bag,
    ];
    const w = await world(trip);

    expect(await ok(w, "wanderlog_get_trip", { day: "day 2" })).toBe(
      `Lisbon Getaway — Mon May 4\n• 📝 ${"n".repeat(197)}…\n• Cathedral\n    📝 ${"p".repeat(117)}…\n• ☑ Bag: [ ] item 1, [ ] item 2, [ ] item 3, [ ] item 4, [ ] item 5 (+2 more) [0/7]\n\n(This concise view left out the end of 2 notes (marked …) and 2 checklist items. Set response_format to "detailed" to see everything.)`,
    );
  });

  it("includes a section's own text and a hotel confirmation number", async () => {
    const trip = lisbonTrip();
    Object.assign(must(trip.itinerary.sections[S.food]), { text: text("Book ahead\n") });
    must(blockAt(trip, S.hotels, 0, isPlaceBlock).hotel).confirmationNumber = "HTL-9";
    const w = await world(trip);

    const read = await ok(w, "wanderlog_get_trip", { response_format: "detailed" });

    expect(read).toContain("\n\n📌 Food\nBook ahead\n\n");
    expect(read).toContain("check-in 2026-05-03 → check-out 2026-05-05 · conf. HTL-9\n");
  });
});

it("add_note stores strikethrough and links", async () => {
  const w = await world();

  await ok(w, "wanderlog_add_note", {
    text: "~~closed~~ see [menu](https://example.com/menu)",
    day: "day 2",
  });

  w.expectTrip(w.before, (t) =>
    blocksOf(t, S.day2).push({
      id: anyId,
      type: "note",
      text: {
        ops: [
          { insert: "closed", attributes: { strike: true } },
          { insert: " see " },
          { insert: "menu", attributes: { link: "https://example.com/menu" } },
          { insert: "\n" },
        ],
      },
      addedBy,
      attachments: [],
    }),
  );
});

describe("headings that cannot be targeted", () => {
  const confusing = () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day2]).heading = "Sintra";
    must(trip.itinerary.sections[S.sights]).heading = "Food";
    return trip;
  };
  const duplicated =
    'Section reference "Food" is ambiguous: 2 sections have that heading. Rename the duplicate lists before retrying.';

  it.each<[string, Record<string, unknown>, string | RegExp]>([
    ["wanderlog_move_place", { place_ref: "Castle", target_section: "Food" }, duplicated],
    [
      "wanderlog_move_place",
      { place_ref: "Castle", target_section: "Sintra" },
      'Section "Sintra" is a dated section. Use the day parameter instead.',
    ],
    ["wanderlog_delete_section", { section: "Food" }, /2 sections/],
    ["wanderlog_delete_section", { section: "Sintra" }, /^Day sections cannot be deleted here/],
    ["wanderlog_update_section", { section: "Food", heading: "Eat" }, /2 sections/],
    ["wanderlog_update_section", { section: "Sintra", heading: "Eat" }, /wanderlog_rename_day/],
  ])("%s %j is refused", async (tool, args, message) => {
    const w = await world(confusing());

    const result = await w.call(tool, { trip_key, ...args });

    expect(result.isError).toBe(true);
    if (typeof message === "string") expect(result.text).toBe(message);
    else expect(result.text).toMatch(message);
    w.expectTrip(w.before);
    expect(w.fake.ops).toEqual([]);
  });
});

it.each<[string, number, number]>([
  ["last Castle", S.day2, 0],
  ["Castle on day 2", S.day2, 0],
  ["1st Castle", S.places, 0],
])("remove_place %s removes that one", async (place_ref, section, index) => {
  const w = await world(twoCastles());

  await ok(w, "wanderlog_remove_place", { place_ref });

  w.expectTrip(w.before, (t) => blocksOf(t, section).splice(index, 1));
});
