// What an agent is told about each tool: every parameter's rules, and the words it relies on.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import { createTripInputSchema } from "../../src/tools/create-trip.ts";
import { searchHotelsInputSchema } from "../../src/tools/search-hotels.ts";
import { updateTripDatesInputSchema } from "../../src/tools/update-trip-dates.ts";
import { must } from "../support/must.ts";

const name = { type: "string", minLength: 1 };
const text = { type: "string" };
const date = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const positive = { type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const positive1 = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const names = { type: "array", items: text };

interface Definition {
  tool: string;
  opens: string;
  closes: string;
  required: string[];
  params: Record<string, [rules: object, says: string]>;
}

const DEFINITIONS: Definition[] = [
  {
    tool: "search_hotels",
    opens: "Search Wanderlog's hotel aggregator",
    closes: "keep token usage low.",
    required: ["check_in", "check_out"],
    params: {
      destination: [name, "Free-text destination"],
      geo_id: [positive, "Explicit Wanderlog geo id"],
      check_in: [date, "Check-in date"],
      check_out: [date, "Must be after check_in"],
      adult_count: [
        { default: 2, type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        "Number of adults",
      ],
      room_count: [
        { default: 1, type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        "Number of rooms",
      ],
      children_ages: [
        { default: [], type: "array", items: { type: "integer", minimum: 0, maximum: 17 } },
        "pass each child's age",
      ],
      sort_by: [
        {
          default: "ratings",
          type: "string",
          enum: ["ratings", "price_low_to_high", "price_high_to_low", "deals"],
        },
        "Result ordering",
      ],
      limit: [
        { default: 10, type: "integer", minimum: 1, maximum: 50 },
        "Maximum number of offers",
      ],
      currency: [{ type: "string", minLength: 3, maxLength: 3 }, "ISO 4217 currency code"],
      price_range: [
        {
          type: "array",
          items: [
            { type: "number", minimum: 0 },
            { type: "number", minimum: 0 },
          ],
          additionalItems: false,
          minItems: 2,
          maxItems: 2,
        },
        "[min, max] nightly price",
      ],
      hotel_classes: [
        { type: "array", items: { type: "integer", minimum: 1, maximum: 5 } },
        "Star ratings to keep",
      ],
      min_guest_rating: [{ type: "number", minimum: 0, maximum: 10 }, "0-10 scale"],
      lodging_types: [names, "available_filters.lodging_types"],
      accommodation_types: [names, "available_filters.accommodation_types"],
      hotel_or_vacation_rental: [
        { type: "string", enum: ["hotel", "rental", "both"] },
        "hotels, vacation rentals, or both",
      ],
      amenities: [names, "available_filters.amenities"],
      min_beds_in_room: [positive1, "Minimum beds per room"],
      property_name: [text, "Substring match"],
      vacation_rental_amenities: [names, "Vacation-rental-specific amenities"],
      sources: [names, "Override the default vendor set"],
      response_format: [
        { default: "concise", type: "string", enum: ["concise", "detailed"] },
        "'concise' returns essential fields",
      ],
    },
  },
  {
    tool: "move_block",
    opens: "Moves an existing place or reservation block",
    closes: "for a more specific retry.",
    required: ["trip_key", "block"],
    params: {
      trip_key: [name, "containing the block"],
      block: [name, "Natural-language reference"],
      position: [positive1, "including notes and checklists"],
      before: [name, "Move immediately before"],
      after: [name, "Move immediately after"],
    },
  },
  {
    tool: "update_trip_dates",
    opens: "Changes the date range",
    closes: "per-day sections are added/removed.",
    required: ["trip_key", "start_date", "end_date"],
    params: {
      trip_key: [name, "The trip to update"],
      start_date: [date, "New first day"],
      end_date: [date, "Must be >= start_date"],
      force: [{ default: false, type: "boolean" }, "DEFAULT false"],
    },
  },
  {
    tool: "update_section",
    opens: "Renames the heading of a custom section",
    closes: "another undated section.",
    required: ["trip_key", "section", "heading"],
    params: {
      trip_key: [name, "section to update"],
      section: [name, "by its current heading"],
      heading: [text, 'Pass "" (empty string)'],
    },
  },
  {
    tool: "move_place",
    opens: "Moves an existing place to a custom/undated list",
    closes: "omitted means last.",
    required: ["trip_key", "place_ref"],
    params: {
      trip_key: [name, "place to move"],
      place_ref: [name, "Natural-language place reference"],
      target_section: [name, "Destination undated list heading"],
      target_day: [name, "Destination day"],
      position: [positive, "Omit to place it last"],
    },
  },
  {
    tool: "create_trip",
    opens: "Creates a new Wanderlog trip",
    closes: "subsequent tool calls.",
    required: ["destination", "start_date", "end_date"],
    params: {
      destination: [name, "City or region name"],
      start_date: [date, "First day of the trip"],
      end_date: [date, "Last day of the trip"],
      title: [text, "Optional custom title"],
      privacy: [
        { default: "private", type: "string", enum: ["private", "friends", "public"] },
        "'private' is the safe default",
      ],
    },
  },
  {
    tool: "add_section",
    opens: "Adds a new custom section",
    closes: "without making a change.",
    required: ["trip_key"],
    params: {
      trip_key: [name, "add the section to"],
      heading: [text, "Omit for an untitled section"],
      after_section: [text, "Omit to append at the end"],
    },
  },
  {
    tool: "search_places",
    opens: "Search for real-world places",
    closes: "for downstream actions.",
    required: ["trip_key", "query"],
    params: {
      trip_key: [name, "geographically biased"],
      query: [name, "What to search for"],
      response_format: [
        { default: "concise", type: "string", enum: ["concise", "detailed"] },
        "Google place_id",
      ],
    },
  },
  {
    tool: "sort_day",
    opens: "Puts the timed stops",
    closes: "already in order.",
    required: ["trip_key", "day"],
    params: {
      trip_key: [name, "day to sort"],
      day: [name, "Itinerary day to sort"],
    },
  },
  {
    tool: "reorder_sections",
    opens: "Moves one custom section/list",
    closes: "without making changes.",
    required: ["trip_key", "section", "position"],
    params: {
      trip_key: [name, "list to reorder"],
      section: [name, "Unique heading"],
      position: [positive, "among custom lists only"],
    },
  },
  {
    tool: "search_guides",
    opens: "Lists user-written Wanderlog travel guides",
    closes: "full content of one guide.",
    required: [],
    params: {
      destination: [name, "Free-text destination"],
      geo_id: [positive, "Explicit Wanderlog geo id"],
      response_format: [
        { default: "concise", type: "string", enum: ["concise", "detailed"] },
        "'concise' (default)",
      ],
    },
  },
  {
    tool: "delete_section",
    opens: "Deletes a custom section",
    closes: "without deleting either one.",
    required: ["trip_key", "section"],
    params: {
      trip_key: [name, "delete the section from"],
      section: [name, "by its heading"],
    },
  },
  {
    tool: "reorder_places",
    opens: "Moves one place to a new position",
    closes: "moves it to the end.",
    required: ["trip_key", "place_ref", "position"],
    params: {
      trip_key: [name, "list or day to reorder"],
      place_ref: [name, "Use an ordinal"],
      section: [name, "Provide exactly one of section and day"],
      day: [name, "Provide exactly one of section and day"],
      position: [positive, "among places"],
    },
  },
  {
    tool: "rename_day",
    opens: "Renames the heading/subheading",
    closes: "auto-generated heading.",
    required: ["trip_key", "day", "heading"],
    params: {
      trip_key: [name, "day to rename"],
      day: [name, "Which day to rename"],
      heading: [text, "auto-generated default"],
    },
  },
  {
    tool: "get_guide",
    opens: "Fetches the full content of a public Wanderlog guide",
    closes: "use wanderlog_get_trip instead.",
    required: ["guide_key"],
    params: {
      guide_key: [name, "Guide's viewKey"],
      day: [text, "Optional day filter"],
      response_format: [
        { default: "concise", type: "string", enum: ["concise", "detailed"] },
        "'detailed' adds addresses",
      ],
    },
  },
];

describe("tool definitions", () => {
  let tools: Awaited<ReturnType<Client["listTools"]>>["tools"];

  beforeAll(async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = buildServer({} as AppContext);
    const client = new Client({ name: "definitions", version: "1" });
    await server.connect(serverSide);
    await client.connect(clientSide);
    ({ tools } = await client.listTools());
    await client.close();
    await server.close();
  });

  it.each(DEFINITIONS)("$tool", ({ tool, opens, closes, required, params }) => {
    const published = must(tools.find((candidate) => candidate.name === `wanderlog_${tool}`));

    const description = must(published.description);
    expect(description.slice(0, opens.length)).toBe(opens);
    expect(description.slice(-closes.length)).toBe(closes);
    expect(published.inputSchema.required ?? []).toEqual(required);
    expect(published.inputSchema.properties).toEqual(
      Object.fromEntries(
        Object.entries(params).map(([param, [rules, says]]) => [
          param,
          { ...rules, description: expect.stringContaining(says) as string },
        ]),
      ),
    );
  });

  it.each<[string, z.ZodRawShape, string[]]>([
    ["create_trip", createTripInputSchema, ["start_date", "end_date"]],
    ["update_trip_dates", updateTripDatesInputSchema, ["start_date", "end_date"]],
    ["search_hotels", searchHotelsInputSchema, ["check_in", "check_out"]],
  ])("%s says how to write a date", (_tool, shape, fields) => {
    for (const field of fields) {
      const result = z
        .object(shape)
        .pick({ [field]: true })
        .safeParse({ [field]: "May 3" });

      expect(result.error?.issues.map((issue) => issue.message)).toEqual(["must be YYYY-MM-DD"]);
    }
  });
});

// Known bug (docs/findings.md): concise replies also carry blurb, like_count, url and edited_at
describe("search_guides response_format", () => {
  it.fails("does not say that concise leaves out what it returns", async () => {
    const { searchGuidesInputSchema } = await import("../../src/tools/search-guides.ts");

    expect(searchGuidesInputSchema.response_format.description).not.toMatch(
      /'detailed' adds blurb, like_count, edited_at/,
    );
  });
});
