import { describe, expect, it } from "vitest";
import {
  WanderlogAuthError,
  WanderlogError,
  WanderlogNetworkError,
  WanderlogNotFoundError,
  WanderlogValidationError,
  codeSuffix,
  loginFailureStatus,
} from "../../src/errors.ts";
import { resolveDay } from "../../src/resolvers/day.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";

/**
 * Structured-error contract: `toUserMessage()` returns a single string the
 * agent can render, with a clear "Next steps:" block when follow-ups exist.
 * These tests pin the contract so future error sites keep populating it.
 */
describe("WanderlogError — options-form constructor", () => {
  it("accepts a bare hint string (backwards compatible)", () => {
    const e = new WanderlogError("boom", "test", "try again");
    expect(e.hint).toBe("try again");
    expect(e.followUps).toBeUndefined();
    const msg = e.toUserMessage();
    expect(msg).toContain("boom");
    expect(msg).toContain("try again");
    expect(msg).not.toContain("Next steps:");
  });

  it("accepts an options object with hint + followUps", () => {
    const e = new WanderlogError("boom", "test", {
      hint: "try again",
      followUps: ["call foo", "then call bar"],
    });
    expect(e.hint).toBe("try again");
    expect(e.followUps).toEqual(["call foo", "then call bar"]);
    const msg = e.toUserMessage();
    expect(msg).toContain("boom");
    expect(msg).toContain("try again");
    expect(msg).toContain("Next steps:");
    expect(msg).toContain("• call foo");
    expect(msg).toContain("• then call bar");
  });

  it("renders without hint when only followUps are provided", () => {
    const e = new WanderlogError("boom", "test", {
      followUps: ["call foo"],
    });
    const msg = e.toUserMessage();
    expect(msg).toContain("boom");
    expect(msg).toContain("Next steps:");
    expect(msg).toContain("• call foo");
  });
});

describe("WanderlogAuthError follow-ups", () => {
  it("suggests refreshing the cookie", () => {
    const msg = new WanderlogAuthError().toUserMessage();
    expect(msg).toContain("Next steps:");
    expect(msg).toMatch(/WANDERLOG_COOKIE/);
  });
});

describe("WanderlogNotFoundError follow-ups", () => {
  it("Trip not-found suggests wanderlog_list_trips", () => {
    const msg = new WanderlogNotFoundError("Trip", "abc").toUserMessage();
    expect(msg).toContain("wanderlog_list_trips");
    expect(msg).toContain("Next steps:");
  });

  it("Place not-found suggests wanderlog_search_places", () => {
    const msg = new WanderlogNotFoundError("Place", "xyz").toUserMessage();
    expect(msg).toContain("wanderlog_search_places");
    expect(msg).toContain("Next steps:");
  });

  it("unknown resource type has no follow-ups and does not crash", () => {
    const e = new WanderlogNotFoundError("Widget", "abc");
    expect(e.followUps).toBeUndefined();
    const msg = e.toUserMessage();
    expect(msg).toContain("Widget");
    expect(msg).not.toContain("Next steps:");
  });

  it("Guide not-found suggests wanderlog_search_guides", () => {
    const msg = new WanderlogNotFoundError("Guide", "abc123").toUserMessage();
    expect(msg).toContain("wanderlog_search_guides");
    expect(msg).toContain("abc123");
    expect(msg).toContain("Next steps:");
  });
});

describe("WanderlogNetworkError follow-ups", () => {
  it("suggests retrying the call", () => {
    const msg = new WanderlogNetworkError("ECONNRESET").toUserMessage();
    expect(msg).toContain("Next steps:");
    expect(msg).toMatch(/Retry/);
  });
});

describe("day resolver — out-of-range errors include follow-up", () => {
  it("points the agent back at wanderlog_get_trip", () => {
    try {
      resolveDay(queenstownTrip, "day 99");
      throw new Error("expected throw");
    } catch (err) {
      const e = err as WanderlogValidationError;
      expect(e).toBeInstanceOf(WanderlogValidationError);
      const msg = e.toUserMessage();
      expect(msg).toContain("wanderlog_get_trip");
      expect(msg).toContain(queenstownTrip.key);
      expect(msg).toContain("Next steps:");
    }
  });
});

describe("loginFailureStatus", () => {
  it("is 502 when Wanderlog errors or can't be reached", () => {
    const serverError = new WanderlogError(
      "Wanderlog server error 502 on /api/user",
      "upstream_error",
      "This is a Wanderlog server issue; try again in a moment.",
    );
    expect(loginFailureStatus(serverError)).toBe(502);
    expect(
      loginFailureStatus(
        new WanderlogNetworkError("Request to GET /api/user failed: fetch failed"),
      ),
    ).toBe(502);
  });

  it("stays 403 for a rejected, missing or malformed session", () => {
    expect(loginFailureStatus(new WanderlogAuthError())).toBe(403);
    expect(
      loginFailureStatus(
        new WanderlogAuthError("No user returned for current session — cookie may be invalid"),
      ),
    ).toBe(403);
    expect(
      loginFailureStatus(
        new WanderlogValidationError("WANDERLOG_COOKIE does not look like a connect.sid cookie"),
      ),
    ).toBe(403);
    expect(
      loginFailureStatus(new WanderlogError("Failed to parse JSON from /api/user", "parse_error")),
    ).toBe(403);
  });
});

