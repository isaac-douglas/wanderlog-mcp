// The safety rules of the live tests, proven offline: they are all that stands between a wrong
// cookie or a stray key and someone's real trips.
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../../src/context.ts";
import {
  WanderlogAuthError,
  WanderlogError,
  WanderlogNetworkError,
  WanderlogNotFoundError,
} from "../../src/errors.ts";
import { addNote } from "../../src/tools/add-note.ts";
import type { TripPlan } from "../../src/types.ts";
import type { FakeWanderlog } from "../support/fake-wanderlog.ts";
import {
  assertCookieShape,
  assertTestAccount,
  isStaleTestTrip,
  newRunId,
  openLiveSession,
  removeRunTrips,
  removeStaleTrips,
  TITLE_PREFIX,
  withBackoff,
} from "../support/live.ts";
import { startSeededFake } from "../support/seeded-fake.ts";
import { shapeOf } from "../support/shape.ts";
import { must } from "../support/must.ts";

const ME = 4242;
const USER = { id: ME, username: "traveller" };
const NOW = Date.parse("2026-06-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function trip(key: string, title: string, extra: Partial<TripPlan> = {}): TripPlan {
  return {
    id: 1,
    key,
    title,
    userId: ME,
    privacy: "private",
    startDate: "2099-01-01",
    endDate: "2099-01-01",
    days: 1,
    placeCount: 0,
    schemaVersion: 2,
    createdAt: ago(2 * DAY),
    updatedAt: ago(2 * DAY),
    itinerary: {
      sections: [{ id: 1, type: "normal", mode: "placeList", heading: "", date: null, blocks: [] }],
    },
    ...extra,
  };
}

let fake: FakeWanderlog;

