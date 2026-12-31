import { WanderlogSlowError } from "../../src/errors.ts";
// Time limits, cancellation and retries of REST requests. Only reads are ever sent twice: a GET,
// and the hotel search after a gateway error.
import { getEventListeners } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestSignal } from "../../src/cancellation.ts";
import type { AppContext } from "../../src/context.ts";
import type { WanderlogError } from "../../src/errors.ts";
import { toolRegistrar } from "../../src/server.ts";
import { textResult } from "../../src/tools/tool-result.ts";
import { RestClient } from "../../src/transport/rest.ts";
import type { PlaceData } from "../../src/types.ts";
import { must } from "../support/must.ts";

const BASE_URL = "https://wanderlog.test";
const fetchSpy = vi.fn<typeof fetch>();
let client: RestClient;

beforeEach(() => {
  client = new RestClient({
    cookieHeader: "connect.sid=test",
    baseUrl: BASE_URL,
    wsBaseUrl: "wss://wanderlog.test",
    userAgent: "wanderdog-test",
  });
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime("2027-01-01T00:00:00Z");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const answers =
  (status: number, headers: Record<string, string> = {}) =>
  () =>
    Promise.resolve(reply({}, status, headers));
/** A server that never answers; like the real fetch, it gives up when its signal does. */
const hangs: typeof fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("This operation was aborted", "AbortError"));
    });
  });

/** What the call has come to so far. */
function watch(call: Promise<unknown>) {
  const seen: { done: boolean; value?: unknown; error?: WanderlogError } = { done: false };
  void call.then(
    (value) => Object.assign(seen, { done: true, value }),
    (error: unknown) => Object.assign(seen, { done: true, error }),
  );
  return seen;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sent = () => fetchSpy.mock.calls.length;

const lodging = {
  geoId: 9,
  bounds: [1, 2, 3, 4] as [number, number, number, number],
  startDate: "2027-01-06",
  endDate: "2027-01-08",
  adultCount: 2,
  roomCount: 1,
  childrenAges: [],
  sortBy: "ratings" as const,
};
const newTrip = { geoIds: [9], startDate: "2027-01-06", endDate: "2027-01-08" };

type Call = [string, () => Promise<unknown>];
const writes: Call[] = [
  ["createTrip", () => client.createTrip(newTrip)],
  ["deleteTrip", () => client.deleteTrip("k")],
  ["setCurrencyPreference", () => client.setCurrencyPreference("EUR")],
];
const CHECK_FIRST = /may or may not have gone through|check whether it is there/;

describe("time limit", () => {
  it.each<[string, () => Promise<unknown>, number]>([
    ["a read", () => client.listTrips(), 20],
    ["a hotel search", () => client.searchLodgings(lodging), 45],
    ["a write", () => client.createTrip(newTrip), 20],
    ["a currency set within 5 s", () => client.setCurrencyPreference("EUR", 5_000), 5],
  ])("gives %s up after %i s", async (_what, call, seconds) => {
    fetchSpy.mockImplementation(hangs);
    const seen = watch(call());

    await pass(seconds * 1000 - 1);
    expect(seen.done).toBe(false);
    await pass(1);

    expect(seen.error).toMatchObject({ code: "network" });
    expect(seen.error).toBeInstanceOf(WanderlogSlowError);
    expect(seen.error?.message).toMatch(
      new RegExp(`^Request to \\w+ /api/\\S+ timed out after ${String(seconds)} s$`),
    );
    expect(sent()).toBe(1);
  });

  it("covers a body that stops arriving, and is lifted once the reply is in", async () => {
    fetchSpy.mockImplementation((_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("aborted", "AbortError"));
          });
        },
      });
      return Promise.resolve(new Response(body));
    });
    const stuck = watch(client.listTrips());
    await pass(20_000);
    expect(stuck.error?.message).toContain("timed out after 20 s");

    fetchSpy.mockImplementation(() => Promise.resolve(reply({ success: true })));
    await client.listTrips();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(writes)("says to check before repeating %s", async (_name, call) => {
    fetchSpy.mockImplementation(hangs);
    const seen = watch(call());
    await pass(20_000);

    expect(seen.error?.toUserMessage()).toMatch(CHECK_FIRST);
    expect(seen.error?.toUserMessage()).not.toContain("Retry the same tool call");
  });

  it("says a read can simply be retried", async () => {
    fetchSpy.mockImplementation(hangs);
    const seen = watch(client.searchLodgings(lodging));
    await pass(45_000);

    expect(seen.error?.toUserMessage()).toContain("Retry the same tool call in a moment.");
  });
});

