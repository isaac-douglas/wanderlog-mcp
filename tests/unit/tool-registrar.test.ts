import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AppContext } from "../../src/context.ts";
import { toolRegistrar } from "../../src/server.ts";
import { textResult } from "../../src/tools/tool-result.ts";

// The @ts-expect-error lines are checked by `npm run typecheck`, not by vitest.
describe("toolRegistrar", () => {
  it("rejects handler args that do not match the schema at compile time", () => {
    const tool = toolRegistrar(new McpServer({ name: "t", version: "0" }), {} as AppContext);
    const config = { title: "t", description: "d", inputSchema: { key: z.string() } };
    const done = () => Promise.resolve(textResult(""));

    expect(() => {
      tool("matching", config, (_ctx, _args: { key: string }) => done());
      // @ts-expect-error an optional arg the schema lacks
      tool("extra", config, (_ctx, _args: { key: string; bogus?: string }) => done());
      // @ts-expect-error a schema arg with the wrong type
      tool("mistyped", config, (_ctx, _args: { key: number }) => done());
    }).not.toThrow();
  });
});
