import { describe, expect, it } from "vitest";
import { formatBlockLine, formatTrip, formatTripList } from "../../src/formatters/trip-summary.ts";
import type { Block, Section, TripPlan, TripPlanSummary } from "../../src/types.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { resolveDay } from "../../src/resolvers/day.ts";
import { must } from "../support/must.ts";

describe("formatTripList", () => {
  const trips: TripPlanSummary[] = [
    {
      id: 1,
      key: "abc",
      title: "Trip to Queenstown",
      startDate: "2026-05-03",
      endDate: "2026-05-08",
      placeCount: 2,
    },
  ];

  it("concise format includes title, dates, place count, and key", () => {
    const out = formatTripList(trips, "concise");
    expect(out).toContain("Trip to Queenstown");
    expect(out).toContain("2026-05-03");
    expect(out).toContain("2026-05-08");
    expect(out).toContain("2 places");
    expect(out).toContain("abc");
  });

  it("empty list is handled", () => {
    expect(formatTripList([], "concise")).toBe("No trips found in this account.");
  });

  it("detailed format includes key on its own line", () => {
    const out = formatTripList(trips, "detailed");
    expect(out).toContain("Key:      abc");
  });

  it("detailed format includes the numeric id but not the forwarding address", () => {
    const out = formatTripList(trips, "detailed");
    expect(out).toContain("ID:       1");
    expect(out).not.toContain("trip+");
  });
});

describe("formatTrip", () => {
  it("concise format mentions both places", () => {
    const out = formatTrip(queenstownTrip, "concise");
    expect(out).toContain("Queenstown Gardens");
    expect(out).toContain("Rendezvous Heritage Hotel Queenstown");
  });

  it("concise format shows all 6 days", () => {
    const out = formatTrip(queenstownTrip, "concise");
    expect(out).toContain("May 3");
    expect(out).toContain("May 4");
    expect(out).toContain("May 5");
    expect(out).toContain("May 6");
    expect(out).toContain("May 7");
    expect(out).toContain("May 8");
  });

  it("concise format includes hotel check-in window", () => {
    const out = formatTrip(queenstownTrip, "concise");
    expect(out).toContain("2026-05-03");
    expect(out).toContain("2026-05-06");
  });

  it("concise format stays under 1000 chars for this small trip", () => {
    const out = formatTrip(queenstownTrip, "concise");
    expect(out.length).toBeLessThan(1000);
  });

  it("detailed format includes phone, address, rating details", () => {
    const out = formatTrip(queenstownTrip, "detailed");
    expect(out).toContain("+64 3 450 1500");
    expect(out).toContain("Fernhill");
    expect(out).toContain("1566 reviews");
  });

  it("detailed format includes the numeric id but not the forwarding address", () => {
    const out = formatTrip(queenstownTrip, "detailed");
    expect(out).toContain("ID: 18313259");
    expect(out).not.toContain("trip+");
  });

  it("day filter returns only that day's content", () => {
    const day = resolveDay(queenstownTrip, "day 2");
    const out = formatTrip(queenstownTrip, "concise", day);
    expect(out).toContain("May 4");
    expect(out).not.toContain("May 5");
    expect(out).not.toContain("Queenstown Gardens");
  });

  it("day filter on empty day shows friendly placeholder", () => {
    const day = resolveDay(queenstownTrip, "day 3");
    const out = formatTrip(queenstownTrip, "concise", day);
    expect(out).toContain("no plans");
  });
});

const mkTransit = (type: string) =>
  ({
    id: 1,
    type,
    carrier: "Acme Line",
    depart: { place: { name: "Port A", place_id: "a" }, date: "2026-11-08", time: "09:00" },
    arrive: { place: { name: "Port B", place_id: "b" }, date: "2026-11-08", time: "10:00" },
    confirmationNumber: "CN1",
  }) as unknown as Block;