describe.each([429, 503])("after a %i", (status) => {
  it("sends a read again after 1 s and 2 s, then gives up", async () => {
    fetchSpy.mockImplementation(answers(status));
    const seen = watch(client.listTrips());

    await pass(999);
    expect(sent()).toBe(1);
    await pass(1);
    expect(sent()).toBe(2);
    await pass(1999);
    expect(sent()).toBe(2);
    await pass(1);

    expect(sent()).toBe(3);
    expect(seen.error).toMatchObject({
      code: status === 429 ? "rate_limited" : "upstream_error",
    });
  });

  it("returns what a second try gets", async () => {
    fetchSpy
      .mockImplementationOnce(answers(status))
      .mockImplementation(() =>
        Promise.resolve(reply({ success: true, user: { id: 1, username: "u" } })),
      );
    const seen = watch(client.getUser());
    await pass(1000);

    expect(seen.value).toEqual({ id: 1, username: "u" });
  });

  it.each([
    ["in seconds", "5"],
    ["as a date", "Fri, 01 Jan 2027 00:00:05 GMT"],
    ["as a date that starts with digits", "2027-01-01T00:00:05Z"],
    ["as a date that ends with digits", "Fri Jan 01 2027 00:00:05 GMT+0000"],
  ])("waits as long as Retry-After asks, given %s", async (_form, header) => {
    fetchSpy.mockImplementation(answers(status, { "Retry-After": header }));
    watch(client.listTrips());

    await pass(4999);
    expect(sent()).toBe(1);
    await pass(1);
    expect(sent()).toBe(2);
  });

  it("waits up to 10 s, and not at all when asked for longer", async () => {
    fetchSpy.mockImplementation(answers(status, { "Retry-After": "10" }));
    watch(client.listTrips());
    await pass(10_000);
    expect(sent()).toBe(2);

    fetchSpy.mockClear();
    fetchSpy.mockImplementation(answers(status, { "Retry-After": "11" }));
    const seen = watch(client.listTrips());
    await pass(0);

    expect([sent(), seen.done]).toEqual([1, true]);
  });

  // The hotel search only reads, and is sent again after a 503 (below), not after a 429
  const search: Call = ["a search by POST", () => client.searchLodgings(lodging)];
  it.each(status === 429 ? [...writes, search] : writes)(
    "never sends %s twice",
    async (_name, call) => {
      fetchSpy.mockImplementation(answers(status));
      const seen = watch(call());
      await pass(60_000);

      expect([sent(), seen.done]).toEqual([1, true]);
    },
  );
});

