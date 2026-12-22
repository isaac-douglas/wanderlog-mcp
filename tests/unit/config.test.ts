import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, normalizeCookie } from "../../src/config.ts";
import { WanderlogValidationError } from "../../src/errors.ts";

describe("normalizeCookie", () => {
  it("wraps a bare s%3A... value in connect.sid=", () => {
    const result = normalizeCookie("s%3AabcDEF123.signature");
    expect(result).toBe("connect.sid=s%3AabcDEF123.signature");
  });

  it("wraps a bare s: value (unencoded) in connect.sid=", () => {
    const result = normalizeCookie("s:abcDEF123.signature");
    expect(result).toBe("connect.sid=s:abcDEF123.signature");
  });

  it("passes through a full connect.sid=... value", () => {
    const input = "connect.sid=s%3AabcDEF123.signature";
    expect(normalizeCookie(input)).toBe(input);
  });

  it("passes through a multi-cookie header", () => {
    const input = "connect.sid=s%3AabcDEF123.signature; other=value";
    expect(normalizeCookie(input)).toBe(input);
  });

  it("trims leading and trailing whitespace", () => {
    expect(normalizeCookie("  s%3Axyz.sig  ")).toBe("connect.sid=s%3Axyz.sig");
  });

  it("rejects empty strings", () => {
    expect(() => normalizeCookie("")).toThrow(WanderlogValidationError);
    expect(() => normalizeCookie("   ")).toThrow(WanderlogValidationError);
  });

  it("rejects values that don't look like connect.sid cookies", () => {
    expect(() => normalizeCookie("random garbage")).toThrow(WanderlogValidationError);
    expect(() => normalizeCookie("jwt=eyJhbGci...")).toThrow(WanderlogValidationError);
  });
});

describe("loadConfig", () => {
  it("loads with WANDERLOG_COOKIE set", () => {
    const config = loadConfig({
      WANDERLOG_COOKIE: "s%3Atest.signature",
    } as NodeJS.ProcessEnv);

    expect(config.cookieHeader).toBe("connect.sid=s%3Atest.signature");
    expect(config.baseUrl).toBe("https://wanderlog.com");
    expect(config.wsBaseUrl).toBe("wss://wanderlog.com");
    expect(config.userAgent).toContain("Mozilla");
  });

  it("throws actionable error when WANDERLOG_COOKIE is missing", () => {
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).toThrow(WanderlogValidationError);
  });

  it("allows base URL override", () => {
    const config = loadConfig({
      WANDERLOG_COOKIE: "s%3Atest.sig",
      WANDERLOG_BASE_URL: "https://staging.wanderlog.com",
    } as NodeJS.ProcessEnv);

    expect(config.baseUrl).toBe("https://staging.wanderlog.com");
  });
});

describe("loadConfig values and messages", () => {
  afterEach(() => vi.unstubAllEnvs());

  const COOKIE = "s%3Atest.sig";

  it("takes every setting from the process environment by default", () => {
    vi.stubEnv("WANDERLOG_COOKIE", ` ${COOKIE}\n`);
    vi.stubEnv("WANDERLOG_BASE_URL", "http://base");
    vi.stubEnv("WANDERLOG_WS_BASE_URL", "ws://base");
    vi.stubEnv("WANDERLOG_USER_AGENT", "agent");
    vi.stubEnv("WANDERLOG_DEFAULT_CURRENCY", "THB");

    expect(loadConfig()).toEqual({
      cookieHeader: `connect.sid=${COOKIE}`,
      baseUrl: "http://base",
      wsBaseUrl: "ws://base",
      userAgent: "agent",
      defaultCurrency: "THB",
    });
  });

  it("defaults to wanderlog.com with a browser user agent and no currency", () => {
    expect(loadConfig({ WANDERLOG_COOKIE: COOKIE })).toEqual({
      cookieHeader: `connect.sid=${COOKIE}`,
      baseUrl: "https://wanderlog.com",
      wsBaseUrl: "wss://wanderlog.com",
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
      defaultCurrency: undefined,
    });
  });

  it.each([
    [
      "unset",
      () => loadConfig({}),
      "WANDERLOG_COOKIE environment variable is not set",
      "Set WANDERLOG_COOKIE in your MCP config. See README for how to capture the cookie.",
    ],
    [
      "blank",
      () => normalizeCookie("  "),
      "WANDERLOG_COOKIE is empty",
      "Set WANDERLOG_COOKIE to the connect.sid cookie value from wanderlog.com.",
    ],
    [
      "not a session cookie",
      () => normalizeCookie("xs%3Aabc s:"),
      "WANDERLOG_COOKIE does not look like a connect.sid cookie",
      "Expected a value starting with 's%3A' or 'connect.sid=s%3A'. Copy the exact value from DevTools → Application → Cookies → wanderlog.com → connect.sid.",
    ],
  ])("explains how to fix a cookie that is %s", (_case, run, message, hint) => {
    expect(run).toThrow(expect.objectContaining({ message, hint }));
  });
});