describe("transit block formatting", () => {
  it("renders ferry, bus, train with an icon and route", () => {
    for (const [type, icon] of [
      ["ferry", "⛴"],
      ["bus", "🚌"],
      ["train", "🚆"],
    ] as const) {
      const line = must(formatBlockLine(mkTransit(type), "concise"));
      expect(line).toContain(icon);
      expect(line).toContain("Acme Line");
      expect(line).toContain("Port A");
      expect(line).toContain("Port B");
    }
  });

  it("includes the transit block's note text", () => {
    const withNote = {
      ...(mkTransit("bus") as object),
      text: { ops: [{ insert: "Be at stop H2 by 9:20. E-ticket emailed.\n" }] },
    } as unknown as Block;
    expect(formatBlockLine(withNote, "concise")).toContain("📝 Be at stop H2 by 9:20.");
    expect(formatBlockLine(withNote, "detailed")).toContain(
      "📝 Be at stop H2 by 9:20. E-ticket emailed.",
    );
    expect(formatBlockLine(mkTransit("bus"), "detailed")).not.toContain("📝");
  });

  it("renders a rentalCar with pickup/dropoff", () => {
    const rental = {
      id: 2,
      type: "rentalCar",
      pickUp: { date: "2026-11-01", time: "10:00", place: { name: "Europcar CUN", place_id: "c" } },
      dropOff: {
        date: "2026-11-08",
        time: "13:00",
        place: { name: "Europcar PDC", place_id: "d" },
      },
      confirmationNumber: "R9",
    } as unknown as Block;
    const line = must(formatBlockLine(rental, "detailed"));
    expect(line).toContain("🚗");
    expect(line).toContain("Europcar CUN");
    expect(line).toContain("Europcar PDC");
    expect(line).toContain("R9");
  });
});

describe("note formatting", () => {
  const place = {
    id: 1,
    type: "place",
    place: { name: "Col des Posettes", place_id: "p" },
    text: {
      ops: [
        { insert: "Option A", attributes: { bold: true } },
        { insert: "\nGPX: " },
        { insert: "komoot.com", attributes: { link: "https://www.komoot.com/smarttour/1" } },
        { insert: "\n" },
      ],
    },
  } as unknown as Block;

  it("detailed format renders bold and links as Markdown and keeps line breaks", () => {
    const line = must(formatBlockLine(place, "detailed"));
    expect(line).toContain(
      "📝 **Option A**\n      GPX: [komoot.com](https://www.komoot.com/smarttour/1)",
    );
  });

  it("concise format keeps the Markdown on one line", () => {
    const line = must(formatBlockLine(place, "concise"));
    expect(line).toContain("📝 **Option A** GPX: [komoot.com](https://www.komoot.com/smarttour/1)");
  });
});

const asBlock = (value: object) => ({ id: 1, ...value }) as unknown as Block;
const rich = (text: string) => ({ ops: [{ insert: text }] });
const x = (n: number) => "x".repeat(n);

/** `[name, block, concise, detailed]`, each the whole rendered line. */
type Case = [string, object, string | null, string | null];

function renders(cases: Case[]) {
  it.each(cases)("%s", (_name, block, concise, detailed) => {
    expect(formatBlockLine(asBlock(block), "concise")).toBe(concise);
    expect(formatBlockLine(asBlock(block), "detailed")).toBe(detailed);
  });
}

