// Wanderlog refuses with HTTP 200 {success: false, error}, for a lapsed login and for an unknown
// trip alike. The error's wording is unknown, so it is made up here and must never matter.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WanderlogAuthError, WanderlogError, WanderlogNotFoundError } from "../../src/errors.ts";
import { RestClient } from "../../src/transport/rest.ts";
import type { PlaceData } from "../../src/types.ts";

const BASE_URL = "https://wanderlog.test";
const fetchSpy = vi.fn<typeof fetch>();
let client: RestClient;
/** What GET /api/user answers, for the recheck after a refusal. */
let session: () => Promise<Response>;
let refuses: (path: string) => object;

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const signedIn = () => json({ success: true, user: { id: 1 } });
const signedOut = () => json({ success: true, user: null });
const paths = () => fetchSpy.mock.calls.map(([url]) => (url as string).slice(BASE_URL.length));
const checks = () => paths().filter((path) => path === "/api/user").length;

beforeEach(() => {
  client = new RestClient({
    cookieHeader: "connect.sid=test",
    baseUrl: BASE_URL,
    wsBaseUrl: "wss://wanderlog.test",
    userAgent: "wanderdog-test",
  });
  session = signedIn;
  refuses = () => ({ success: false, error: "made-up wording" });
  fetchSpy.mockReset();
  fetchSpy.mockImplementation((url) => {
    const path = (url as string).slice(BASE_URL.length);
    return path === "/api/user" ? session() : json(refuses(path));
  });
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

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
const autocomplete = {
  input: "x",
  sessionToken: "s",
  location: { latitude: 0, longitude: 0 },
  radius: 1,
};
const newTrip = { geoIds: [9], startDate: "2027-01-06", endDate: "2027-01-08" };

type Call = [name: string, call: () => Promise<unknown>, code: string, message: string];

const calls: Call[] = [
  ["listTrips", () => client.listTrips(), "refused", "Wanderlog refused GET /api/tripPlans/home"],
  ["getTrip", () => client.getTrip("k"), "not_found", "Trip 'k' not found"],
  ["getGuideContent", () => client.getGuideContent("v"), "not_found", "Guide 'v' not found"],
  ["getPlaceDetails", () => client.getPlaceDetails("p"), "not_found", "Place 'p' not found"],
  ["getGeo", () => client.getGeo(9), "not_found", "Geo '9' not found"],
  ["getGuidesForGeo", () => client.getGuidesForGeo(9), "not_found", "Guides '9' not found"],
  ["deleteTrip", () => client.deleteTrip("k"), "refused", "Wanderlog refused to delete trip 'k'"],
  [
    "searchPlacesAutocomplete",
    () => client.searchPlacesAutocomplete(autocomplete),
    "refused",
    "Wanderlog refused GET /api/placesAPI/autocomplete/v2",
  ],
  [
    "geoAutocomplete",
    () => client.geoAutocomplete("q"),
    "refused",
    "Wanderlog refused GET /api/geo/autocomplete/{query}",
  ],
  [
    "listGoodGuides",
    () => client.listGoodGuides(),
    "refused",
    "Wanderlog refused GET /api/geo/geosWithGoodGuides",
  ],
  [
    "searchLodgings",
    () => client.searchLodgings(lodging),
    "refused",
    "Wanderlog refused POST /api/lodging/searchLodgings",
  ],
  [
    "createTrip",
    () => client.createTrip(newTrip),
    "refused",
    "Wanderlog refused POST /api/tripPlans",
  ],
  [
    "setCurrencyPreference",
    () => client.setCurrencyPreference("EUR"),
    "refused",
    "Wanderlog refused POST /api/sessionStore",
  ],
];

const thrown = (call: () => Promise<unknown>) =>
  call().then(
    () => {
      throw new Error("expected a refusal");
    },
    (err: unknown) => err as WanderlogError,
  );

describe("a refused call", () => {
  it.each(calls)(
    "%s reports it, after one sign-in check, without Wanderlog's wording",
    async (_name, call, code, message) => {
      const error = await thrown(call);

      expect(error).toBeInstanceOf(WanderlogError);
      expect(error).toMatchObject({ code, message });
      expect(error.toUserMessage()).not.toContain("made-up wording");
      expect(error.hint).toMatch(/\w/);
      expect(checks()).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    },
  );

  it.each(calls)("%s asks for a new cookie once the login has expired", async (_name, call) => {
    session = signedOut;

    await expect(call()).rejects.toBeInstanceOf(WanderlogAuthError);
    await expect(call()).rejects.toThrow(/^Wanderlog session invalid or expired$/);
  });

  it.each([
    ["is unreachable", () => Promise.reject(new TypeError("fetch failed"))],
    ["answers with a server error", () => json({}, 500)],
  ])("claims nothing about the cookie when the sign-in check %s", async (_case, answer) => {
    session = answer;

    const error = await thrown(() => client.getTrip("k"));

    expect(error).not.toBeInstanceOf(WanderlogNotFoundError);
    expect(error).toMatchObject({
      code: "refused",
      message:
        "Wanderlog refused GET /api/tripPlans/{key}, and whether the login is still valid could not be checked",
    });
    expect(error.followUps).toEqual(["Retry the same tool call in a moment."]);
  });

  it.each([
    ["the trip list", () => client.listTrips()],
    ["a search", () => client.geoAutocomplete("q")],
    ["creating a trip", () => client.createTrip(newTrip)],
  ])("gives no advice about trip keys when refusing %s", async (_case, call) => {
    const error = await thrown(call);

    expect(error.hint).toBe("Try again in a moment; if it keeps failing, check the arguments.");
    expect(error.toUserMessage()).not.toMatch(/trip key|list_trips/);
  });

  it("suggests checking the trip list after a refused delete", async () => {
    const error = await thrown(() => client.deleteTrip("k"));

    expect(error.hint).toBe("Check the trip list to see whether the trip is still there.");
    expect(error.followUps).toEqual(["Call wanderlog_list_trips and look for the trip."]);
  });

  it("is checked once when several calls are refused together", async () => {
    let answer: (() => void) | undefined;
    session = () =>
      new Promise((resolve) => {
        answer = () => {
          resolve(signedOut());
        };
      });
    const all = Promise.allSettled([client.listTrips(), client.getTrip("k"), client.getGeo(1)]);
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    });
    answer?.();

    for (const result of await all) {
      expect(result).toMatchObject({ status: "rejected", reason: { code: "auth_expired" } });
    }
    expect(checks()).toBe(1);
  });

  it("is checked afresh the next time", async () => {
    await thrown(() => client.listTrips());
    session = signedOut;

    await expect(client.listTrips()).rejects.toBeInstanceOf(WanderlogAuthError);
    expect(checks()).toBe(2);
  });

  it("returns no photos, so the place is still added", async () => {
    await expect(client.getPlacePhotos({ place_id: "p" } as PlaceData)).resolves.toEqual([]);
  });
});

