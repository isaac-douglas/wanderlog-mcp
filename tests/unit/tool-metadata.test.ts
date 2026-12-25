// What a client shows its user and decides by, for every tool: not the wording, but that it is there
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

const hints = (
  readOnlyHint: boolean,
  destructiveHint: boolean,
  idempotentHint: boolean,
  openWorldHint = false,
) => ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });

// Changes nothing on Wanderlog
const read = hints(true, false, true);
// Only adds, so a repeat adds another
const adds = hints(false, false, false);
// Overwrites, removes or rearranges, and a repeat finds nothing left to do
const changes = hints(false, true, true);
// As above, but a repeat with the same arguments can act on something else
const changesAgain = hints(false, true, false);

const EXPECTED = {
  wanderlog_list_trips: read,
  wanderlog_get_trip: read,
  wanderlog_get_trip_url: read,
  wanderlog_get_trip_forwarding_email: read,
  wanderlog_list_expenses: read,
  wanderlog_list_journal: read,
  // Open-ended results: Google's places and other people's published writing
  wanderlog_search_places: hints(true, false, true, true),
  wanderlog_search_guides: hints(true, false, true, true),
  wanderlog_get_guide: hints(true, false, true, true),
  // A search, but it stores the asked-for currency on the Wanderlog session
  wanderlog_search_hotels: hints(false, true, true, true),

  wanderlog_create_trip: adds,
  wanderlog_add_place: adds,
  wanderlog_add_hotel: adds,
  wanderlog_add_note: adds,
  wanderlog_add_checklist: adds,
  wanderlog_add_expense: adds,
  wanderlog_add_journal: adds,
  wanderlog_add_transit: adds,
  wanderlog_add_car_rental: adds,
  wanderlog_add_flight: adds,
  // A second call is refused: the heading now exists
  wanderlog_add_section: hints(false, false, true),

  wanderlog_delete_trip: changes,
  wanderlog_delete_section: changes,
  wanderlog_update_section: changes,
  // Changes no name or order, so the same reference finds the same place
  wanderlog_annotate_place: changes,
  // These act only on a single match, which is then gone or already as asked
  wanderlog_edit_expense: changes,
  wanderlog_edit_journal: changes,
  wanderlog_remove_expense: changes,
  wanderlog_remove_journal: changes,
  wanderlog_remove_note: changes,
  wanderlog_set_checklist_item: changes,
  wanderlog_update_trip_dates: changes,
  wanderlog_rename_day: changes,
  wanderlog_reorder_sections: changes,
  wanderlog_sort_day: changes,

  // "1st X" or a looser name match picks the next one once the first is gone or moved
  wanderlog_remove_place: changesAgain,
  wanderlog_move_block: changesAgain,
  wanderlog_move_place: changesAgain,
  wanderlog_reorder_places: changesAgain,
  wanderlog_edit_flight: changesAgain,
  // new_text can contain old_text, so a repeat edits it again
  wanderlog_edit_note: changesAgain,
};

describe("the server as a client sees it", () => {
  const client = new Client({ name: "metadata-test", version: "1.0.0" });
  const server = buildServer({} as AppContext);
  let tools: Awaited<ReturnType<Client["listTools"]>>["tools"];

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    ({ tools } = await client.listTools());
  });

  afterAll(async () => {
    await client.close();
    await server.close();
  });

  it("gives every tool a title of its own and a description", () => {
    for (const { name, title, description } of tools) {
      expect(title, name).toMatch(/^\S(.*\S)?$/);
      expect(description, name).toMatch(/\S/);
    }
    expect(new Set(tools.map((tool) => tool.title)).size).toBe(tools.length);
  });

  it("tells the client, for every tool, what is safe to run and to repeat", () => {
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]))).toStrictEqual(
      EXPECTED,
    );
  });

  it("names itself, and instructs only with tools that exist", () => {
    expect(client.getServerVersion()?.name).toBe("wanderlog-mcp");

    const mentioned = client.getInstructions()?.match(/wanderlog_[a-z_]+/g) ?? [];
    expect(mentioned).toContain("wanderlog_get_trip");
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(mentioned));
  });

  it("keeps its instructions short enough that no client cuts them", () => {
    const instructions = client.getInstructions() ?? "";

    // The shortest limit known: Claude Code's, before its 2.1.296
    expect(instructions.length).toBeLessThanOrEqual(2048);
    expect(instructions).not.toContain("Wanderdog");
  });

  it("says first what the tools are for, and how to recover from a change that failed", () => {
    const instructions = client.getInstructions() ?? "";

    expect(instructions).toMatch(/^Tools for the user's Wanderlog trips/);
    expect(instructions).toContain("Unless it says the change was not saved");
  });
});