describe("place lines", () => {
  const place = (details: object, block: object = {}) => ({
    type: "place",
    place: { name: "Pier", ...details },
    ...block,
  });

  renders([
    ["a bare place", place({}), "Pier", "Pier"],
    ["no place", { type: "place" }, null, null],
    ["a place without a name", { type: "place", place: {} }, null, null],
    [
      "every detail",
      place(
        {
          rating: 4.5,
          user_ratings_total: 12,
          types: ["park", "museum", "bar", "cafe"],
          formatted_address: "1 Quay St",
          international_phone_number: "+64 1",
        },
        {
          startTime: "09:00",
          endTime: "10:30",
          hotel: { checkIn: "2026-05-03", checkOut: "2026-05-06", confirmationNumber: "H1" },
          text: rich("Go early\n"),
        },
      ),
      "09:00–10:30 Pier ★4.5 (check-in 2026-05-03, out 2026-05-06)\n    📝 Go early",
      "09:00–10:30 Pier · ★4.5 (12 reviews) · [park, museum, bar] · 1 Quay St · +64 1 · check-in 2026-05-03 → check-out 2026-05-06 · conf. H1 · 📝 Go early",
    ],
    [
      "a rating without a review count, and empty types",
      place({ rating: 3, types: [] }),
      "Pier ★3",
      "Pier · ★3",
    ],
    [
      "a rating whose review count is null",
      place({ rating: 3, user_ratings_total: null as unknown as number }),
      "Pier ★3",
      "Pier · ★3",
    ],
    [
      "a rating that nobody gave",
      place({ rating: 3, user_ratings_total: 0 }),
      "Pier ★3",
      "Pier · ★3 (0 reviews)",
    ],
    [
      "ISO timestamps",
      place({}, { startTime: "2025-11-13T09:05:00Z", endTime: "2025-11-13T17:45:00Z" }),
      "09:05–17:45 Pier",
      "09:05–17:45 Pier",
    ],
    ["a start time only", place({}, { startTime: "noonish" }), "noonish Pier", "noonish Pier"],
    ["an end time only", place({}, { endTime: "10:00" }), "Pier", "Pier"],
    [
      "a time that only looks partly like a clock",
      place({}, { startTime: "9:05", endTime: "12:3" }),
      "9:05–12:3 Pier",
      "9:05–12:3 Pier",
    ],
    [
      "a hotel booking without dates",
      place({}, { hotel: { checkIn: null, checkOut: null, confirmationNumber: null } }),
      "Pier",
      "Pier",
    ],
    [
      "a multi-line note with trailing spaces",
      place({}, { text: rich("\n  \nfirst  \t\nsecond   third\n\n") }),
      "Pier\n    📝 first second third",
      "Pier · 📝 first\n      second   third",
    ],
    [
      "a note that is a nested list item",
      place(
        {},
        {
          text: {
            ops: [{ insert: "a" }, { insert: "\n", attributes: { list: "bullet", indent: 1 } }],
          },
        },
      ),
      "Pier\n    📝 - a",
      "Pier · 📝   - a",
    ],
    ["a blank note", place({}, { text: rich("  \n \n") }), "Pier", "Pier"],
    [
      "a 120-character note",
      place({}, { text: rich(x(120)) }),
      `Pier\n    📝 ${x(120)}`,
      `Pier · 📝 ${x(120)}`,
    ],
    [
      "a 121-character note",
      place({}, { text: rich(x(121)) }),
      `Pier\n    📝 ${x(117)}…`,
      `Pier · 📝 ${x(121)}`,
    ],
  ]);

  it("omits a missing check-out date rather than printing null", () => {
    const block = asBlock(place({}, { hotel: { checkIn: "2026-05-03", checkOut: null } }));
    expect(formatBlockLine(block, "concise")).not.toContain("null");
  });
});

describe("note lines", () => {
  const note = (text?: string) => ({
    type: "note",
    ...(text !== undefined && { text: rich(text) }),
  });

  renders([
    ["no text", note(), null, null],
    ["blank text", note(" \n\n"), null, null],
    ["several lines", note("a\n\nb  c\n"), "📝 a b c", "📝 a\n      \n      b  c"],
    [
      "a nested first list item keeps its indent",
      {
        type: "note",
        text: {
          ops: [{ insert: "a" }, { insert: "\n", attributes: { list: "bullet", indent: 1 } }],
        },
      },
      "📝  - a",
      "📝   - a",
    ],
    ["200 characters", note(x(200)), `📝 ${x(200)}`, `📝 ${x(200)}`],
    ["201 characters", note(x(201)), `📝 ${x(197)}…`, `📝 ${x(201)}`],
  ]);
});