/** Everything a caller or agent can observe about each error. These are prompts: pin them. */
describe("error types", () => {
  const cases: [string, WanderlogError, object][] = [
    [
      "a bare error",
      new WanderlogError("boom", "c"),
      { name: "WanderlogError", code: "c", toUserMessage: "boom" },
    ],
    [
      "empty follow-ups",
      new WanderlogError("boom", "c", { followUps: [] }),
      { name: "WanderlogError", code: "c", toUserMessage: "boom" },
    ],
    [
      "hint and follow-ups",
      new WanderlogError("boom", "c", { hint: "h", followUps: ["a", "b"] }),
      { name: "WanderlogError", code: "c", toUserMessage: "boom\n\nh\n\nNext steps:\n• a\n• b" },
    ],
    [
      "auth",
      new WanderlogAuthError(),
      {
        name: "WanderlogAuthError",
        code: "auth_expired",
        toUserMessage:
          "Wanderlog session invalid or expired\n\n" +
          "In your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app).\n\n" +
          "Next steps:\n• Ask the user to do this, then restart Claude (or their MCP app).",
      },
    ],
    [
      "a missing trip",
      new WanderlogNotFoundError("Trip", "k"),
      {
        name: "WanderlogNotFoundError",
        code: "not_found",
        toUserMessage:
          "Trip 'k' not found\n\nUse wanderlog_list_trips to see available trips.\n\n" +
          "Next steps:\n• Call wanderlog_list_trips to find the correct trip_key, then retry this tool with that key.",
      },
    ],
    [
      "a missing place",
      new WanderlogNotFoundError("Place", "p"),
      {
        name: "WanderlogNotFoundError",
        code: "not_found",
        toUserMessage:
          "Place 'p' not found\n\nTry a more specific name or use wanderlog_search_places to find the exact place.\n\n" +
          "Next steps:\n• Call wanderlog_search_places with a broader query to see candidates.\n" +
          "• Retry this tool with a more specific place name (include the city or neighborhood).",
      },
    ],
    [
      "a missing guide",
      new WanderlogNotFoundError("Guide", "g"),
      {
        name: "WanderlogNotFoundError",
        code: "not_found",
        toUserMessage:
          "Guide 'g' not found\n\nUse wanderlog_search_guides to find a valid guide_key for a destination.\n\n" +
          "Next steps:\n• Call wanderlog_search_guides with a destination to discover available guides.",
      },
    ],
    [
      "a missing geo",
      new WanderlogNotFoundError("Geo", "9"),
      {
        name: "WanderlogNotFoundError",
        code: "not_found",
        toUserMessage:
          "Geo '9' not found\n\nName the destination instead of passing its geo id.\n\n" +
          "Next steps:\n• Retry this tool with a destination name.",
      },
    ],
    [
      "another missing resource without an identifier",
      new WanderlogNotFoundError("Block"),
      { name: "WanderlogNotFoundError", code: "not_found", toUserMessage: "Block not found" },
    ],
    [
      "validation",
      new WanderlogValidationError("bad", "h"),
      { name: "WanderlogValidationError", code: "validation", toUserMessage: "bad\n\nh" },
    ],
    [
      "network",
      new WanderlogNetworkError("down"),
      {
        name: "WanderlogNetworkError",
        code: "network",
        toUserMessage:
          "down\n\nCheck your internet connection and that wanderlog.com is reachable.\n\n" +
          "Next steps:\n• Retry the same tool call in a moment.",
      },
    ],
  ];

  it.each(cases)("renders %s", (_case, error, expected) => {
    expect({ name: error.name, code: error.code, toUserMessage: error.toUserMessage() }).toEqual(
      expected,
    );
  });

  it("is not a login outage for a value that isn't a Wanderlog error", () => {
    expect(loginFailureStatus({ code: "upstream_error" })).toBe(403);
  });
});

describe("codeSuffix", () => {
  it.each([
    ["the error's own code", { code: "ERR_X" }, " (ERR_X)"],
    ["its cause's code", { cause: { code: "ECONNRESET" } }, " (ECONNRESET)"],
    ["no code", new Error("text"), ""],
    ["nothing thrown", undefined, ""],
    ["a null cause", { cause: null }, ""],
    ["a numeric ShareDB code", { code: 4001 }, " (4001)"],
    ["a number that is no code", { code: 1.5 }, ""],
    ["a list that only reads as a code", { code: ["ERR_X"] }, ""],
    // Anything but a constant's name could be data, a cookie included
    ["a code that only starts like one", { code: "ERR s%3Asecret" }, ""],
    ["a code that only ends like one", { code: "s%3AERR" }, ""],
  ])("shows %s", (_case, error, suffix) => {
    expect(codeSuffix(error)).toBe(suffix);
  });
});

describe("a rate limit at sign-in", () => {
  it("is Wanderlog's trouble, not the cookie's", () => {
    expect(loginFailureStatus(new WanderlogError("429", "rate_limited"))).toBe(502);
  });
});
