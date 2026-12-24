import { KEY } from "../support/trips.ts";
import { failed, ok, toolWorld } from "../support/tool-world.ts";
import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import {
  WanderlogAuthError,
  WanderlogError,
  WanderlogNetworkError,
  WanderlogNotFoundError,
} from "../../src/errors.ts";
import { deleteTrip } from "../../src/tools/delete-trip.ts";
import type { TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";

interface Calls {
  deletedKey?: string;
  invalidatedKey?: string;
  evictedKey?: string;
}

function makeFakeContext(
  title: string,
  opts: {
    deleteThrows?: Error;
    readThrows?: Error | undefined;
    ownerId?: unknown;
    userId?: number | undefined;
  } = {},
): { ctx: AppContext; calls: Calls } {
  const calls: Calls = {};
  const trip = {
    id: 1,
    key: "abc",
    title,
    userId: "ownerId" in opts ? opts.ownerId : 42,
    itinerary: { sections: [] },
  } as unknown as TripPlan;
  const ctx = {
    userId: "userId" in opts ? opts.userId : 42,
    rest: {
      getTrip: () =>
        opts.readThrows ? Promise.reject(opts.readThrows) : Promise.resolve(structuredClone(trip)),
      deleteTrip(tripKey: string) {
        if (opts.deleteThrows) return Promise.reject(opts.deleteThrows);
        calls.deletedKey = tripKey;
        return Promise.resolve();
      },
    },
    pool: {
      evict: (tripKey: string) => {
        calls.evictedKey = tripKey;
        return true;
      },
    },
    tripCache: {
      get: () => Promise.resolve(structuredClone(trip)),
      invalidate: (tripKey: string) => {
        calls.invalidatedKey = tripKey;
      },
    },
  } as unknown as AppContext;
  return { ctx, calls };
}

describe("deleteTrip", () => {
  it("refuses to delete when confirm_title doesn't match", async () => {
    const { ctx, calls } = makeFakeContext("Iceland 2027");
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "Iceland 2026" });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toContain("does not match");
    expect(must(result.content[0]).text).toContain("Iceland 2027");
    expect(calls).toEqual({});
  });

  it("deletes the trip, invalidates the cache and evicts the socket", async () => {
    const { ctx, calls } = makeFakeContext("Iceland 2027");
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "Iceland 2027" });
    expect(result.isError).toBeUndefined();
    expect(must(result.content[0]).text).toContain('Deleted trip "Iceland 2027"');
    expect(calls).toEqual({ deletedKey: "abc", invalidatedKey: "abc", evictedKey: "abc" });
  });

  const dropped = { invalidatedKey: "abc", evictedKey: "abc" };

  it.each([
    ["the reply is lost", new WanderlogNetworkError("lost")],
    ["Wanderlog has a server error", new WanderlogError("503", "upstream_error")],
    ["the reply cannot be read", new WanderlogError("html", "parse_error")],
    ["something else is thrown", new Error("boom")],
  ])("drops the cached trip and socket when %s, as it may be gone", async (_case, error) => {
    const { ctx, calls } = makeFakeContext("Iceland 2027", { deleteThrows: error });
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "Iceland 2027" });
    expect(result.isError).toBe(true);
    expect(calls).toEqual(dropped);
  });

  it.each([
    ["the sign-in has expired", new WanderlogAuthError()],
    ["it is rate limited", new WanderlogError("429", "rate_limited")],
    ["it was cancelled before being sent", new WanderlogError("cancelled", "cancelled")],
  ])("leaves the cache and socket alone when %s", async (_case, error) => {
    const { ctx, calls } = makeFakeContext("Iceland 2027", { deleteThrows: error });
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "Iceland 2027" });
    expect(result.isError).toBe(true);
    expect(calls).toEqual({});
  });

  it.each([
    ["the trip is still there", undefined, {}],
    ["whether it is there cannot be read", new WanderlogNetworkError("lost"), {}],
    ["the trip is gone", new WanderlogNotFoundError("Trip", "abc"), dropped],
  ])("after a refusal, drops the cached trip only if it is gone: %s", async (_c, gone, left) => {
    const { ctx, calls } = makeFakeContext("Iceland 2027", {
      deleteThrows: new WanderlogError("Wanderlog refused to delete trip 'abc'", "refused"),
      readThrows: gone,
    });
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "Iceland 2027" });
    expect(must(result.content[0]).text).toContain("refused to delete");
    expect(calls).toEqual(left);
  });

  it("refuses a trip someone else owns, before anything else and without sending", async () => {
    const { ctx, calls } = makeFakeContext("Iceland 2027", { ownerId: 7, userId: 42 });
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "wrong" });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toBe(
      'Nothing was deleted: you do not own "Iceland 2027". For anyone but the owner, Wanderlog\'s delete request removes them from the trip instead of deleting it, so it was not sent.\n\nOnly the owner can delete this trip. To leave it, use "Leave trip" on wanderlog.com.',
    );
    expect(calls).toEqual({});
  });

  it.each([
    ["the trip names no owner", undefined],
    ["the owner is null", null],
    ["the owner's id is not a number", "42"],
  ])("sends nothing when %s", async (_case, ownerId) => {
    const { ctx, calls } = makeFakeContext("Iceland 2027", { ownerId });
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "Iceland 2027" });
    expect(result.isError).toBe(true);
    expect(must(result.content[0]).text).toBe(
      'Nothing was deleted: could not confirm that you own "Iceland 2027".\n\nIf it is yours, delete it on wanderlog.com.',
    );
    expect(calls).toEqual({});
  });

  it("sends nothing when it cannot tell who is signed in", async () => {
    const { ctx, calls } = makeFakeContext("Iceland 2027", { userId: undefined });
    const result = await deleteTrip(ctx, { trip_key: "abc", confirm_title: "Iceland 2027" });
    expect(result.isError).toBe(true);
    expect(calls).toEqual({});
  });
});

describe("deleteTrip through the server", () => {
  const remove = (w: Awaited<ReturnType<typeof toolWorld>>, args: Record<string, unknown> = {}) =>
    w.call("wanderlog_delete_trip", {
      trip_key: KEY,
      confirm_title: "Lisbon Getaway",
      ...args,
    });

  it("deletes the trip and drops its live connection", async () => {
    const w = await toolWorld();

    expect(await remove(w)).toEqual(
      ok(
        'Deleted trip "Lisbon Getaway" (key lisbontripkey). This server cannot undo it; wanderlog.com may keep it recoverable for a limited time.',
      ),
    );
    expect(w.fake.deletedTrips).toEqual([KEY]);
    expect(w.ctx.pool.has(KEY)).toBe(false);
  });

  it("tells the model the exact title to confirm with", async () => {
    const w = await toolWorld();

    expect(await remove(w, { confirm_title: "lisbon getaway" })).toEqual(
      failed(
        'confirm_title does not match the trip\'s current title.\n\nThe trip is titled "Lisbon Getaway". Pass that exact string as confirm_title to proceed.',
      ),
    );
    expect(w.fake.deletedTrips).toEqual([]);
  });

  it.each(["trip_key", "confirm_title"])("refuses an empty %s", async (field) => {
    const w = await toolWorld();
    const result = await remove(w, { [field]: "" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Input validation error");
  });
});