describe("checklist lines", () => {
  const item = (text: string | undefined, checked = false) => ({
    checked,
    ...(text !== undefined && { text: rich(text) }),
  });
  const list = (items: object[] | undefined, title?: string) => ({
    type: "checklist",
    items,
    title,
  });

  renders([
    ["neither items nor title", list([]), null, null],
    ["no items array", list(undefined), null, null],
    ["a title alone", list([], "Pack"), "☑ Pack: ", "☑ Pack: \n"],
    [
      "items",
      list([item("Visa\n", true), item("  Power \n adapter "), item(undefined)]),
      "☑ [x] Visa, [ ] Power adapter, [ ] (empty) [1/3]",
      "☑  [1/3]\n  [x] Visa\n  [ ] Power adapter\n  [ ] (empty)",
    ],
    [
      "exactly five items",
      list(
        ["a", "b", "c", "d", "e"].map((t) => item(t)),
        "T",
      ),
      "☑ T: [ ] a, [ ] b, [ ] c, [ ] d, [ ] e [0/5]",
      "☑ T:  [0/5]\n  [ ] a\n  [ ] b\n  [ ] c\n  [ ] d\n  [ ] e",
    ],
    [
      "more than five items",
      list(["a", "b", "c", "d", "e", "f"].map((t, i) => item(t, i === 5))),
      "☑ [ ] a, [ ] b, [ ] c, [ ] d, [ ] e (+1 more) [1/6]",
      "☑  [1/6]\n  [ ] a\n  [ ] b\n  [ ] c\n  [ ] d\n  [ ] e\n  [x] f",
    ],
  ]);
});

describe("flight lines", () => {
  const full = {
    type: "flight",
    flightInfo: { airline: { iata: "UA", name: "United" }, number: 35 },
    depart: {
      date: "2027-01-28",
      time: "07:45",
      airport: { iata: "EWR", name: "Liberty", cityName: "Newark" },
    },
    arrive: { date: "2027-01-29", time: "09:29", airport: { name: "Pearson" } },
    confirmationNumber: "CN",
    travelerNames: ["Ann", "Bo"],
    text: rich("Seat\n 3A \n"),
  };

  renders([
    [
      "every detail",
      full,
      "✈ UA 35 · Newark (EWR) → Pearson · 2027-01-28 07:45\n    📝 Seat 3A",
      "✈ UA 35 · Newark (EWR) → Pearson · 2027-01-28 07:45 → 2027-01-29 09:29 · conf. CN · pax: Ann, Bo · 📝 Seat 3A",
    ],
    [
      "nothing",
      { type: "flight", travelerNames: [] },
      "✈ Flight · ? → ?",
      "✈ Flight · ? → ? ·  → ",
    ],
    [
      "empty objects",
      { type: "flight", flightInfo: {}, depart: { airport: {} }, arrive: {} },
      "✈ Flight · ? → ?",
      "✈ Flight · ? → ? ·  → ",
    ],
    [
      "an airline name, a date and no times",
      {
        type: "flight",
        flightInfo: { airline: { name: "United" } },
        depart: { date: "2027-01-28" },
        arrive: { date: "2027-01-29" },
      },
      "✈ United · ? → ? · 2027-01-28",
      "✈ United · ? → ? · 2027-01-28 → 2027-01-29",
    ],
    [
      "a number alone and a 120-character note",
      { type: "flight", flightInfo: { number: "15A" }, text: rich(x(120)) },
      `✈ 15A · ? → ?\n    📝 ${x(120)}`,
      `✈ 15A · ? → ? ·  →  · 📝 ${x(120)}`,
    ],
    [
      "a 121-character note",
      { type: "flight", text: rich(x(121)) },
      `✈ Flight · ? → ?\n    📝 ${x(117)}…`,
      `✈ Flight · ? → ? ·  →  · 📝 ${x(121)}`,
    ],
  ]);
});