describe("a DELETE answered with an error and no success field", () => {
  it("is not reported as done", async () => {
    refuses = () => ({ error: "made-up wording" });

    await expect(client.deleteTrip("k")).rejects.toMatchObject({ code: "refused" });
    expect(checks()).toBe(1);
  });

  it.each([
    ["success is true", { success: true, error: "made-up wording" }],
    ["the error is null", { error: null }],
  ])("is accepted when %s", async (_case, reply) => {
    refuses = () => reply;

    await expect(client.deleteTrip("k")).resolves.toBeUndefined();
  });
});

describe("an accepted call", () => {
  it("includes a read carrying an error without a success field", async () => {
    refuses = () => ({ error: "made-up wording" });

    await expect(client.listTrips()).resolves.toEqual([]);
    expect(checks()).toBe(0);
  });

  it.each([
    ["says so", { success: true }],
    // Which endpoints send `success` is not all known: only `false` is a refusal
    ["has no success field", {}],
  ])("is not checked when the reply %s", async (_case, reply) => {
    refuses = () => reply;

    await expect(client.listTrips()).resolves.toEqual([]);
    await expect(client.deleteTrip("k")).resolves.toBeUndefined();
    expect(checks()).toBe(0);
  });
});

describe("a connection cut in the middle of a reply", () => {
  it("is a network error, not unreadable JSON", async () => {
    const cause = Object.assign(new Error("made-up detail"), { code: "UND_ERR_SOCKET" });
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"success":'));
        controller.error(new TypeError("terminated", { cause }));
      },
    });
    fetchSpy.mockImplementation(() => Promise.resolve(new Response(body)));

    await expect(client.listTrips()).rejects.toMatchObject({
      name: "WanderlogNetworkError",
      message: "Request to GET /api/tripPlans/home failed (UND_ERR_SOCKET)",
    });
  });
});

describe("the sign-in check itself", () => {
  it("marks the session expired until a check succeeds", async () => {
    expect(client.sessionExpired).toBe(false);
    session = signedOut;
    await thrown(() => client.getUser());
    expect(client.sessionExpired).toBe(true);

    session = () => json({}, 500);
    await thrown(() => client.getUser());
    expect(client.sessionExpired).toBe(true);

    session = signedIn;
    await client.getUser();
    expect(client.sessionExpired).toBe(false);
  });

  it("does not mark the session expired when Wanderlog cannot be asked", async () => {
    session = () => json({}, 500);

    await thrown(() => client.getUser());

    expect(client.sessionExpired).toBe(false);
  });

  it("reads a refusal as signed out, without checking again", async () => {
    session = () => json({ success: false, user: { id: 1 } });

    await expect(client.getUser()).rejects.toBeInstanceOf(WanderlogAuthError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each(calls)("%s checks the sign-in on a 403 and stays signed in", async (...row) => {
    const [, call, code, message] = row;
    fetchSpy.mockImplementation((url) =>
      (url as string).endsWith("/api/user") ? signedIn() : json({}, 403),
    );

    await expect(call()).rejects.toMatchObject({ code, message });
    expect(checks()).toBe(1);
  });

  it("asks for a new cookie on a 403 once the login has expired", async () => {
    fetchSpy.mockImplementation((url) =>
      (url as string).endsWith("/api/user") ? signedOut() : json({}, 403),
    );

    await expect(client.listTrips()).rejects.toBeInstanceOf(WanderlogAuthError);
  });

  it.each([401, 403])("reads a %i from the sign-in check itself as signed out", async (status) => {
    fetchSpy.mockImplementation(() => json({}, status));

    await expect(client.getUser()).rejects.toBeInstanceOf(WanderlogAuthError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps a 401 an auth error, with no second request", async () => {
    fetchSpy.mockImplementation(() => json({ success: false }, 401));

    await expect(client.listTrips()).rejects.toBeInstanceOf(WanderlogAuthError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["null", '"text"'])("reports the body %s as unreadable", async (body) => {
    fetchSpy.mockImplementation(() => Promise.resolve(new Response(body)));

    await expect(client.listTrips()).rejects.toMatchObject({
      code: "parse_error",
      message: "Failed to parse JSON from GET /api/tripPlans/home",
    });
  });
});
