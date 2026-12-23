import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { ShareDBPool, type ShareDBClient } from "../../src/transport/sharedb.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

describe("ShareDBClient (live)", () => {
  let session: LiveSession | undefined;
  let tripKey: string;
  let client: ShareDBClient;

  beforeAll(async () => {
    session = await openLiveSession();
    tripKey = await session.createTrip({
      label: "sharedb",
      destination: "Lisbon",
      start: "2099-05-01",
      end: "2099-05-02",
    });
  });

  afterEach(() => {
    must(session).ctx.pool.evict(tripKey);
  });

  afterAll(async () => {
    await session?.close();
  });

  it("subscribes and receives a valid snapshot of the trip", async () => {
    client = must(session).ctx.pool.get(tripKey);
    const snapshot = await client.subscribe();

    expect(snapshot.key).toBe(tripKey);
    expect(snapshot.title).toMatch(/^MCP test - .+ sharedb$/);
    expect(client.version).toBeGreaterThanOrEqual(1);
    expect(snapshot.itinerary.sections.length).toBeGreaterThan(0);
    expect(client.isSubscribed).toBe(true);
  });

  it("reuses the snapshot on repeat subscribe calls", async () => {
    client = must(session).ctx.pool.get(tripKey);
    const a = await client.subscribe();
    const b = await client.subscribe();
    expect(b).toBe(a);
  });

  it("submit throws cleanly when called before subscribe", async () => {
    client = must(session).ctx.pool.get(tripKey);
    await client.connect();
    await expect(client.submit([{ p: ["title"], r: "noop" }])).rejects.toThrow(/subscrib/i);
  });

  it("submit rejects an empty op array", async () => {
    client = must(session).ctx.pool.get(tripKey);
    await client.subscribe();
    await expect(client.submit([])).rejects.toThrow(/empty/i);
  });
});

// Offline: the pool connects nothing until asked to
describe("ShareDBPool", () => {
  it("returns the same client for the same trip key", () => {
    const pool = new ShareDBPool(loadConfig());
    expect(pool.get("trip1")).toBe(pool.get("trip1"));
    pool.closeAll();
  });

  it("returns different clients for different trip keys", () => {
    const pool = new ShareDBPool(loadConfig());
    expect(pool.get("trip1")).not.toBe(pool.get("trip2"));
    pool.closeAll();
  });
});