beforeEach(async () => {
  const seeded = await startSeededFake();
  fake = seeded.server;
  for (const [name, value] of Object.entries(seeded.env)) vi.stubEnv(name, value);
  vi.stubEnv("WANDERLOG_TEST_RUN_ID", "100.1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fake.close();
});

const newTrip = { label: "unit", destination: "Lisbon", start: "2099-01-01", end: "2099-01-02" };

describe("account guard", () => {
  const rest = (username: string) => ({ getUser: () => Promise.resolve({ id: ME, username }) });

  it("accepts only the expected username", async () => {
    await expect(assertTestAccount(rest("mcptest"), "mcptest")).resolves.toMatchObject({ id: ME });
    await expect(assertTestAccount(rest("MCPTest"), "mcptest")).rejects.toThrow("nothing was");
  });

  it("does not name the account it refused", async () => {
    const refusal = assertTestAccount(rest("jane.doe"), "mcptest");
    await expect(refusal).rejects.toThrow(/^(?!.*jane\.doe)/);
  });

  it("refuses when no username is expected, without asking the server", async () => {
    const getUser = vi.fn();
    await expect(assertTestAccount({ getUser }, undefined)).rejects.toThrow("not set");
    await expect(assertTestAccount({ getUser }, "")).rejects.toThrow("not set");
    expect(getUser).not.toHaveBeenCalled();
  });

  it("stops a session on the wrong account before anything but the user lookup", async () => {
    vi.stubEnv("WANDERLOG_TEST_USERNAME", "someone-else");
    await expect(openLiveSession()).rejects.toThrow("does not belong to the test account");
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /api/user"]);
  });

  it("rejects a missing or multi-line cookie without repeating it", () => {
    expect(() => {
      assertCookieShape(undefined);
    }).toThrow("not set");
    expect(() => {
      assertCookieShape("  ");
    }).toThrow("not set");
    expect(() => {
      assertCookieShape("s%3Aabc\ndef");
    }).toThrow(/^(?!.*abc)/);
    expect(() => {
      assertCookieShape("s%3Aabc.def\n");
    }).not.toThrow();
  });
});

describe("leftover cleanup", () => {
  const mine = `${TITLE_PREFIX}99.1 rest`;

  it.each<[string, { [K in keyof TripPlan]?: TripPlan[K] | undefined }, boolean]>([
    ["a leftover over a day old", {}, true],
    ["one a second over a day old", { createdAt: ago(DAY + 1000) }, true],
    ["one exactly a day old", { createdAt: ago(DAY) }, false],
    ["a run still in progress", { createdAt: ago(60_000) }, false],
    ["an unreadable date", { createdAt: "yesterday" }, false],
    ["no date", { createdAt: undefined }, false],
    ["another title", { title: "Honeymoon" }, false],
    ["the prefix mid-title", { title: `My ${mine}` }, false],
    ["a near-miss prefix", { title: "MCP testing - plans" }, false],
    ["someone else's trip", { userId: 7 }, false],
  ])("judges %s", (_what, extra, stale) => {
    expect(isStaleTestTrip(Object.assign(trip("k", mine), extra), ME, NOW)).toBe(stale);
  });

  const sweep = (ctx = createContext()) => removeStaleTrips(ctx, USER, NOW);

  it("deletes only stale trips the helper made", async () => {
    fake.addTrip(trip("stale", mine));
    fake.addTrip(trip("fresh", mine, { createdAt: ago(60_000) }));
    fake.addTrip(trip("personal", "Honeymoon"));
    fake.addTrip(trip("shared", mine, { userId: 7 }), { friend: true });

    await expect(sweep()).resolves.toMatchObject({ removed: 1 });
    expect(fake.deletedTrips).toEqual(["stale"]);
  });

  it("fails when a delete is answered but the trip stays", async () => {
    fake.addTrip(trip("ours", `${TITLE_PREFIX}100.1 rest`));
    const ctx = createContext();
    ctx.rest.deleteTrip = () => Promise.resolve();

    await expect(removeRunTrips(ctx, USER, "100.1")).rejects.toThrow("still listed");
  });

  /** Makes Wanderlog refuse the delete of `stuck`, as live does: 200 {success: false}. */
  function refuseDelete(rest: ReturnType<typeof createContext>["rest"], stuck: string): void {
    const remove = rest.deleteTrip.bind(rest);
    rest.deleteTrip = (key) => {
      if (key === stuck) fake.failNextRequest(`/api/tripPlans/${key}`, 200);
      return remove(key);
    };
  }

  it("fails the later check when a refused trip is still listed, having removed the rest", async () => {
    fake.addTrip(trip("stuck", mine));
    fake.addTrip(trip("stale", mine));
    const ctx = createContext();
    refuseDelete(ctx.rest, "stuck");

    const swept = await sweep(ctx);

    expect(swept).toMatchObject({ removed: 1 });
    expect(fake.deletedTrips).toEqual(["stale"]);
    await expect(swept.assertGone()).rejects.toThrow(
      "Could not delete 1 throwaway trip(s): still listed",
    );
  });

  it("passes the later check when a refused trip has gone by then", async () => {
    fake.addTrip(trip("stuck", mine));
    const ctx = createContext();
    refuseDelete(ctx.rest, "stuck");

    const swept = await sweep(ctx);
    // Another run deletes it
    await createContext().rest.deleteTrip("stuck");

    await expect(swept.assertGone()).resolves.toBeUndefined();
  });

  it("does not count a trip that was already gone as removed or refused", async () => {
    fake.addTrip(trip("stale", mine));
    const ctx = createContext();
    ctx.rest.deleteTrip = () => Promise.reject(new WanderlogNotFoundError("Trip", "stale"));

    await expect(sweep(ctx)).resolves.toMatchObject({ removed: 0 });
  });

  it("stops at a delete that fails for another reason", async () => {
    fake.addTrip(trip("stale", mine));
    const ctx = createContext();
    ctx.rest.deleteTrip = () => Promise.reject(new WanderlogAuthError());

    await expect(sweep(ctx)).rejects.toThrow("session invalid");
  });

  it("fails the later check when a delete is answered but does nothing", async () => {
    fake.addTrip(trip("stuck", mine));
    const ctx = createContext();
    ctx.rest.deleteTrip = () => Promise.resolve();

    const swept = await sweep(ctx);

    await expect(swept.assertGone()).rejects.toThrow("still listed");
  });

  it("logs how many leftovers could not be read, and does not delete them", async () => {
    fake.addTrip(trip("SECRETKEY", mine));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ctx = createContext();
    ctx.rest.getTrip = () => Promise.reject(new WanderlogNotFoundError("Trip", "SECRETKEY"));

    const swept = await sweep(ctx);

    expect(warn.mock.calls).toEqual([["1 listed test trip(s) could not be read; not deleted"]]);
    expect(fake.deletedTrips).toEqual([]);
    await expect(swept.assertGone()).resolves.toBeUndefined();
  });

  it("logs a refusal by count alone", async () => {
    fake.addTrip(trip("SECRETKEY", mine));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ctx = createContext();
    refuseDelete(ctx.rest, "SECRETKEY");

    await sweep(ctx);

    expect(warn.mock.calls).toEqual([
      ["Wanderlog refused to delete 1 leftover test trip(s); checking again after the tests"],
    ]);
  });

  it("does not repeat a key when reading a leftover fails", async () => {
    fake.addTrip(trip("SECRETKEY", mine));
    fake.failNextRequest("/api/tripPlans/SECRETKEY", 400);

    const error = await sweep().then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(inspect(error, { depth: Infinity })).toContain("400 on GET /api/tripPlans/{key}");
    expect(inspect(error, { depth: Infinity })).not.toContain("SECRETKEY");
  });

  it("does not quote a trip list that cannot be read", async () => {
    const swept = await sweep();
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("SECRETKEY")));

    await expect(swept.assertGone()).rejects.toThrow(
      /^Could not check for leftover trips: no trip list \(HTTP 200\)$/,
    );
  });

  it("leaves it to the trip list to judge a refusal in this run's sweep", async () => {
    fake.addTrip(trip("stuck", `${TITLE_PREFIX}100.1 rest`));
    const ctx = createContext();
    refuseDelete(ctx.rest, "stuck");

    await expect(removeRunTrips(ctx, USER, "100.1")).rejects.toThrow("still listed");
  });

  it("is not stopped by a trip with no title", async () => {
    fake.addTrip(trip("untitled", null as unknown as string));
    fake.addTrip(trip("stale", mine));

    await expect(sweep()).resolves.toMatchObject({ removed: 1 });
    expect(fake.deletedTrips).toEqual(["stale"]);
  });

  it("sweeps this run's trips and not those of a run whose id merely starts alike", async () => {
    fake.addTrip(trip("ours", `${TITLE_PREFIX}100.1 rest`, { createdAt: ago(0) }));
    fake.addTrip(trip("other", `${TITLE_PREFIX}100.10 rest`, { createdAt: ago(0) }));

    await expect(removeRunTrips(createContext(), USER, "100.1")).resolves.toBe(1);
    expect(fake.deletedTrips).toEqual(["ours"]);
  });
});