describe("transit lines", () => {
  const at = (name: string, date: string, time: string) => ({ place: { name }, date, time });

  renders([
    [
      "every detail",
      {
        type: "ferry",
        carrier: "CTM",
        depart: at("A", "2026-11-08", "09:00"),
        arrive: at("B", "2026-11-09", "10:00"),
        confirmationNumber: "CN",
        travelerNames: ["Ann", "Bo"],
        text: rich("Deck\n 2 \n"),
      },
      "⛴ CTM · A → B · 2026-11-08 09:00\n    📝 Deck 2",
      "⛴ CTM · A → B · 2026-11-08 09:00 → 2026-11-09 10:00 · conf. CN · pax: Ann, Bo · 📝 Deck 2",
    ],
    [
      "a bare train",
      { type: "train", travelerNames: [] },
      "🚆 train · ? → ?",
      "🚆 train · ? → ? ·  → ",
    ],
    [
      "dates without times",
      { type: "bus", depart: { date: "2026-11-08", place: {} }, arrive: { date: "2026-11-09" } },
      "🚌 bus · ? → ? · 2026-11-08",
      "🚌 bus · ? → ? · 2026-11-08 → 2026-11-09",
    ],
    [
      "a 120-character note",
      { type: "bus", text: rich(x(120)) },
      `🚌 bus · ? → ?\n    📝 ${x(120)}`,
      `🚌 bus · ? → ? ·  →  · 📝 ${x(120)}`,
    ],
    [
      "a 121-character note",
      { type: "bus", text: rich(x(121)) },
      `🚌 bus · ? → ?\n    📝 ${x(117)}…`,
      `🚌 bus · ? → ? ·  →  · 📝 ${x(121)}`,
    ],
  ]);
});

describe("transit lines with a placeless departure", () => {
  renders([
    [
      "a time only",
      { type: "bus", depart: {}, arrive: {} },
      "🚌 bus · ? → ?",
      "🚌 bus · ? → ? ·  → ",
    ],
  ]);
});

describe("a flight with a blank airline name", () => {
  renders([
    [
      "is labelled Flight",
      { type: "flight", flightInfo: { airline: { name: " " } } },
      "✈ Flight · ? → ?",
      "✈ Flight · ? → ? ·  → ",
    ],
  ]);
});

describe("truncated notes", () => {
  it.each([
    ["place", 116, { type: "place", place: { name: "Pier" } }],
    ["note", 196, { type: "note" }],
    ["flight", 116, { type: "flight" }],
    ["train", 116, { type: "train" }],
  ])("keeps an emoji whole on a %s line", (_name, before, block) => {
    const text = rich(`${x(before)}😀${x(10)}`);
    expect(formatBlockLine(asBlock({ ...block, text }), "concise")).not.toMatch(/\p{Surrogate}/u);
  });
});

describe("rental car lines", () => {
  const at = (name: string, date?: string, time?: string) => ({ place: { name }, date, time });

  renders([
    [
      "every detail",
      {
        type: "rentalCar",
        pickUp: at("A", "2026-11-01", "10:00"),
        dropOff: at("B", "2026-11-08", "13:00"),
        confirmationNumber: "R9",
        travelerNames: ["Ann", "Bo"],
      },
      "🚗 A → B · 2026-11-01 10:00 → 2026-11-08 13:00",
      "🚗 pick-up A 2026-11-01 10:00 · drop-off B 2026-11-08 13:00 · conf. R9 · pax: Ann, Bo",
    ],
    ["nothing", { type: "rentalCar", travelerNames: [] }, "🚗 ? → ?", "🚗 pick-up ? · drop-off ?"],
    [
      "empty endpoints",
      { type: "rentalCar", pickUp: {}, dropOff: { place: {} } },
      "🚗 ? → ?",
      "🚗 pick-up ? · drop-off ?",
    ],
    [
      "times without dates",
      { type: "rentalCar", pickUp: { time: "10:00" }, dropOff: { time: "13:00" } },
      "🚗 ? → ? · 10:00 → 13:00",
      "🚗 pick-up ? 10:00 · drop-off ? 13:00",
    ],
    [
      "dates without times",
      { type: "rentalCar", pickUp: { date: "2026-11-01" }, dropOff: { date: "2026-11-08" } },
      "🚗 ? → ? · 2026-11-01 → 2026-11-08",
      "🚗 pick-up ? 2026-11-01 · drop-off ? 2026-11-08",
    ],
  ]);
});

