/* eslint-disable @typescript-eslint/no-explicit-any -- assertions poke at loosely typed trip JSON */
import { expect } from "vitest";
import type { World } from "../../support/harness.ts";
import type { Block, TripPlan } from "../../../src/types.ts";
import { CATALOG, KEY, LISBON, lisbonTrip, place, S, text } from "../../support/trips.js";

/**
 * One row per registered tool: a success with the exact reply and resulting
 * server state, what get_trip shows afterwards, and the main failure.
 */
export type ToolCase = {
  args: Record<string, unknown>;
  /** A string is the whole reply; an object is the reply parsed as JSON. */
  reply: string | object;
  /** Turns the trip before the call into the expected trip after it. Omit for read-only tools. */
  change?: (trip: TripPlan) => void;
  /** Edits that turn BASELINE_READ into what get_trip (detailed) must say afterwards. */
  reads?: [from: string, to: string][];
  /** A second tool that must report the change, with its whole reply. */
  also?: { tool: string; reply: string };
  /** For tools that act on the account rather than on the fixture trip. */
  check?: (world: World) => void | Promise<void>;
  fails: {
    args: Record<string, unknown>;
    reply: string | RegExp;
    /** What the fake server has to refuse to produce this failure. */
    problem?: RegExp;
  };
};

/** get_trip (detailed) on the untouched fixture. */
export const BASELINE_READ = `Lisbon Getaway · 2026-05-03 → 2026-05-05 · 3 days · 5 places
Key: lisbontripkey
ID: 1234
Privacy: private
Forwarding email: trip+1234@wanderlog.com

📝 Notes
  • 📝 Carry cash for trams

✈ Flights
  • ✈ TP 202 · ? (EWR) → ? (LIS) · 2026-05-03 08:00 → 2026-05-03 20:00

🏨 Hotels and lodging
  • Bairro Hotel · Bairro Hotel Street, Lisbon · check-in 2026-05-03 → check-out 2026-05-05

📌 Places to visit
  • Castle · Castle Street, Lisbon
  • Aquarium · Aquarium Street, Lisbon

📅 Sun May 3
  • 14:00–15:00 Belem Tower · Belem Tower Street, Lisbon · 📝 Buy tickets online
  • 📝 Take tram 15
  • 09:00 Jeronimos Monastery · Jeronimos Monastery Street, Lisbon
  • ☑ Day one:  [1/2]
  [ ] Buy transit card
  [x] Charge camera

📅 Mon May 4
  (no plans)

📅 Tue May 5
  (no plans)`;

const BELEM = "  • 14:00–15:00 Belem Tower · Belem Tower Street, Lisbon · 📝 Buy tickets online\n";
const TRAM = "  • 📝 Take tram 15\n";
const MONASTERY = "  • 09:00 Jeronimos Monastery · Jeronimos Monastery Street, Lisbon\n";
const AQUARIUM = "  • Aquarium · Aquarium Street, Lisbon";
const CASTLE = "  • Castle · Castle Street, Lisbon";
const HOTEL =
  "  • Bairro Hotel · Bairro Hotel Street, Lisbon · check-in 2026-05-03 → check-out 2026-05-05";
const NOTES = "📝 Notes\n  • 📝 Carry cash for trams\n\n";
const FLIGHT = "  • ✈ TP 202 · ? (EWR) → ? (LIS) · 2026-05-03 08:00 → 2026-05-03 20:00";
const MAY4 = "📅 Mon May 4\n  (no plans)";
const END = "📅 Tue May 5\n  (no plans)";
const MARKET =
  "  • 12:00–13:30 Time Out Market · ★4.5 (0 reviews) · Time Out Market Street, Lisbon";

const trip_key = KEY;
const id = expect.any(Number) as unknown as number;
const addedBy = { type: "user", userId: 4242 };
const blank = text("\n");
const blocks = (trip: TripPlan, section: number) => trip.itinerary.sections[section]!.blocks;
const block = (trip: TripPlan, section: number, index: number) =>
  blocks(trip, section)[index] as Block & Record<string, any>;
const found = (name: string) => CATALOG.find((p) => p.name === name)!;

const newPlaceBlock = (name: string, extra: object = {}): Block =>
  ({
    id,
    type: "place",
    place: found(name),
    text: blank,
    addedBy,
    imageSize: "small",
    upvotedBy: [],
    travelMode: null,
    attachments: [],
    imageKeys: [`photo-${found(name).place_id}`],
    ...extra,
  }) as Block;

const newSection = (type: string, heading: string, icon: string, color: string, list: Block[]) => ({
  id,
  type,
  mode: "placeList",
  heading,
  date: null,
  blocks: list,
  placeMarkerColor: color,
  placeMarkerIcon: icon,
  text: blank,
});

const missingTrip = {
  args: { trip_key: "nope" },
  // The wording is a known bug (see editing.test.ts), so only the essentials are pinned.
  reply: /not found/,
  problem: /^404 GET \/api\/tripPlans\/nope$/,
};

const stay = { check_in: "2026-05-03", check_out: "2026-05-05" };