describe("trip ownership", () => {
  it("titles its trips with the run id and deletes them on close", async () => {
    const session = await openLiveSession();
    const key = await session.createTrip(newTrip);
    expect(fake.trip(key)).toMatchObject({
      title: "MCP test - 100.1 unit",
      privacy: "private",
    });
    expect(() => {
      session.assertOwned(key);
    }).not.toThrow();

    await session.close();
    expect(fake.deletedTrips).toEqual([key]);
  });

  it("refuses to delete or edit a trip it did not create", async () => {
    fake.addTrip(trip("personal", "Honeymoon"));
    const before = fake.trip("personal");
    const session = await openLiveSession();

    await expect(session.ctx.rest.deleteTrip("personal")).rejects.toThrow("refusing to delete");
    expect(() => {
      session.assertOwned("personal");
    }).toThrow("refusing to touch");
    const edit = await addNote(session.ctx, { trip_key: "personal", text: "hello" });
    expect(edit.isError).toBe(true);
    expect(must(edit.content[0]).text).toContain("refusing to edit");
    await session.close();

    expect(fake.ops).toEqual([]);
    expect(fake.deletedTrips).toEqual([]);
    expect(fake.trip("personal")).toEqual(before);
  });

  it("lets its own trip be edited", async () => {
    const session = await openLiveSession();
    const key = await session.createTrip(newTrip);
    const edit = await addNote(session.ctx, { trip_key: key, text: "hello" });
    expect(edit.isError).toBeUndefined();
    expect(fake.ops).toHaveLength(1);
    await session.close();
  });

  it("refuses an unmarked trip title and account-wide settings", async () => {
    const session = await openLiveSession();
    await expect(
      session.ctx.rest.createTrip({
        geoIds: [2],
        startDate: "2099-01-01",
        endDate: "2099-01-01",
        title: "Honeymoon",
      }),
    ).rejects.toThrow("must start with");
    await expect(session.ctx.rest.setCurrencyPreference("EUR")).rejects.toThrow("settings");
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    await session.close();
  });

  it("lets the code under test set the currency only where a test says so", async () => {
    const session = await openLiveSession();
    const set = (currency: string) => session.ctx.rest.setCurrencyPreference(currency);

    await expect(session.lettingCurrencyChanges(() => set("GBP"))).resolves.toEqual({
      result: undefined,
      sent: ["GBP"],
    });
    await expect(set("USD")).rejects.toThrow("settings");
    await expect(
      session.lettingCurrencyChanges(() => Promise.reject(new Error("search failed"))),
    ).rejects.toThrow("search failed");
    await expect(set("USD")).rejects.toThrow("settings");

    expect(fake.currencyPreference).toBe("GBP");
    await session.close();
  });

  it("does not try to delete a trip the test already deleted", async () => {
    const session = await openLiveSession();
    const key = await session.createTrip(newTrip);
    await session.ctx.rest.deleteTrip(key);
    await session.close();
    expect(fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
  });

  it("fails on close when a delete is answered but the trip stays", async () => {
    const session = await openLiveSession();
    await session.createTrip(newTrip);
    session.ctx.rest.deleteTrip = () => Promise.resolve();

    await expect(session.close()).rejects.toThrow("still listed");
  });

  it("fails on close when the session died and refusals look like success", async () => {
    const session = await openLiveSession();
    const key = await session.createTrip(newTrip);
    session.ctx.config.cookieHeader = "connect.sid=s%3Adead";

    await expect(session.close()).rejects.toThrow("Could not delete");
    expect(fake.trip(key)).toBeDefined();
  });

  it("fails on close when nothing is left to delete but the list cannot be read", async () => {
    const session = await openLiveSession();
    await session.ctx.rest.deleteTrip(await session.createTrip(newTrip));
    session.ctx.config.cookieHeader = "connect.sid=s%3Adead";

    await expect(session.close()).rejects.toThrow("no trip list");
  });

  it("fails on close when the signed-in account changed, however empty the list", async () => {
    const session = await openLiveSession();
    session.ctx.rest.getUser = () => Promise.resolve({ id: 7, username: "someone-else" });

    await expect(session.close()).rejects.toThrow("does not belong");
  });

  it("deletes the other trips and reports the failure when one cannot be deleted", async () => {
    const session = await openLiveSession();
    const stuck = await session.createTrip(newTrip);
    const other = await session.createTrip(newTrip);
    fake.failNextRequest(`/api/tripPlans/${stuck}`, 403);

    await expect(session.close()).rejects.toThrow("Could not delete");
    expect(fake.deletedTrips).toEqual([other]);
  });
});

describe("backoff", () => {
  const rateLimited = new WanderlogError("429 on GET /x", "rate_limited");

  it.each<[string, WanderlogError]>([
    ["a network failure", new WanderlogNetworkError("down")],
    ["a server error", new WanderlogError("500", "upstream_error")],
    ["a 429", rateLimited],
  ])("retries %s", async (_what, error) => {
    const run = vi.fn().mockRejectedValueOnce(error).mockResolvedValue("ok");
    await expect(withBackoff(run, [0])).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last delay, and never retries a refusal", async () => {
    const down = vi.fn().mockRejectedValue(rateLimited);
    await expect(withBackoff(down, [0, 0])).rejects.toBe(rateLimited);
    expect(down).toHaveBeenCalledTimes(3);

    const refused = vi.fn().mockRejectedValue(new WanderlogAuthError());
    await expect(withBackoff(refused, [0])).rejects.toThrow("invalid or expired");
    expect(refused).toHaveBeenCalledTimes(1);
  });
});

it("names a CI run after its GitHub run, and local runs uniquely", () => {
  expect(newRunId({ GITHUB_RUN_ID: "55", GITHUB_RUN_ATTEMPT: "2" })).toBe("55.2");
  expect(newRunId({})).toMatch(/^local-/);
  expect(newRunId({})).not.toBe(newRunId({}));
});

describe("logged response shapes", () => {
  it("never repeats a value, or a key it does not know", () => {
    const body = {
      success: false,
      user: { id: 7, email: "jane@example.com", "jane@example.com": 1 },
      data: { jane_doe: "secret", "4242": [{ "s%3Acookie": null }] },
    };
    expect(shapeOf(body)).toBe(
      "{success: false, user: {id: number, email: string, <other>: number}, " +
        "data: {<other>: [object, ...], <other>: string}}",
    );
  });
});
