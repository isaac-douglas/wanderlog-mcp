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
    const config = {
      title: "t",
      description: "d",
      inputSchema: { key: z.string() },
      annotations: {},
    };
    const done = (...received: unknown[]) => Promise.resolve(textResult(String(received.length)));

    expect(() => {
      tool("matching", config, (ctx, args: { key: string }) => done(ctx, args));
      // @ts-expect-error an optional arg the schema lacks
      tool("extra", config, (ctx, args: { key: string; bogus?: string }) => done(ctx, args));
      // @ts-expect-error a schema arg with the wrong type
      tool("mistyped", config, (ctx, args: { key: number }) => done(ctx, args));
    }).not.toThrow();
  });
});