export const TOOL_CASES: Record<string, ToolCase> = {
  wanderlog_list_trips: {
    args: {},
    reply: "• Lisbon Getaway · 2026-05-03 → 2026-05-05 · 5 places [key: lisbontripkey]",
    fails: { args: { response_format: "xml" }, reply: /response_format/ },
  },

  wanderlog_get_trip: {
    args: { trip_key, day: "day 2" },
    reply: "Lisbon Getaway — Mon May 4\n(no plans for this day yet)",
    fails: missingTrip,
  },

  wanderlog_get_trip_url: {
    args: { trip_key, mode: "view" },
    reply: expect.stringMatching(
      /^http:\/\/127\.0\.0\.1:\d+\/plan\/viewkey123\n\(Read-only link — safe to share\.\)$/,
    ) as unknown as string,
    fails: missingTrip,
  },

  wanderlog_get_trip_forwarding_email: {
    args: { trip_key },
    reply: "trip+1234@wanderlog.com",
    fails: missingTrip,
  },

  wanderlog_search_places: {
    args: { trip_key, query: "market", response_format: "detailed" },
    reply: "1. Time Out Market — Time Out Market Street, Lisbon\n   place_id: pid-time-out-market",
    check: (w) => {
      const sent = JSON.parse(
        w.fake.requestsTo("/api/placesAPI/autocomplete")[0]!.query.get("request")!,
      );
      expect(sent).toMatchObject({
        input: "market",
        location: { latitude: 38.7, longitude: -9.1 },
        radius: 15000,
      });
    },
    fails: {
      args: { trip_key: "nope", query: "market" },
      reply: missingTrip.reply,
      problem: missingTrip.problem,
    },
  },

  wanderlog_search_guides: {
    args: { destination: "lisbon" },
    reply: {
      kind: "guides",
      geo: { geo_id: 55, name: "Lisbon", country: "Portugal", subcategory: null },
      alternative_geos: [],
      returned: 1,
      total: 1,
      guides: [
        {
          guide_key: "guidekey",
          title: "Three days in Lisbon",
          author: "ana",
          place_count: 12,
          view_count: 34,
          like_count: null,
          blurb: null,
          url: "https://wanderlog.com/view/guidekey",
          edited_at: null,
        },
      ],
    },
    fails: { args: {}, reply: "Pass exactly one of destination or geo_id." },
  },

  wanderlog_get_guide: {
    args: { guide_key: "guidekey", day: "day 2" },
    reply: "Three days in Lisbon — Mon May 4\n(no plans for this day yet)",
    fails: {
      args: { guide_key: "gone" },
      problem: /^404 GET \/api\/tripPlans\/gone$/,
      reply:
        "Guide 'gone' not found\n\nUse wanderlog_search_guides to find a valid guide_key for a destination.\n\nNext steps:\n• Call wanderlog_search_guides with a destination to discover available guides.",
    },
  },

  wanderlog_search_hotels: {
    args: { destination: "Lisbon", ...stay, currency: "EUR" },
    reply: {
      geo: { geo_id: 55, name: "Lisbon", country: "Portugal", bounds: LISBON.bounds },
      alternative_geos: [],
      currency: "EUR",
      complete: true,
      total_results: 1,
      returned: 1,
      applied_filters: {},
      available_filters: {
        hotel_classes: { "4": 1 },
        amenities: { wifi: 1 },
        lodging_types: {},
        accommodation_types: {},
        sources: { expedia: 1 },
        price_buckets: [
          { min: 120, max: 120, count: 0 },
          { min: 120, max: 120, count: 0 },
          { min: 120, max: 120, count: 0 },
          { min: 120, max: null, count: 1 },
        ],
      },
      offers: [
        {
          name: "Avenida Palace",
          url: "https://book.example/avenida",
          rating: 9.1,
          rating_count: 200,
          price_min: 120,
          price_max: 120,
          currency: "EUR",
          location: { lat: 38.71, lng: -9.14 },
          deals: [
            {
              vendor: "expedia",
              price: 120,
              url: "https://book.example/avenida",
              free_cancellation: true,
              member_deal: false,
            },
          ],
        },
      ],
    },
    check: (w) => {
      expect(w.fake.requestsTo("/api/sessionStore").map((r) => r.body)).toEqual([
        { key: "currencyPreference", value: "EUR" },
      ]);
      expect(w.fake.requestsTo("/api/lodging/searchLodgings")[0]!.body).toMatchObject({
        geoId: 55,
        bounds: LISBON.bounds,
        dates: { startDate: "2026-05-03", endDate: "2026-05-05" },
        guests: { adultCount: 2, roomCount: 1, childrenAges: [] },
        sortBy: "ratings",
      });
    },
    fails: {
      args: { destination: "Lisbon", check_in: "2026-05-05", check_out: "2026-05-05" },
      reply: "check_out (2026-05-05) must be after check_in (2026-05-05)",
    },
  },

  wanderlog_create_trip: {
    args: { destination: "Lisbon", start_date: "2026-07-01", end_date: "2026-07-02" },
    reply: expect.stringMatching(
      /^Created "Trip to Lisbon" for Lisbon, Portugal\. Dates: 2026-07-01 → 2026-07-02 \(2 days\)\. Key: newtripkey1\n/,
    ) as unknown as string,
    check: async (w) => {
      expect(w.fake.requests.find((r) => r.method === "POST")!.body).toEqual({
        geoIds: [LISBON.id],
        initialMapsPlaceIds: [],
        initialEmailId: null,
        type: "plan",
        startDate: "2026-07-01",
        endDate: "2026-07-02",
        privacy: "private",
        isMapEmbed: false,
        title: null,
        language: "en",
      });
      expect(await w.call("wanderlog_get_trip", { trip_key: "newtripkey1" })).toEqual({
        isError: false,
        text: "Trip to Lisbon · 2026-07-01 → 2026-07-02 · 2 days · 0 places\n\n📅 Wed Jul 1\n  (no plans)\n\n📅 Thu Jul 2\n  (no plans)",
      });
    },
    fails: {
      args: { destination: "Atlantis", start_date: "2026-07-01", end_date: "2026-07-02" },
      reply: 'No location found for "Atlantis"\n\nTry a more specific or well-known place name.',
    },
  },

  wanderlog_delete_trip: {
    args: { trip_key, confirm_title: "Lisbon Getaway" },
    reply: 'Deleted trip "Lisbon Getaway" (key lisbontripkey). This cannot be undone.',
    check: async (w) => {
      w.expectProblem(/^404 GET \/api\/tripPlans\/lisbontripkey$/);
      expect(w.fake.deletedTrips).toEqual([KEY]);
      expect(w.ctx.pool.has(KEY)).toBe(false);
      expect((await w.call("wanderlog_get_trip", { trip_key })).isError).toBe(true);
      expect((await w.call("wanderlog_list_trips")).text).toBe("No trips found in this account.");
    },
    fails: {
      args: { trip_key, confirm_title: "lisbon getaway" },
      reply:
        'confirm_title does not match the trip\'s current title.\n\nThe trip is titled "Lisbon Getaway". Pass that exact string as confirm_title to proceed.',
    },
  },

  wanderlog_add_place: {
    args: {
      trip_key,
      place: "time out",
      day: "day 2",
      section: "Food",
      start_time: "12:00",
      end_time: "13:30",
    },
    reply:
      'Added Time Out Market to day 2026-05-04 and section "Food" in "Lisbon Getaway". Scheduled: 12:00–13:30.',
    change: (t) => {
      const added = newPlaceBlock("Time Out Market", { startTime: "12:00", endTime: "13:30" });
      blocks(t, S.day2).push(added);
      blocks(t, S.food).push(added);
    },
    reads: [
      [MAY4, `📅 Mon May 4\n${MARKET}`],
      [AQUARIUM, `${AQUARIUM}\n\n📌 Food\n${MARKET}`],
    ],
    fails: {
      args: { trip_key, place: "zzz" },
      reply:
        'No place found matching "zzz" near Lisbon Getaway\n\nTry a more specific name, or widen the search with wanderlog_search_places first.\n\nNext steps:\n• Call wanderlog_search_places with trip_key "lisbontripkey" and a broader query to see nearby candidates.\n• Retry wanderlog_add_place with a more specific place name (include the city or neighborhood).',
    },
  },

  wanderlog_add_hotel: {
    args: { trip_key, hotel: "Avenida", ...stay },
    reply: 'Added Hotel Avenida to "Lisbon Getaway" · check-in 2026-05-03 → check-out 2026-05-05.',
    change: (t) => {
      blocks(t, S.hotels).push(
        newPlaceBlock("Hotel Avenida", {
          hotel: {
            checkIn: "2026-05-03",
            checkOut: "2026-05-05",
            travelerNames: [],
            confirmationNumber: null,
          },
        }),
      );
    },
    reads: [
      [
        HOTEL,
        `${HOTEL}\n  • Hotel Avenida · Hotel Avenida Street, Lisbon · check-in 2026-05-03 → check-out 2026-05-05`,
      ],
    ],
    fails: {
      args: { trip_key, hotel: "Avenida", check_in: "2026-05-05", check_out: "2026-05-04" },
      reply: "check_out (2026-05-04) must be after check_in (2026-05-05)",
    },
  },

  wanderlog_add_note: {
    args: { trip_key, text: "Sunset at the **miradouro**", day: "day 2" },
    reply: 'Added note "Sunset at the **miradouro**" to day 2026-05-04 in "Lisbon Getaway".',
    change: (t) => {
      blocks(t, S.day2).push({
        id,
        type: "note",
        text: {
          ops: [
            { insert: "Sunset at the " },
            { insert: "miradouro", attributes: { bold: true } },
            { insert: "\n" },
          ],
        },
        addedBy,
        attachments: [],
      } as Block);
    },
    reads: [[MAY4, `📅 Mon May 4\n  • 📝 Sunset at the **miradouro**`]],
    fails: {
      args: { trip_key, text: "x", section: "Nightlife" },
      reply:
        'Section "Nightlife" not found in trip "Lisbon Getaway". Use wanderlog_get_trip to see available sections.',
    },
  },

  wanderlog_add_checklist: {
    args: { trip_key, items: ["Passport", "Adapter"], title: "Packing", section: "Food" },
    reply: 'Added checklist "Packing" (2 items) to section "Food" in "Lisbon Getaway".',
    change: (t) => {
      blocks(t, S.food).push({
        id,
        type: "checklist",
        title: "Packing",
        items: ["Passport", "Adapter"].map((item) => ({
          id,
          checked: false,
          text: text(`${item}\n`),
        })),
        addedBy,
        attachments: [],
      } as Block);
    },
    reads: [
      [AQUARIUM, `${AQUARIUM}\n\n📌 Food\n  • ☑ Packing:  [0/2]\n  [ ] Passport\n  [ ] Adapter`],
    ],
    fails: {
      args: { trip_key, items: ["x"], day: "day 9" },
      reply:
        'Day reference out of range: you asked for day 9\n\nTrip "Lisbon Getaway" runs 2026-05-03 to 2026-05-05 (3 days).\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "lisbontripkey" (no day filter) to see the available dates, then retry with a valid day.',
    },
  },

  wanderlog_annotate_place: {
    args: {
      trip_key,
      place: "Belem Tower",
      note: "Closed Mondays",
      start_time: "16:00",
      end_time: "17:00",
    },
    reply: 'Updated Belem Tower in "Lisbon Getaway". Time: 16:00–17:00. Note: "Closed Mondays"',
    change: (t) => {
      Object.assign(block(t, S.day1, 0), {
        text: text("Closed Mondays\n"),
        startTime: "16:00",
        endTime: "17:00",
      });
    },
    reads: [
      [BELEM, `  • 16:00–17:00 Belem Tower · Belem Tower Street, Lisbon · 📝 Closed Mondays\n`],
    ],
    fails: {
      args: { trip_key, place: "Louvre", note: "x" },
      reply:
        'No place matching "Louvre" found in "Lisbon Getaway"\n\nCheck the place name or use wanderlog_get_trip to see what\'s in the itinerary.\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "lisbontripkey" to see all places.',
    },
  },

  wanderlog_add_expense: {
    args: {
      trip_key,
      amount: 12.5,
      currency: "eur",
      category: "sightseeing",
      description: "Tower ticket",
      place: "Belem Tower",
      date: "2026-05-04",
    },
    reply:
      'Added expense: EUR 12.5 for "Tower ticket" (linked to Belem Tower) in "Lisbon Getaway".',
    change: (t) => {
      t.itinerary.budget!.expenses!.push({
        id,
        amount: { amount: 12.5, currencyCode: "EUR" },
        category: "sightseeing",
        description: "Tower ticket",
        date: "2026-05-04",
        paidByUserId: 4242,
        paidByUser: { type: "registered", id: 4242 },
        splitWith: { type: "individuals", users: [] },
        blockId: 211,
        // Grouped under the day the linked place is on, not the payment date.
        associatedDate: "2026-05-03",
      });
    },
    also: {
      tool: "wanderlog_list_expenses",
      reply:
        '2 expenses in "Lisbon Getaway":\n  1. EUR 30 — Seafood dinner (food, 2026-05-03)\n  2. EUR 12.5 — Tower ticket (sightseeing, 2026-05-04)',
    },
    fails: {
      args: { trip_key, amount: 1, description: "x", place: "Louvre" },
      reply:
        'No place matching "Louvre" found in "Lisbon Getaway"\n\nAdd the place to the trip first with wanderlog_add_place, or omit \'place\' to log an unlinked expense.\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "lisbontripkey" to see existing places.',
    },
  },

  wanderlog_list_expenses: {
    args: { trip_key },
    reply: '1 expense in "Lisbon Getaway":\n  1. EUR 30 — Seafood dinner (food, 2026-05-03)',
    fails: missingTrip,
  },

  wanderlog_remove_expense: {
    args: { trip_key, description: "seafood" },
    reply: 'Removed expense EUR 30 — Seafood dinner (food, 2026-05-03) from "Lisbon Getaway".',
    change: (t) => {
      t.itinerary.budget!.expenses = [];
    },
    also: {
      tool: "wanderlog_list_expenses",
      reply: 'No expenses logged in "Lisbon Getaway" yet. Add one with wanderlog_add_expense.',
    },
    fails: {
      args: { trip_key, description: "taxi" },
      reply: "Expense 'taxi' not found",
    },
  },

  wanderlog_edit_expense: {
    args: {
      trip_key,
      description: "seafood",
      new_amount: 45,
      new_currency: "usd",
      new_date: "2026-05-04",
    },
    reply:
      'Updated expense EUR 30 — Seafood dinner (food, 2026-05-03) in "Lisbon Getaway": amount → 45, currency → USD, date → 2026-05-04.',
    change: (t) => {
      Object.assign(t.itinerary.budget!.expenses![0]!, {
        amount: { amount: 45, currencyCode: "USD" },
        date: "2026-05-04",
        associatedDate: "2026-05-04",
      });
    },
    also: {
      tool: "wanderlog_list_expenses",
      reply: '1 expense in "Lisbon Getaway":\n  1. USD 45 — Seafood dinner (food, 2026-05-04)',
    },
    fails: {
      args: { trip_key, description: "seafood" },
      reply:
        "Nothing to edit — supply at least one of new_description, new_amount, new_currency, new_category, or new_date.",
    },
  },

  wanderlog_remove_place: {
    args: { trip_key, place_ref: "the hotel" },
    reply: 'Removed Bairro Hotel from "Hotels and lodging" in "Lisbon Getaway".',
    change: (t) => void blocks(t, S.hotels).splice(0, 1),
    reads: [[`🏨 Hotels and lodging\n${HOTEL}\n\n`, ""]],
    fails: {
      args: { trip_key, place_ref: "Louvre" },
      reply:
        "Place 'Louvre' not found\n\nTry a more specific name or use wanderlog_search_places to find the exact place.\n\nNext steps:\n• Call wanderlog_search_places with a broader query to see candidates.\n• Retry this tool with a more specific place name (include the city or neighborhood).",
    },
  },

  wanderlog_move_block: {
    args: { trip_key, block: "Jeronimos", before: "Belem Tower" },
    reply:
      'Moved Jeronimos Monastery from position 3 to position 1 in day 2026-05-03 of "Lisbon Getaway".',
    change: (t) => {
      const list = blocks(t, S.day1);
      list.unshift(...list.splice(2, 1));
    },
    reads: [[`${BELEM}${TRAM}${MONASTERY}`, `${MONASTERY}${BELEM}${TRAM}`]],
    fails: {
      args: { trip_key, block: "Jeronimos", position: 9 },
      reply:
        "Position 9 is outside day 2026-05-03, which has 4 blocks.\n\nUse a position from 1 to 4, or use before/after with another block in the section.",
    },
  },

  wanderlog_edit_note: {
    args: { trip_key, old_text: "tram 15", new_text: "bus 728" },
    reply: 'Updated note in "Lisbon Getaway". Changed "tram 15" → "bus 728".',
    change: (t) => {
      block(t, S.day1, 1).text = text("Take bus 728\n");
    },
    reads: [[TRAM, `  • 📝 Take bus 728\n`]],
    fails: {
      args: { trip_key, old_text: "ferry", new_text: "x" },
      reply: "Note 'ferry' not found",
    },
  },

  wanderlog_set_checklist_item: {
    args: { trip_key, item: "transit card" },
    reply: 'Marked "Buy transit card" as ticked in day 2026-05-03 of "Lisbon Getaway".',
    change: (t) => {
      block(t, S.day1, 3).items[0].checked = true;
    },
    reads: [[`[1/2]\n  [ ] Buy`, `[2/2]\n  [x] Buy`]],
    fails: {
      args: { trip_key, item: "sunscreen" },
      reply: "Checklist item 'sunscreen' not found",
    },
  },

  wanderlog_remove_note: {
    args: { trip_key, text: "cash" },
    reply: 'Removed note "Carry cash for trams" from "Lisbon Getaway".',
    change: (t) => void blocks(t, S.notes).splice(0, 1),
    reads: [[NOTES, ""]],
    fails: {
      args: { trip_key, text: "ta", day: "day 2" },
      reply: "Note 'ta' not found",
    },
  },

  wanderlog_update_trip_dates: {
    args: { trip_key, start_date: "2026-05-02", end_date: "2026-05-04" },
    reply:
      'Updated "Lisbon Getaway" to 2026-05-02 → 2026-05-04.\n  Added 1 day(s): 2026-05-02\n  Removed 1 day(s): 2026-05-05',
    change: (t) => {
      t.startDate = "2026-05-02";
      t.endDate = "2026-05-04";
      t.itinerary.sections.splice(S.day3, 1);
      t.itinerary.sections.splice(S.day1, 0, {
        ...newSection("normal", "", "map-marker", "#3498db", []),
        mode: "dayPlan",
        date: "2026-05-02",
      });
    },
    reads: [
      [`2026-05-03 → 2026-05-05 · 3 days`, `2026-05-02 → 2026-05-04 · 3 days`],
      [`📅 Sun May 3`, `📅 Sat May 2\n  (no plans)\n\n📅 Sun May 3`],
      [`\n\n${END}`, ""],
    ],
    fails: {
      args: { trip_key, start_date: "2026-05-04", end_date: "2026-05-05" },
      reply:
        'Shortening "Lisbon Getaway" (2026-05-03 → 2026-05-05) to 2026-05-04 → 2026-05-05 would delete content from 1 day(s):\n  2026-05-03: 4 block(s)\n\nPass force: true to delete anyway, or move the content to other days first.\n\nNext steps:\n• Retry wanderlog_update_trip_dates with force: true if the user confirms the deletions are OK.\n• Or call wanderlog_remove_place to clear the affected days before shortening.',
    },
  },

  wanderlog_rename_day: {
    args: { trip_key, day: "May 4", heading: "Sintra" },
    reply: 'Renamed day 2026-05-04 in "Lisbon Getaway": "(auto-generated)" → "Sintra"',
    change: (t) => {
      t.itinerary.sections[S.day2]!.heading = "Sintra";
    },
    reads: [[`📅 Mon May 4`, `📅 Mon May 4 — Sintra`]],
    fails: {
      args: { trip_key, day: "June 1", heading: "x" },
      reply:
        'Day reference out of range: june 1 is not in this trip\n\nTrip "Lisbon Getaway" runs 2026-05-03 to 2026-05-05 (3 days).\n\nNext steps:\n• Call wanderlog_get_trip with trip_key "lisbontripkey" (no day filter) to see the available dates, then retry with a valid day.',
    },
  },

  wanderlog_list_journal: {
    args: { trip_key },
    reply: '1 journal stop in "Lisbon Getaway":\n  1. Castle — 2026-05-03 10:00 — "Great views"',
    fails: missingTrip,
  },

  wanderlog_add_journal: {
    args: { trip_key, place: "Belem", text: "Windy", time: "14:30" },
    reply:
      'Added journal stop "Belem Tower" (2026-05-03) at Belem Tower in "Lisbon Getaway" (reused a place already in your trip).',
    change: (t) => {
      t.itinerary.journal!.stops!.push({
        id,
        type: "confirmed",
        title: "Belem Tower",
        dateTime: "2026-05-03T14:30+01:00",
        place: place("Belem Tower"),
        media: [],
        text: text("Windy"),
      });
    },
    also: {
      tool: "wanderlog_list_journal",
      reply:
        '2 journal stops in "Lisbon Getaway":\n  1. Castle — 2026-05-03 10:00 — "Great views"\n  2. Belem Tower — 2026-05-03 14:30 — "Windy"',
    },
    fails: {
      args: { trip_key, place: "Time Out Market" },
      reply:
        '"Time Out Market" isn\'t a place in "Lisbon Getaway" yet. Add it to the trip first with wanderlog_add_place and then journal it, or re-call wanderlog_add_journal with allow_new_place: true to add it as a new (unplanned) journal place.',
    },
  },

  wanderlog_edit_journal: {
    args: {
      trip_key,
      title: "castle",
      new_title: "São Jorge",
      new_text: "Peacocks!",
      new_time: "11:15",
      new_summary: "A fine week",
    },
    reply:
      'Updated stop Castle — 2026-05-03 10:00 — "Great views" in "Lisbon Getaway": title → "São Jorge", text, when → 2026-05-03 11:15, journal summary.',
    change: (t) => {
      Object.assign(t.itinerary.journal!.stops![0]!, {
        title: "São Jorge",
        text: text("Peacocks!"),
        dateTime: "2026-05-03T11:15+01:00",
      });
      t.itinerary.journal!.summary = "A fine week";
    },
    also: {
      tool: "wanderlog_list_journal",
      reply:
        '1 journal stop in "Lisbon Getaway":\n  1. São Jorge — 2026-05-03 11:15 — "Peacocks!"\n\nJournal summary: "A fine week"',
    },
    fails: {
      args: { trip_key, title: "Louvre", new_text: "x" },
      reply: "Journal stop 'Louvre' not found",
    },
  },

  wanderlog_remove_journal: {
    args: { trip_key, title: "castle" },
    reply: 'Removed journal stop Castle — 2026-05-03 10:00 — "Great views" from "Lisbon Getaway".',
    change: (t) => {
      t.itinerary.journal!.stops = [];
    },
    also: {
      tool: "wanderlog_list_journal",
      reply: '"Lisbon Getaway" has no journal stops yet. Add one with wanderlog_add_journal.',
    },
    fails: {
      args: { trip_key, title: "castle", date: "2026-05-04" },
      reply: "Journal stop 'castle' not found",
    },
  },

  wanderlog_add_section: {
    args: { trip_key, heading: "Nightlife", after_section: "Food" },
    reply: 'Added section "Nightlife" after "Food" in "Lisbon Getaway".',
    change: (t) => {
      t.itinerary.sections.splice(
        S.food + 1,
        0,
        newSection("normal", "Nightlife", "map-marker", "#3498db", []),
      );
    },
    reads: [],
    fails: {
      args: { trip_key, heading: "food" },
      reply:
        'A section named "food" already exists in trip "Lisbon Getaway". Choose a unique heading so future mutations can target it safely.',
    },
  },

  wanderlog_update_section: {
    args: { trip_key, section: "food", heading: "Eat" },
    reply: 'Renamed section "Food" → "Eat" in "Lisbon Getaway".',
    change: (t) => {
      t.itinerary.sections[S.food]!.heading = "Eat";
    },
    reads: [],
    fails: {
      args: { trip_key, section: "Places to visit", heading: "x" },
      reply:
        'The "Places to visit" section cannot be renamed — it is the trip\'s default place list. Use wanderlog_get_trip to see your custom sections.',
    },
  },

  wanderlog_delete_section: {
    args: { trip_key, section: "Sights" },
    reply: 'Deleted section "Sights" from "Lisbon Getaway".',
    change: (t) => void t.itinerary.sections.splice(S.sights, 1),
    reads: [],
    fails: {
      args: { trip_key, section: "Flights" },
      reply: 'The "Flights" section is a default or system section and cannot be deleted.',
    },
  },

  wanderlog_move_place: {
    args: { trip_key, place_ref: "Belem Tower", target_section: "Food" },
    reply:
      'Moved Belem Tower from day 2026-05-03 to section "Food" at place position 1 in "Lisbon Getaway".',
    change: (t) => void blocks(t, S.food).push(...blocks(t, S.day1).splice(0, 1)),
    reads: [
      [BELEM, ""],
      [
        AQUARIUM,
        `${AQUARIUM}\n\n📌 Food\n  • 14:00–15:00 Belem Tower · Belem Tower Street, Lisbon · 📝 Buy tickets online`,
      ],
    ],
    fails: {
      args: { trip_key, place_ref: "Belem Tower" },
      reply: "Provide exactly one section/day target.",
    },
  },

  wanderlog_reorder_places: {
    args: { trip_key, place_ref: "Aquarium", section: "Places to visit", position: 1 },
    reply: 'Placed Aquarium at position 1 in section "Places to visit" of "Lisbon Getaway".',
    change: (t) => void blocks(t, S.places).reverse(),
    reads: [[`${CASTLE}\n${AQUARIUM}`, `${AQUARIUM}\n${CASTLE}`]],
    fails: {
      args: { trip_key, place_ref: "Aquarium", section: "Places to visit", position: 3 },
      reply: "Place position must be an integer from 1 to 2; received 3.",
    },
  },

  wanderlog_reorder_sections: {
    // The "Notes" section counts as the first custom list.
    args: { trip_key, section: "Sights", position: 2 },
    reply: 'Placed custom section "Sights" at position 2 in "Lisbon Getaway".',
    change: (t) => {
      const list = t.itinerary.sections;
      list.splice(S.food, 0, ...list.splice(S.sights, 1));
    },
    reads: [],
    fails: {
      args: { trip_key, section: "Hotels and lodging", position: 1 },
      reply:
        'Section "Hotels and lodging" is not a custom list and cannot be reordered with this tool.',
    },
  },

  wanderlog_sort_day: {
    args: { trip_key, day: "day 1" },
    reply: 'Sorted day 2026-05-03 in "Lisbon Getaway" into chronological order (2 moves).',
    change: (t) => {
      // Only the timed stops swap; the note and checklist keep their slots.
      const list = blocks(t, S.day1);
      [list[0], list[2]] = [list[2]!, list[0]!];
    },
    reads: [[`${BELEM}${TRAM}${MONASTERY}`, `${MONASTERY}${TRAM}${BELEM}`]],
    fails: {
      args: { trip_key, day: "someday" },
      reply:
        'Could not understand day reference "someday"\n\nTry a format like "day 2", "May 4", or "2026-05-04".',
    },
  },

  wanderlog_add_transit: {
    args: {
      trip_key,
      type: "train",
      carrier: "CP",
      from: "Santa Apolonia",
      to: "Campanha",
      depart_date: "2026-05-04",
      depart_time: "08:00",
      arrive_date: "2026-05-04",
      arrive_time: "11:00",
      confirmation_number: "ABC123",
      notes: "Coach 4",
    },
    reply:
      'Added train CP to "Lisbon Getaway" · Santa Apolonia Station → Porto Campanha · 2026-05-04 08:00.',
    change: (t) => {
      t.itinerary.sections.push(
        newSection("transit", "Transit", "subway", "#17b978", [
          {
            id,
            type: "train",
            carrier: "CP",
            depart: { place: found("Santa Apolonia Station"), date: "2026-05-04", time: "08:00" },
            arrive: { place: found("Porto Campanha"), date: "2026-05-04", time: "11:00" },
            addedBy,
            text: text("Coach 4\n"),
            attachments: [],
            confirmationNumber: "ABC123",
          } as Block,
        ]),
      );
    },
    reads: [
      [
        END,
        `${END}\n\n🚆 Transit\n  • 🚆 CP · Santa Apolonia Station → Porto Campanha · 2026-05-04 08:00 → 2026-05-04 11:00 · conf. ABC123 · 📝 Coach 4`,
      ],
    ],
    fails: {
      args: {
        trip_key,
        type: "bus",
        carrier: "x",
        from: "Santa Apolonia",
        to: "Campanha",
        depart_date: "2026-05-04",
        depart_time: "11:00",
        arrive_date: "2026-05-04",
        arrive_time: "08:00",
      },
      reply: "arrive (2026-05-04 08:00) must be on or after depart (2026-05-04 11:00).",
    },
  },

  wanderlog_add_car_rental: {
    args: {
      trip_key,
      pickup_location: "Airport Rentals",
      pickup_date: "2026-05-03",
      pickup_time: "09:00",
      dropoff_location: "Airport Rentals",
      dropoff_date: "2026-05-05",
      dropoff_time: "18:00",
    },
    reply:
      'Added rental car to "Lisbon Getaway" · pick-up Lisbon Airport Rentals 2026-05-03 09:00 → drop-off Lisbon Airport Rentals 2026-05-05 18:00.',
    change: (t) => {
      const at = found("Lisbon Airport Rentals");
      t.itinerary.sections.push(
        newSection("rentalCars", "Rental cars", "car", "#38a4a6", [
          {
            id,
            type: "rentalCar",
            addedBy,
            pickUp: { date: "2026-05-03", time: "09:00", place: at },
            dropOff: { date: "2026-05-05", time: "18:00", place: at },
            text: blank,
            attachments: [],
          } as Block,
        ]),
      );
    },
    reads: [
      [
        END,
        `${END}\n\n🚗 Rental cars\n  • 🚗 pick-up Lisbon Airport Rentals 2026-05-03 09:00 · drop-off Lisbon Airport Rentals 2026-05-05 18:00`,
      ],
    ],
    fails: {
      args: {
        trip_key,
        pickup_location: "zzz",
        pickup_date: "2026-05-03",
        pickup_time: "09:00",
        dropoff_location: "Airport Rentals",
        dropoff_date: "2026-05-05",
        dropoff_time: "18:00",
      },
      reply:
        'No place found matching "zzz" near Lisbon Getaway\n\nTry a more specific name or check the spelling.',
    },
  },

  wanderlog_add_flight: {
    args: {
      trip_key,
      airline: "tp",
      flight_number: "TP 201",
      depart_airport: "lis",
      depart_date: "2026-05-05",
      depart_time: "10:00",
      arrive_airport: "ewr",
      arrive_date: "2026-05-05",
      arrive_time: "13:00",
    },
    reply:
      'Added flight TP 201 to "Lisbon Getaway" · LIS → EWR · 2026-05-05 10:00 → 2026-05-05 13:00.',
    change: (t) => {
      blocks(t, S.flights).push({
        id,
        type: "flight",
        flightInfo: { airline: { iata: "TP", name: "TAP" }, number: 201 },
        depart: { date: "2026-05-05", time: "10:00", airport: { iata: "LIS" } },
        arrive: { date: "2026-05-05", time: "13:00", airport: { iata: "EWR" } },
        addedBy,
        text: blank,
        attachments: [],
      } as Block);
    },
    reads: [
      [FLIGHT, `${FLIGHT}\n  • ✈ TP 201 · ? (LIS) → ? (EWR) · 2026-05-05 10:00 → 2026-05-05 13:00`],
    ],
    fails: {
      args: {
        trip_key,
        airline: "UA",
        flight_number: "TP201",
        depart_airport: "LIS",
        depart_date: "2026-05-05",
        depart_time: "10:00",
        arrive_airport: "EWR",
        arrive_date: "2026-05-05",
        arrive_time: "13:00",
      },
      reply: 'flight_number "TP201" has airline code TP, but airline is UA.',
    },
  },

  wanderlog_edit_flight: {
    args: {
      trip_key,
      flight: "TP202",
      depart_time: "09:30",
      confirmation_number: "XYZ789",
      notes: "Seat 3A",
    },
    reply:
      'Updated flight in "Lisbon Getaway" · TP 202 EWR → LIS 2026-05-03 09:30 → 2026-05-03 20:00 · conf. XYZ789.',
    change: (t) => {
      const flight = block(t, S.flights, 0);
      flight.depart.time = "09:30";
      flight.confirmationNumber = "XYZ789";
      flight.text = text("Seat 3A\n");
    },
    reads: [
      [
        FLIGHT,
        `  • ✈ TP 202 · ? (EWR) → ? (LIS) · 2026-05-03 09:30 → 2026-05-03 20:00 · conf. XYZ789 · 📝 Seat 3A`,
      ],
    ],
    fails: {
      args: { trip_key, flight: "UA1", depart_time: "10:00" },
      reply:
        "No flight matching \"UA1\" found in \"Lisbon Getaway\"\n\nRefer to the flight by code ('UA3553'), route ('EWR-YYZ'), or ordinal ('1st flight').\n\nNext steps:\n• Call wanderlog_get_trip with trip_key \"lisbontripkey\" to see the trip's flights.",
    },
  },
};