describe("unrecognised and malformed blocks", () => {
  renders([
    [
      "an unknown type",
      { type: "poll" },
      "poll (unsupported block type)",
      "poll (unsupported block type)",
    ],
    ["no type", {}, "block (unsupported block type)", "block (unsupported block type)"],
    [
      "a block that cannot be rendered",
      { type: "note", text: { ops: 5 } },
      "note (malformed)",
      "note (malformed)",
    ],
  ]);
});

describe("formatTripList – whole output", () => {
  const full: TripPlanSummary = {
    id: 7,
    key: "k1",
    title: "One",
    startDate: "2026-05-03",
    endDate: "2026-05-08",
    placeCount: 0,
    user: { id: 1, username: "ann" },
    editedAt: "2026-01-01",
  };
  const bare = { id: 8, key: "k2", title: "Two" } as TripPlanSummary;
  const startOnly = { ...bare, startDate: "2026-05-03" };
  const endOnly = { ...bare, endDate: "2026-05-08" };

  it("lists one line per trip when concise", () => {
    expect(formatTripList([full, bare, startOnly, endOnly], "concise")).toBe(
      "• One · 2026-05-03 → 2026-05-08 · 0 places [key: k1]\n• Two [key: k2]\n• Two [key: k2]\n• Two [key: k2]",
    );
  });

  it("lists a block per trip when detailed", () => {
    expect(formatTripList([full, bare], "detailed")).toBe(
      [
        "Title:    One",
        "Key:      k1",
        "ID:       7",
        "Dates:    2026-05-03 → 2026-05-08",
        "Places:   0",
        "Owner:    ann",
        "Edited:   2026-01-01",
        "",
        "Title:    Two",
        "Key:      k2",
        "ID:       8",
        "Dates:    ? → ?",
        "Places:   0",
      ].join("\n"),
    );
  });
});

