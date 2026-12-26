import { setImmediate as tick } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, expect, vi } from "vitest";
import { createContext, type AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import { askForLogsAgain } from "../../src/transport/sharedb.ts";
import type { Geo, TripPlan } from "../../src/types.ts";
import { FakeWanderlog, SESSION_SECRET } from "./fake-wanderlog.js";
import type { Component } from "./json0-document.js";

export interface ToolResult {
  text: string;
  isError: boolean;
}

export interface World {
  /** Ends this world and checks it, for a test that starts many: else the test's end does. */
  close(): Promise<void>;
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
  /** For deliberately broken calls whose refusals are not what is under test. */
  expectAnyProblem(): void;
}

const open: ((knownBug: boolean) => Promise<void>)[] = [];
/** Failures that must not be mistaken for the failure an `it.fails` test expects. */
const leaks: string[] = [];

/** The timer as it was, for a stub that has to start a real one. */
export const realSetTimeout = globalThis.setTimeout;

/** The waits before another look at Wanderlog's copy of a trip, which may be lagging. */
export const LAG_WAITS_MS: readonly number[] = [250, 750];

export function skipLagWaits(): void {
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (fn: () => void, ms?: number, ...args: []) =>
      realSetTimeout(fn, LAG_WAITS_MS.includes(ms ?? 0) ? 0 : ms, ...args),
  );
}

// `it.fails` swallows anything thrown by the test or its afterEach, so for those tests the
// refusal and fault bookkeeping is skipped (it would only echo the bug, and would keep the
// test "failing" after a fix); only the test body decides. Cookie leaks surface in afterAll.
afterEach(async ({ task }) => {
  await Promise.all(open.splice(0).map((close) => close(task.fails === true)));
  vi.restoreAllMocks();
});

afterAll(() => {
  expect(leaks.splice(0), "leaked the session cookie").toEqual([]);
});

const SECRET = "fake-session-secret";

const places = (trip: TripPlan) =>
  trip.itinerary.sections.flatMap((s) => s.blocks).filter((b) => b.type === "place").length;

/** Ids that appear twice among sections, blocks, checklist items, expenses or journal stops. */
function duplicateIds(trip: TripPlan): string[] {
  const { sections, budget, journal } = trip.itinerary;
  const blocks = sections.flatMap((section) => section.blocks);
  const groups: Record<string, unknown[]> = {
    section: sections,
    block: blocks,
    item: blocks.flatMap((block) => ("items" in block ? (block.items as unknown[]) : [])),
    expense: budget?.expenses ?? [],
    stop: journal?.stops ?? [],
  };
  return Object.entries(groups).flatMap(([kind, entries]) => {
    const ids = entries.map((entry) => (entry as { id: number }).id);
    return ids.filter((id, i) => ids.indexOf(id) !== i).map((id) => `${kind} ${String(id)}`);
  });
}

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
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}

export async function startWorld(
  ...trips: (TripPlan | { trip: TripPlan; geos?: Geo[]; friend?: boolean })[]
): Promise<World> {
  askForLogsAgain();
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
  let anything = false;
  const shut = async (knownBug: boolean) => {
    ctx.tripCache.clear();
    ctx.pool.closeAll();
    await client.close();
    await server.close();
    await fake.close();
    if (logged.some((line) => line.includes(SECRET))) leaks.push(...logged);
    if (knownBug || anything) return;
    const problems = [...fake.problems, ...logged.map((line) => `logged: ${line}`)];
    expect({
      undeclared: problems.filter((p) => !declared.some((pattern) => pattern.test(p))),
      neverHappened: declared.filter((pattern) => !problems.some((p) => pattern.test(p))),
      unusedFaults: fake.pendingFaults,
    }).toEqual({ undeclared: [], neverHappened: [], unusedFaults: [] });
  };
  open.push(shut);

  return {
    fake,
    ctx,
    client,
    async close() {
      const at = open.indexOf(shut);
      if (at < 0) return;
      open.splice(at, 1);
      await shut(false);
    },
    async call(tool, args = {}) {
      const result = await client.callTool({ name: tool, arguments: args });
      const content = result.content as { type: string; text: string }[];
      const text = content.map((part) => part.text).join("\n");
      if (text.includes(SECRET)) leaks.push(text);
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
      // The server moves placeCount by itself; whether live tells subscribers is unknown
      const trip = fake.trip(tripKey);
      const cached = await ctx.tripCache.get(tripKey);
      expect({ ...cached, placeCount: trip.placeCount }).toEqual(trip);
    },
    expectTrip(before, change) {
      const expected = structuredClone(before);
      change?.(expected);
      // As the server does, so each test need only describe the blocks
      expected.placeCount += places(expected) - places(before);
      expect(fake.trip(before.key)).toEqual(expected);
      expect(duplicateIds(fake.trip(before.key)), "ids must be unique").toEqual([]);
    },
    expectAnyProblem() {
      anything = true;
    },
    expectProblem(pattern) {
      declared.push(pattern);
    },
  };
}
