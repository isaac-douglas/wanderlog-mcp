// What an agent is told about each tool: every parameter's constraints, and the rules it must follow.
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
  /** Sentences of the description an agent has to act on. */
  rules: string[];
  required: string[];
  params: Record<string, [rules: object, says: string]>;
}

const DEFINITIONS: Definition[] = [
  {
    tool: "search_hotels",
    rules: [
      "Specify exactly one of destination or geo_id",
      "re-call with one of those geo_ids",
      "Use response_format='detailed'",
    ],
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
    rules: [
      "Within one day or list give exactly one of them",
      "place, note, checklist or reservation",
      "can be reordered there but not moved out",
    ],
    required: ["trip_key", "block"],
    params: {
      trip_key: [name, "containing the item"],
      block: [name, "piece of a note's text"],
      position: [positive1, "notes and checklists included"],
      before: [name, "right before this item"],
      after: [name, "right after this item"],
      target_day: [name, "Move to this day"],
      target_section: [name, "Move to this undated list"],
    },
  },
  {
    tool: "update_trip_dates",
    rules: ["refuses by default", "Pass force: true to override"],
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
    rules: ["must identify exactly one section", "must not duplicate another undated section"],
    required: ["trip_key", "section"],
    params: {
      trip_key: [name, "section to update"],
      section: [name, "by its current heading"],
      heading: [text, 'Pass "" (empty string)'],
      note: [text, '"" clears it'],
    },
  },
  {
    tool: "move_place",
    rules: ["position counts places only", "like wanderlog_move_block", "omitted: last"],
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
    rules: ["created empty (no places yet)", "Returns the new trip key"],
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
    rules: ["must be unique among undated sections", "rejected without making a change"],
    required: ["trip_key"],
    params: {
      trip_key: [name, "add the section to"],
      heading: [text, "Omit for an untitled section"],
      after_section: [text, "Omit to append at the end"],
    },
  },
  {
    tool: "search_places",
    rules: ["not global", "call again with detailed format to get place_ids"],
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
    rules: ["Only blocks that have a start time move", "keep their exact positions"],
    required: ["trip_key", "day"],
    params: {
      trip_key: [name, "day to sort"],
      day: [name, "Itinerary day to sort"],
    },
  },
  {
    tool: "reorder_sections",
    rules: ["are not reorder targets", "Duplicate section headings are rejected"],
    required: ["trip_key", "section", "position"],
    params: {
      trip_key: [name, "list to reorder"],
      section: [name, "Unique heading"],
      position: [positive, "among custom lists only"],
    },
  },
  {
    tool: "search_guides",
    rules: [
      "Specify exactly one of destination or geo_id",
      "Pass the returned guide_key to wanderlog_get_guide",
    ],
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
    rules: ["are permanently removed", "are protected and cannot be removed"],
    required: ["trip_key", "section"],
    params: {
      trip_key: [name, "delete the section from"],
      section: [name, "by its heading"],
    },
  },
  {
    tool: "reorder_places",
    rules: ["Provide exactly one of section and day", "1-based among place blocks"],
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
    rules: ["Pass an empty string"],
    required: ["trip_key", "day"],
    params: {
      trip_key: [name, "day to rename"],
      day: [name, "Which day to rename"],
      heading: [text, "auto-generated default"],
      note: [text, '"" clears it'],
    },
  },
  {
    tool: "get_guide",
    rules: [
      "Pass the guide_key from a wanderlog_search_guides response",
      "use wanderlog_get_trip instead",
    ],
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

  it.each(DEFINITIONS)("$tool", ({ tool, rules, required, params }) => {
    const published = must(tools.find((candidate) => candidate.name === `wanderlog_${tool}`));

    const description = must(published.description);
    expect(description).toBe(description.trim());
    const unwrapped = description.replace(/\s+/g, " ");
    for (const rule of rules) expect(unwrapped).toContain(rule);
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

describe("search_guides response_format", () => {
  it("says which fields each format returns", async () => {
    const { searchGuidesInputSchema, projectGuide } =
      await import("../../src/tools/search-guides.ts");
    const guide = { key: "k", title: "t", user: { username: "u" } } as never;
    const fields = (format: "concise" | "detailed") => Object.keys(projectGuide(guide, format));
    const described = searchGuidesInputSchema.response_format.description;
    const [concise, detailed] = String(described).split("'detailed' adds ");

    for (const field of fields("concise")) expect(concise).toContain(field);
    for (const field of fields("detailed").filter((f) => !fields("concise").includes(f))) {
      expect(detailed).toContain(field);
    }
  });
});
