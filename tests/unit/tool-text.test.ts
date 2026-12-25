// Sentences in tool descriptions that the code must bear out, or that must stay out
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import { must } from "../support/must.ts";

interface Listed {
  description: string;
  params: Record<string, string>;
}

const listed = new Map<string, Listed>();

beforeAll(async () => {
  const [server, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "text-test", version: "1" });
  await buildServer({} as AppContext).connect(server);
  await client.connect(clientSide);
  for (const tool of (await client.listTools()).tools) {
    const params = Object.entries(tool.inputSchema.properties ?? {}).map(([name, schema]) => [
      name,
      (schema as { description?: string }).description ?? "",
    ]);
    listed.set(tool.name, {
      description: must(tool.description).replace(/\s+/g, " "),
      params: Object.fromEntries(params) as Record<string, string>,
    });
  }
  await client.close();
});

const tool = (name: string) => must(listed.get(`wanderlog_${name}`));

describe("create_trip", () => {
  it("asks for no edits the user didn't", () => {
    expect(tool("create_trip").description).toContain("Add what the user asks for and no more.");
    expect(tool("create_trip").description).not.toMatch(/note after|ALL of these|good itinerary/i);
  });
});