describe("formatTrip – whole output", () => {
  const section = (type: string, over: object = {}) => ({
    id: 1,
    type,
    mode: "placeList",
    heading: "",
    date: null,
    blocks: [asBlock({ type: "x" })],
    ...over,
  });
  const day = (date: string | null, over: object = {}) =>
    section("normal", { mode: "dayPlan", date, blocks: [], ...over });
  const blankNote = asBlock({ type: "note" });
  const tripOf = (sections: object[], over: object = {}) =>
    ({
      id: 5,
      key: "kk",
      title: "T",
      privacy: "private",
      startDate: "2026-05-03",
      endDate: "2026-05-04",
      days: 2,
      placeCount: 3,
      itinerary: { sections },
      ...over,
    }) as unknown as TripPlan;
  const header = "T · 2026-05-03 → 2026-05-04 · 2 days · 3 places";
  const line = "  • x (unsupported block type)";

  it("renders every kind of section under its own icon and heading", () => {
    const trip = tripOf([
      section("hotels"),
      section("flights"),
      section("transit"),
      section("rentalCars"),
      section("textOnly", { heading: "  ", blocks: [], text: rich("\nRead me  \n\n") }),
      section("normal"),
      section("hotels", { heading: " Stays " }),
      section("normal", { heading: undefined, text: rich("Intro\n") }),
      section("normal", { blocks: [] }),
      section("normal", { date: "2026-05-03", heading: "Dated list" }),
      section("normal", { blocks: undefined }),
      section("normal", { blocks: [blankNote], text: rich("  \n") }),
      day("2026-05-03", { heading: " Arrival ", blocks: [blankNote, asBlock({ type: "x" })] }),
      day("2026-05-04", { heading: "  " }),
      day("2026-05-04", { heading: undefined }),
      day(null, { heading: "Undated", blocks: [asBlock({ type: "x" })] }),
    ]);
    expect(formatTrip(trip, "concise")).toBe(
      [
        header,
        `🏨 Hotels\n${line}`,
        `✈ Flights\n${line}`,
        `🚆 Transit\n${line}`,
        `🚗 Rental cars\n${line}`,
        "📝 Notes\nRead me",
        `📌 (untitled)\n${line}`,
        `🏨 Stays\n${line}`,
        `📌 (untitled)\nIntro\n${line}`,
        `📌 Dated list\n${line}`,
        `📅 Sun May 3 — Arrival\n${line}`,
        "📅 Mon May 4\n  (no plans)",
        "📅 Mon May 4\n  (no plans)",
        `📌 Undated\n${line}`,
      ].join("\n\n"),
    );
  });

  it("separates the lines within a section", () => {
    const two = [asBlock({ type: "x" }), blankNote, asBlock({ type: "y" })];
    const bullets = "x (unsupported block type)\n  • y (unsupported block type)";
    const trip = tripOf([section("normal", { blocks: two }), day("2026-05-03", { blocks: two })]);
    expect(formatTrip(trip, "concise")).toBe(
      `${header}\n\n📌 (untitled)\n  • ${bullets}\n\n📅 Sun May 3\n  • ${bullets}`,
    );
  });

  it("adds trip details when detailed", () => {
    const contributors = [
      { id: 1, username: "ann" },
      { id: 2, username: "bo" },
    ];
    const details = `${header}\nKey: kk\nID: 5\nPrivacy: private`;
    expect(formatTrip(tripOf([], { contributors }), "detailed")).toBe(
      `${details}\nContributors: ann, bo`,
    );
    expect(formatTrip(tripOf([], { contributors: [] }), "detailed")).toBe(details);
    expect(formatTrip(tripOf([]), "detailed")).toBe(details);
  });

  it("leaves a guide's key and id out, as they are not the reader's to use", () => {
    const contributors = [{ id: 1, username: "ann" }];

    expect(formatTrip(tripOf([], { contributors }), "detailed", undefined, true)).toBe(
      `${header}\nPrivacy: private\nContributors: ann`,
    );
  });

  it.each<[string, object, string]>([
    [
      "its lines",
      day("2026-05-03", {
        heading: "Arrival",
        blocks: [asBlock({ type: "x" }), blankNote, asBlock({ type: "y" })],
      }),
      "T — Sun May 3 — Arrival\n• x (unsupported block type)\n• y (unsupported block type)",
    ],
    ["an empty day", day("2026-05-04"), "T — Mon May 4\n(no plans for this day yet)"],
    ["an undated section", day(null), "T — Day\n(no plans for this day yet)"],
  ])("renders a single day with %s", (_name, filtered, expected) => {
    expect(formatTrip(tripOf([]), "concise", filtered as Section)).toBe(expected);
  });

  it("says so in the whole-trip view too", () => {
    const trip = tripOf([day("2026-05-03", { blocks: [blankNote] })]);
    expect(formatTrip(trip, "concise")).toBe(`${header}\n\n📅 Sun May 3\n  (no plans)`);
  });

  it("says a day holding only blank notes has no plans", () => {
    const only = day("2026-05-03", { blocks: [blankNote] }) as Section;
    expect(formatTrip(tripOf([]), "concise", only)).toBe(
      "T — Sun May 3\n(no plans for this day yet)",
    );
  });
});

