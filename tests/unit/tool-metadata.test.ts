// What a client shows its user and decides by, for every tool: not the wording, but that it is there
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

const hints = (destructiveHint: boolean, idempotentHint: boolean) => ({
  readOnlyHint: false,
  destructiveHint,
  idempotentHint,
  openWorldHint: false,
});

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

  it("hints that deleting is destructive, and what else is safe to repeat", () => {
    const annotated = tools.filter((tool) => tool.annotations);

    expect(
      Object.fromEntries(annotated.map((tool) => [tool.name, tool.annotations])),
    ).toStrictEqual({
      wanderlog_delete_trip: hints(true, true),
      wanderlog_delete_section: hints(true, true),
      wanderlog_add_section: hints(false, false),
      wanderlog_add_flight: hints(false, false),
      wanderlog_update_section: hints(false, true),
      wanderlog_move_place: hints(false, true),
      wanderlog_reorder_places: hints(false, true),
      wanderlog_reorder_sections: hints(false, true),
      wanderlog_sort_day: hints(false, true),
      wanderlog_edit_flight: hints(false, true),
    });
  });

  it("names itself, and instructs only with tools that exist", () => {
    expect(client.getServerVersion()?.name).toBe("wanderlog-mcp");

    const mentioned = client.getInstructions()?.match(/wanderlog_[a-z_]+/g) ?? [];
    expect(mentioned).toContain("wanderlog_add_place");
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(mentioned));
  });
});
