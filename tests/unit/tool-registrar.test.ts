import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AppContext } from "../../src/context.ts";
import { isBusy, writesSettled } from "../../src/lifecycle.ts";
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

  it.each([
    [false, false],
    [true, true],
  ])("with readOnlyHint %s, is done waiting during a call: %s", async (readOnlyHint, done) => {
    const server = new McpServer({ name: "t", version: "0" });
    const ctx = { authenticated: true, rest: { sessionExpired: false } } as unknown as AppContext;
    let finish!: () => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    toolRegistrar(server, ctx)(
      "probe",
      { title: "t", description: "d", inputSchema: {}, annotations: { readOnlyHint } },
      async () => {
        started();
        await new Promise<void>((resolve) => (finish = resolve));
        return textResult("ok");
      },
    );
    const client = new Client({ name: "t", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    const call = client.callTool({ name: "probe", arguments: {} });
    await running;

    let settled = false;
    void writesSettled().then(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(done);
    expect(isBusy(ctx)).toBe(true);

    finish();
    await call;
    await expect(writesSettled()).resolves.toBe(true);
    expect(isBusy(ctx)).toBe(false);
    await client.close();
  });
});