describe("what a concise view leaves out", () => {
  const trip = (blocks: object[], over: object = {}) =>
    ({
      title: "T",
      startDate: "2026-05-03",
      endDate: "2026-05-03",
      days: 1,
      placeCount: 1,
      itinerary: { sections: [{ mode: "placeList", type: "normal", heading: "L", blocks }] },
      ...over,
    }) as unknown as TripPlan;
  const items = (n: number) => ({
    type: "checklist",
    items: Array.from({ length: n }, () => ({ text: rich("a") })),
  });
  const note = (text: string) => ({ type: "note", text: rich(text) });
  const advice = ' Set response_format to "detailed" to see everything.)';

  it("shows a rental car's note, a day's own text and the note on a place with no name", () => {
    const day = {
      mode: "dayPlan",
      type: "normal",
      heading: "",
      date: "2026-05-03",
      text: rich("day text"),
      blocks: [
        { type: "rentalCar", text: rich("car note") },
        { type: "place", place: {}, text: rich("unnamed note") },
        { type: "place", place: {} },
        { type: "place" },
      ],
    };
    const all = trip([], { itinerary: { sections: [day] } });
    for (const format of ["concise", "detailed"] as const) {
      for (const text of [formatTrip(all, format), formatTrip(all, format, day as never)]) {
        expect(text).toContain("📝 day text");
        expect(text).toContain("car note");
        expect(text).toContain("(unnamed place)");
        expect(text).toContain("unnamed note");
        expect(text.match(/unnamed place/g)).toHaveLength(1);
      }
    }
  });

  it("puts a rental car's note on one line in the concise view", () => {
    const blocks = [{ type: "rentalCar", text: rich("a  b\nc") }];
    expect(formatTrip(trip(blocks), "concise")).toContain("📝 a b c");
  });

  it("says when it cut a rental car's note or a day's own text", () => {
    const day = {
      mode: "dayPlan",
      type: "normal",
      heading: "",
      date: "2026-05-03",
      text: rich(x(201)),
      blocks: [{ type: "rentalCar", text: rich(x(121)) }],
    };
    const all = trip([], { itinerary: { sections: [day] } });
    expect(formatTrip(all, "concise")).toContain("the end of 2 notes");
    expect(formatTrip(all, "detailed")).toContain(x(201));
    expect(formatTrip(all, "detailed")).toContain(x(121));
  });

  it.each<[string, object[], string]>([
    ["one note", [note(x(201))], "the end of 1 note (marked …)"],
    ["one checklist item", [items(6)], "1 checklist item"],
    [
      "both",
      [note(x(201)), note(x(201)), items(8)],
      "the end of 2 notes (marked …) and 3 checklist items",
    ],
  ])("is said for %s", (_name, blocks, left) => {
    const notice = `\n\n(This concise view left out ${left}.${advice}`;
    expect(formatTrip(trip(blocks), "concise").endsWith(notice)).toBe(true);
    expect(formatTrip(trip(blocks), "detailed")).not.toContain("left out");
  });

  it("is not said when everything fits", () => {
    expect(formatTrip(trip([note(x(200)), items(5)]), "concise")).not.toContain("left out");
  });

  it("counts one day and one place in the singular", () => {
    expect(formatTrip(trip([]), "concise")).toBe("T · 2026-05-03 → 2026-05-03 · 1 day · 1 place");
  });

  it.each<[string, object, string, string]>([
    ["only a check-in", { checkIn: "2026-05-03" }, "(check-in 2026-05-03)", "check-in 2026-05-03"],
    ["only a check-out", { checkOut: "2026-05-04" }, "(out 2026-05-04)", "check-out 2026-05-04"],
  ])("shows a hotel with %s", (_name, hotel, concise, detailed) => {
    const block = { type: "place", place: { name: "Inn" }, hotel } as unknown as Block;
    expect(formatBlockLine(block, "concise")).toBe(`Inn ${concise}`);
    expect(formatBlockLine(block, "detailed")).toBe(`Inn · ${detailed}`);
  });

  it("keeps a flag whole where the cut would fall inside it", () => {
    const line = formatBlockLine({ ...note(`${x(195)}🇵🇹${x(10)}`) } as unknown as Block, "concise");
    expect(line).toBe(`📝 ${x(195)}…`);
  });
});
