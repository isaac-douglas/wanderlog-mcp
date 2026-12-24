// A trip key is enough to read a trip, and errors end up in public logs: what a failed request
// says must name the endpoint and never the key.
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RestClient } from "../../src/transport/rest.ts";

const KEY = "SECRETKEY";
const BASE_URL = "https://wanderlog.test";
const fetchSpy = vi.fn<typeof fetch>();
const client = new RestClient({
  cookieHeader: "connect.sid=test",
  baseUrl: BASE_URL,
  wsBaseUrl: "wss://wanderlog.test",
  userAgent: "wanderdog-test",
});

beforeEach(() => {
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Retry-After of a minute, so that nothing is sent again
const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Retry-After": "60" } }));

async function thrown(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a rejection");
}

const calls: [string, string, () => Promise<unknown>][] = [
  ["getTrip", "GET", () => client.getTrip(KEY)],
  ["getGuideContent", "GET", () => client.getGuideContent(KEY)],
  ["deleteTrip", "DELETE", () => client.deleteTrip(KEY)],
];

type Failure = [string, () => void, (method: string) => string];

const failures: Failure[] = [
  [
    "a persistent 503",
    () => fetchSpy.mockImplementation(() => json({}, 503)),
    (method) => `Wanderlog server error 503 on ${method} /api/tripPlans/{key}`,
  ],
  [
    "a network error",
    () => {
      const cause = Object.assign(new Error(`socket for ${KEY}`), { code: "ECONNRESET" });
      fetchSpy.mockRejectedValue(new TypeError(`fetch ${KEY} failed`, { cause }));
    },
    (method) => `Request to ${method} /api/tripPlans/{key} failed (ECONNRESET)`,
  ],
  [
    "an unexpected status",
    () => fetchSpy.mockImplementation(() => json({}, 429)),
    (method) => `Wanderlog is rate limiting requests (429 on ${method} /api/tripPlans/{key})`,
  ],
  [
    "an unreadable body",
    () => fetchSpy.mockImplementation(() => Promise.resolve(new Response(KEY))),
    (method) => `Failed to parse JSON from ${method} /api/tripPlans/{key}`,
  ],
  [
    "a refusal when the sign-in cannot be checked",
    () =>
      fetchSpy.mockImplementation((url) =>
        (url as string).endsWith("/api/user")
          ? json({}, 503)
          : json({ success: false, error: KEY }),
      ),
    (method) =>
      `Wanderlog refused ${method} /api/tripPlans/{key}, and whether the login is still valid could not be checked`,
  ],
];

describe.each(failures)("after %s", (_what, arrange, message) => {
  it.each(calls)("%s does not repeat the trip key", async (_name, method, call) => {
    arrange();

    const error = await thrown(call);

    expect(error.message).toBe(message(method));
    // Message, stack, cause and anything else hanging off the error
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain(KEY);
  });
});

describe("the endpoint named in an error", () => {
  it("leaves out what was typed into the destination search", async () => {
    fetchSpy.mockImplementation(() => json({}, 503));

    await expect(client.geoAutocomplete("12 Home St/Flat 3")).rejects.toThrow(
      /^Wanderlog server error 503 on GET \/api\/geo\/autocomplete\/\{query\}$/,
    );
  });

  it.each([
    ["the trip list", () => client.listTrips(), "/api/tripPlans/home"],
    ["a guide list", () => client.getGuidesForGeo(7), "/api/tripPlans/browse/guides/7"],
    [
      "a key that starts like the trip list",
      () => client.getTrip("homeKEY"),
      "/api/tripPlans/{key}",
    ],
    ["another endpoint", () => client.setCurrencyPreference("EUR"), "/api/sessionStore"],
  ])("is kept for %s", async (_what, call, endpoint) => {
    fetchSpy.mockImplementation(() => json({}, 503));

    await expect(call()).rejects.toThrow(new RegExp(` ${endpoint.replace(/[{}]/g, "\\$&")}$`));
  });
});