/** Fixture data every case runs against. */
export function seed(world: World): void {
  const { fake } = world;
  fake.places = CATALOG;
  fake.geos = [LISBON];
  const guide = { ...lisbonTrip(), title: "Three days in Lisbon" };
  fake.guideContent.set("guidekey", guide);
  fake.guides.set(LISBON.id, {
    geo: LISBON,
    guides: [
      {
        id: 1,
        keyType: "view",
        key: "guidekey",
        type: "guide",
        title: "Three days in Lisbon",
        user: { id: 1, username: "ana", name: "Ana" },
        placeCount: 12,
        viewCount: 34,
      },
    ],
  });
  fake.lodgingPages = [
    {
      isComplete: true,
      offers: [
        {
          lodging: {
            id: { type: "expedia", lodgingId: "a1" },
            name: "Avenida Palace",
            rating: { source: "expedia", value: 9.1 },
            ratingCount: 200,
            location: { latitude: 38.71, longitude: -9.14 },
            amenities: [{ name: "wifi", category: null }],
            hotelClass: 4,
          },
          priceRate: {
            amount: 120,
            currencyCode: "EUR",
            site: "expedia",
            bookingUrl: "https://book.example/avenida",
            hasFreeCancellation: true,
          },
        },
      ],
    },
  ];
}