describe.each([502, 503, 504])("a hotel search answered %i", (status) => {
  const found = () =>
    Promise.resolve(reply({ success: true, data: { isComplete: true, offers: [] } }));
  const serverError = {
    code: "upstream_error",
    message: `Wanderlog server error ${String(status)} on POST /api/lodging/searchLodgings`,
  };

  it("is sent once more after 1 s", async () => {
    fetchSpy.mockImplementationOnce(answers(status)).mockImplementation(found);
    const seen = watch(client.searchLodgings(lodging));

    await pass(999);
    expect(sent()).toBe(1);
    await pass(1);

    expect([sent(), seen.value]).toEqual([2, { isComplete: true, offers: [] }]);
    expect(fetchSpy.mock.calls[1]?.slice(0, 1)).toEqual(fetchSpy.mock.calls[0]?.slice(0, 1));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails as before when the second answer is no better, having been sent twice", async () => {
    fetchSpy.mockImplementation(answers(status));
    const seen = watch(client.searchLodgings(lodging));
    await pass(60_000);

    expect(seen.error).toMatchObject(serverError);
    expect(seen.error?.toUserMessage()).toContain("This is a Wanderlog server issue");
    expect(sent()).toBe(2);
  });

  it("waits as long as a short Retry-After asks", async () => {
    fetchSpy
      .mockImplementationOnce(answers(status, { "Retry-After": "10" }))
      .mockImplementation(found);
    const seen = watch(client.searchLodgings(lodging));

    await pass(9_999);
    expect(sent()).toBe(1);
    await pass(1);

    expect([sent(), seen.done]).toEqual([2, true]);
  });

  it("is not sent again when asked to wait longer than 10 s", async () => {
    fetchSpy.mockImplementation(answers(status, { "Retry-After": "11" }));
    const seen = watch(client.searchLodgings(lodging));
    await pass(0);

    expect(seen.error).toMatchObject(serverError);
    expect(sent()).toBe(1);
  });

  it("gives the second try only what is left of the 45 s, then reports the first answer", async () => {
    fetchSpy
      .mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => {
              resolve(reply({}, status));
            }, 30_000),
          ),
      )
      .mockImplementation(hangs);
    const seen = watch(client.searchLodgings(lodging));

    await pass(44_999);
    expect([sent(), seen.done]).toEqual([2, false]);
    await pass(1);

    expect(seen.error).toMatchObject(serverError);
  });

  // 1 s of wait does not fit into what is left
  it("is not sent again when the time limit leaves no room", async () => {
    fetchSpy.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve(reply({}, status));
          }, 44_000),
        ),
    );
    const seen = watch(client.searchLodgings(lodging));
    await pass(44_000);

    expect(seen.error).toMatchObject(serverError);
    expect(sent()).toBe(1);
  });

  it("is not sent again once cancelled during the wait", async () => {
    fetchSpy.mockImplementation(answers(status));
    const caller = new AbortController();
    const seen = watch(requestSignal.run(caller.signal, () => client.searchLodgings(lodging)));
    await pass(500);

    caller.abort();
    await pass(0);

    expect([sent(), seen.error?.code]).toEqual([1, "cancelled"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says the second try was cancelled, not that the server failed", async () => {
    fetchSpy.mockImplementationOnce(answers(status)).mockImplementation(hangs);
    const caller = new AbortController();
    const seen = watch(requestSignal.run(caller.signal, () => client.searchLodgings(lodging)));
    await pass(1_000);

    caller.abort();
    await pass(0);

    expect([sent(), seen.error?.code]).toEqual([2, "cancelled"]);
  });

  it.each<Call>([
    ...writes,
    ["a place's photo look-up", () => client.getPlacePhotos({ place_id: "p" } as PlaceData)],
  ])("leaves %s sent once", async (_name, call) => {
    fetchSpy.mockImplementation(answers(status));
    const seen = watch(call());
    await pass(60_000);

    expect([sent(), seen.done]).toEqual([1, true]);
  });
});

it("does not send a search again after any other status", async () => {
  fetchSpy.mockImplementation(answers(500));
  const seen = watch(client.searchLodgings(lodging));
  await pass(60_000);

  expect([sent(), seen.done]).toEqual([1, true]);
});

describe("what a rate limit says", () => {
  it.each<[string, Record<string, string>, string]>([
    ["the wait asked for", { "Retry-After": "30" }, "30 s"],
    [
      "a wait in part seconds, rounded up",
      { "Retry-After": "Fri, 01 Jan 2027 00:00:30 GMT" },
      "30 s",
    ],
    ["a minute when none is given", {}, "a minute"],
    ["a minute when it cannot be read", { "Retry-After": "soon" }, "a minute"],
    ["no wait for a date gone by", { "Retry-After": "Thu, 31 Dec 2026 00:00:00 GMT" }, "0 s"],
  ])("names %s", async (_what, headers, wait) => {
    fetchSpy.mockImplementation(answers(429, headers));
    const seen = watch(client.listTrips());
    await pass(60_000);

    expect(seen.error?.toUserMessage()).toBe(
      `Wanderlog is rate limiting requests (429 on GET /api/tripPlans/home)\n\nWait ${wait}, then retry the same call.`,
    );
  });

  it("asks for a check before repeating a write", async () => {
    fetchSpy.mockImplementation(answers(429));

    await expect(client.createTrip(newTrip)).rejects.toMatchObject({
      hint: "The change was turned away. Wait a minute, then check whether it is there before trying again.",
    });
  });
});

