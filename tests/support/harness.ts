import { setImmediate as tick } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, vi } from "vitest";
import { createContext, type AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import type { Geo, TripPlan } from "../../src/types.ts";
import { FakeWanderlog, SESSION_SECRET } from "./fake-wanderlog.js";
import type { Component } from "./json0-document.js";

export type ToolResult = { text: string; isError: boolean };

export type World = {
  fake: FakeWanderlog;
  ctx: AppContext;
  client: Client;
  call(tool: string, args?: Record<string, unknown>): Promise<ToolResult>;
  /** Another collaborator's edit; resolves once the server under test has received it. */
  remoteEdit(tripKey: string, ops: Component[], deliveries?: number): Promise<void>;
  /** Drops every socket; resolves once the server under test has noticed. */
  dropConnections(): Promise<void>;
  /** The server still holds a live snapshot, and it equals the authoritative one. */
  expectInSync(tripKey: string): Promise<void>;
  /** The whole authoritative trip equals `before` with exactly `change` made to it. */
  expectTrip(before: TripPlan, change?: (trip: TripPlan) => void): void;
  /**
   * Declares a refusal or unexpected request this test provokes. Teardown fails on any
   * undeclared one, on a declared one that never happened, and on unused injected faults.
   */
  expectProblem(pattern: RegExp): void;
};

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

/** Spins the event loop (no timers) until `done`, so socket traffic can arrive. */
export async function until(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (!done()) {
    if (performance.now() > deadline) throw new Error("condition never became true");
    await tick();
  }
}

function withEnv<T>(env: Record<string, string>, run: () => T): T {
  const before = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    return run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function startWorld(
  ...trips: (TripPlan | { trip: TripPlan; geos?: Geo[]; friend?: boolean })[]
): Promise<World> {
  const fake = await FakeWanderlog.start();
  for (const entry of trips) {
    if ("trip" in entry) fake.addTrip(entry.trip, entry);
    else fake.addTrip(entry);
  }

  const logged: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts) => void logged.push(parts.join(" ")));
  }

  const ctx = withEnv(
    {
      WANDERLOG_COOKIE: SESSION_SECRET,
      WANDERLOG_BASE_URL: fake.baseUrl,
      WANDERLOG_WS_BASE_URL: fake.wsBaseUrl,
    },
    createContext,
  );
  const server = buildServer(ctx);
  const client = new Client({ name: "e2e", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  const declared: RegExp[] = [];
  open.push(async () => {
    ctx.tripCache.clear();
    ctx.pool.closeAll();
    await client.close();
    await server.close();
    await fake.close();
    expect(logged.join("\n")).not.toContain("fake-session-secret");
    const problems = [...fake.problems, ...logged.map((line) => `logged: ${line}`)];
    expect({
      undeclared: problems.filter((p) => !declared.some((pattern) => pattern.test(p))),
      neverHappened: declared.filter((pattern) => !problems.some((p) => pattern.test(p))),
      unusedFaults: fake.pendingFaults,
    }).toEqual({ undeclared: [], neverHappened: [], unusedFaults: [] });
  });

  return {
    fake,
    ctx,
    client,
    async call(tool, args = {}) {
      const result = await client.callTool({ name: tool, arguments: args });
      const content = result.content as { type: string; text: string }[];
      const text = content.map((part) => part.text).join("\n");
      expect(text, "the session cookie must never reach the model").not.toContain(
        "fake-session-secret",
      );
      return { text, isError: result.isError === true };
    },
    async remoteEdit(tripKey, ops, deliveries) {
      fake.editAsOtherClient(tripKey, ops, deliveries);
      await fake.flush();
    },
    async dropConnections() {
      fake.dropConnections();
      await until(() => [...fake.trips.keys()].every((key) => !ctx.pool.has(key)));
    },
    async expectInSync(tripKey) {
      expect(ctx.pool.has(tripKey), "the cached snapshot was thrown away").toBe(true);
      const trip = fake.trip(tripKey);
      expect(await ctx.tripCache.get(tripKey)).toEqual(trip);
    },
    expectTrip(before, change) {
      const expected = structuredClone(before);
      change?.(expected);
      expect(fake.trip(before.key)).toEqual(expected);
    },
    expectProblem(pattern) {
      declared.push(pattern);
    },
  };
}
