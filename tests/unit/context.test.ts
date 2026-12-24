import { afterEach, describe, expect, it, vi } from "vitest";
import { createContext, createUnconfiguredContext } from "../../src/context.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.ts";

describe("createUnconfiguredContext", () => {
  it("carries the problem, and nothing that could reach Wanderlog", () => {
    const ctx = createUnconfiguredContext("no cookie");

    expect(ctx.setupProblem).toBe("no cookie");
    expect(ctx.authenticated).toBe(false);
    expect(ctx.config).toEqual({ cookieHeader: "", baseUrl: "", wsBaseUrl: "", userAgent: "" });
  });
});

describe("createContext", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("wires one configured session, not yet authenticated", async () => {
    const fake = await FakeWanderlog.start();
    fake.addTrip(queenstownTrip);
    vi.stubEnv("WANDERLOG_COOKIE", SESSION_SECRET);
    vi.stubEnv("WANDERLOG_BASE_URL", fake.baseUrl);
    vi.stubEnv("WANDERLOG_WS_BASE_URL", fake.wsBaseUrl);

    const ctx = createContext();
    try {
      expect(ctx.authenticated).toBe(false);
      expect(ctx.userId).toBeUndefined();
      expect(ctx.config.cookieHeader).toBe(`connect.sid=${SESSION_SECRET}`);
      await expect(ctx.rest.getUser()).resolves.toEqual(fake.user);
      // The cache subscribes through the context's own pool
      await expect(ctx.tripCache.get(queenstownTrip.key)).resolves.toEqual(queenstownTrip);
      expect(ctx.pool.has(queenstownTrip.key)).toBe(true);
      expect(fake.problems).toEqual([]);
    } finally {
      ctx.pool.closeAll();
      await fake.close();
    }
  });
});