describe("other failures of a write", () => {
  it.each<[string, typeof fetch]>([
    ["a lost connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a server error", answers(500)],
    ["an unreadable reply", () => Promise.resolve(new Response("<html>"))],
  ])("say to check after %s", async (_what, answer) => {
    fetchSpy.mockImplementation(answer);
    const seen = watch(client.createTrip(newTrip));
    await pass(0);

    expect(seen.error?.toUserMessage()).toMatch(CHECK_FIRST);
  });
});

describe("what a failed read says", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["a GET", () => client.listTrips()],
    ["a search by POST", () => client.searchLodgings(lodging)],
  ])("is nothing about changes, for %s", async (_what, call) => {
    fetchSpy.mockImplementation(answers(500));
    await expect(call()).rejects.toMatchObject({
      hint: "This is a Wanderlog server issue; try again in a moment.",
    });

    fetchSpy.mockImplementation(() => Promise.resolve(new Response("<html>")));
    await expect(call()).rejects.toMatchObject({ code: "parse_error", hint: undefined });
  });

  it("lists what to do after a write that may have taken effect", async () => {
    fetchSpy.mockImplementation(answers(500));

    await expect(client.createTrip(newTrip)).rejects.toMatchObject({
      followUps: [
        "Read the trip or the trip list to see whether it did before repeating the call.",
      ],
    });
  });

  it("treats a redirect as unexpected", async () => {
    fetchSpy.mockImplementation(answers(300));

    await expect(client.listTrips()).rejects.toMatchObject({ code: "unexpected_status" });
  });

  it("gives no suggestions when the reply has none", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(reply({ success: true })));
    const search = { input: "x", sessionToken: "s", radius: 1 };

    await expect(
      client.searchPlacesAutocomplete({ ...search, location: { latitude: 0, longitude: 0 } }),
    ).resolves.toEqual([]);
  });
});

describe("a delete whose outcome is unknown", () => {
  const followUps = [
    "Call wanderlog_list_trips to see whether the trip is still there before repeating the call.",
  ];

  it.each<[string, typeof fetch]>([
    ["a lost reply", () => Promise.reject(new TypeError("fetch failed"))],
    ["a server error", answers(500)],
    ["a rate limit", answers(429, { "Retry-After": "60" })],
    ["an unreadable reply", () => Promise.resolve(new Response("<html>"))],
  ])("points to the trip list after %s", async (_what, answer) => {
    fetchSpy.mockImplementation(answer);

    await expect(client.deleteTrip("k")).rejects.toMatchObject({ followUps });
  });
});

describe("a reply that is not read", () => {
  it.each<[string, () => Promise<void>]>([
    ["is let go", () => Promise.resolve()],
    ["cannot be let go", () => Promise.reject(new Error("locked"))],
    ["never finishes being let go", () => new Promise<void>(() => undefined)],
  ])("has a body that %s", async (_what, cancel) => {
    const released = vi.fn(cancel);
    fetchSpy.mockImplementation(() =>
      Promise.resolve(new Response(new ReadableStream({ cancel: released }), { status: 500 })),
    );
    const seen = watch(client.listTrips());
    await pass(0);

    expect(released).toHaveBeenCalledOnce();
    expect(seen.error).toMatchObject({ code: "upstream_error" });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("an error reply with no body at all", () => {
  it("is still read by its status", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(new Response(null, { status: 500 })));

    await expect(client.listTrips()).rejects.toMatchObject({ code: "upstream_error" });
  });
});

describe("cancellation", () => {
  const under = <T>(signal: AbortSignal, run: () => T) => requestSignal.run(signal, run);

  it("stops a read in flight", async () => {
    fetchSpy.mockImplementation(hangs);
    const caller = new AbortController();
    const seen = watch(under(caller.signal, () => client.searchLodgings(lodging)));
    await pass(0);

    caller.abort();
    await pass(0);

    expect(seen.error).toMatchObject({
      code: "cancelled",
      message: "Request to POST /api/lodging/searchLodgings was cancelled",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(writes)("leaves %s to finish once sent", async (_name, call) => {
    let answer!: (response: Response) => void;
    fetchSpy.mockImplementation((_url, init) => {
      init?.signal?.addEventListener("abort", () => {
        throw new Error("aborted a write");
      });
      return new Promise((resolve) => (answer = resolve));
    });
    const caller = new AbortController();
    const seen = watch(under(caller.signal, call));
    await pass(0);

    caller.abort();
    expect(must(fetchSpy.mock.lastCall?.[1]?.signal).aborted).toBe(false);
    answer(reply({ success: true, data: { key: "k" } }));
    await pass(0);

    expect([seen.done, seen.error]).toEqual([true, undefined]);
  });

  it.each([...writes, ["a read", () => client.listTrips()] satisfies Call])(
    "sends nothing for %s once cancelled",
    async (_name, call) => {
      const caller = new AbortController();
      caller.abort();

      await expect(under(caller.signal, call)).rejects.toThrow(/was cancelled before it was sent$/);
      expect(sent()).toBe(0);
    },
  );

  it("does not wait to retry a call cancelled as the reply came in", async () => {
    const caller = new AbortController();
    fetchSpy.mockImplementation(() => {
      caller.abort();
      return answers(503)();
    });
    const seen = watch(under(caller.signal, () => client.listTrips()));
    await pass(0);

    expect([sent(), seen.error?.code]).toEqual([1, "cancelled"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the look-up of a place's photos, a POST that changes nothing", async () => {
    fetchSpy.mockImplementation(hangs);
    const caller = new AbortController();
    const seen = watch(
      under(caller.signal, () => client.getPlacePhotos({ place_id: "p" } as PlaceData)),
    );
    await pass(0);

    caller.abort();
    await pass(0);

    expect(seen).toEqual({ done: true, value: [] });
  });

  it("stops listening to the caller once a wait is over", async () => {
    fetchSpy.mockImplementation(answers(503));
    const caller = new AbortController();
    watch(under(caller.signal, () => client.listTrips()));
    await pass(3000);

    expect(sent()).toBe(3);
    expect(getEventListeners(caller.signal, "abort")).toEqual([]);
  });

  it("ends the wait before a retry", async () => {
    fetchSpy.mockImplementation(answers(503));
    const caller = new AbortController();
    const seen = watch(under(caller.signal, () => client.listTrips()));
    await pass(500);

    caller.abort();
    await pass(0);

    expect([sent(), seen.error?.code]).toEqual([1, "cancelled"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<Call>([
    ["the sign-in check", () => client.getUser()],
    ["a trip read", () => client.getTrip("k")],
    ["the guide list", () => client.listGoodGuides()],
  ])("does not stop %s, whose answer others may be waiting for", async (_name, call) => {
    let signal: AbortSignal | null | undefined;
    fetchSpy.mockImplementation((_url, init) => {
      signal = init?.signal;
      return Promise.resolve(
        reply({ success: true, user: { id: 1 }, tripPlan: { key: "k" }, data: [] }),
      );
    });
    const caller = new AbortController();
    caller.abort();

    await under(caller.signal, call);

    expect(signal?.aborted).toBe(false);
  });

  it("reaches the requests of the tool call the client cancels", async () => {
    vi.useRealTimers();
    fetchSpy.mockImplementation(hangs);
    const server = new McpServer({ name: "t", version: "0" });
    const ctx = { authenticated: true, rest: client } as unknown as AppContext;
    let outcome: unknown;
    toolRegistrar(server, ctx)(
      "probe",
      { title: "t", description: "d", inputSchema: {}, annotations: { readOnlyHint: true } },
      async () => {
        outcome = await client.listTrips().catch((err: unknown) => err);
        return textResult("done");
      },
    );
    const mcp = new Client({ name: "t", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await mcp.connect(clientSide);
    const caller = new AbortController();
    const call = mcp
      .callTool({ name: "probe", arguments: {} }, undefined, { signal: caller.signal })
      .catch(() => "cancelled");
    await vi.waitFor(() => {
      expect(sent()).toBe(1);
    });

    caller.abort();

    await expect(call).resolves.toBe("cancelled");
    await vi.waitFor(() => {
      expect(outcome).toMatchObject({ code: "cancelled" });
    });
    await mcp.close();
  });
});
