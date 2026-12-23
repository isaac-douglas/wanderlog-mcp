import { once } from "node:events";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type * as ExpressModule from "@modelcontextprotocol/sdk/server/express.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.ts";
import { must } from "../support/must.ts";

// src/http.ts starts on import, so each test imports it afresh. The server it
// asks for on 0.0.0.0 is bound to an ephemeral 127.0.0.1 port instead.

const EXPRESS = "@modelcontextprotocol/sdk/server/express.js";
const TEN_MINUTES = 10 * 60 * 1000;

let fake: FakeWanderlog;
let server: Server | undefined;
let base: string;
let logs: { log: string[]; error: string[]; warn: string[] };
let signals: Map<string, () => void>;
let exits: unknown[];
let listenArgs: unknown[];
let unrefs: number;
let intervals: unknown[];
/** A port to bind instead of an ephemeral one. */
let forcedPort: number;

beforeEach(async () => {
  fake = await FakeWanderlog.start();
  fake.addTrip(queenstownTrip);
  vi.resetModules();
  vi.stubEnv("WANDERLOG_BASE_URL", fake.baseUrl);
  vi.stubEnv("WANDERLOG_WS_BASE_URL", fake.wsBaseUrl);
  vi.stubEnv("WANDERLOG_USER_AGENT", "http-test");
  vi.stubEnv("PORT", undefined);

  logs = { log: [], error: [], warn: [] };
  for (const level of ["log", "error", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation(
      (...parts) => void logs[level].push(parts.join(" ")),
    );
  }
  signals = new Map();
  exits = [];
  listenArgs = [];
  unrefs = 0;
  intervals = [];
  forcedPort = 0;
  const on = process.on.bind(process);
  vi.spyOn(process, "on").mockImplementation((event, listener) => {
    if (event !== "SIGINT" && event !== "SIGTERM") return on(event, listener);
    signals.set(event, listener as () => void);
    return process;
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exits.push(code);
    return undefined as never;
  });

  // Eviction and idle ages run on the fake clock; sockets keep real timers
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const interval = globalThis.setInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation((...args) => {
    intervals.push(args[1]);
    const timer = interval(...args);
    const unref = timer.unref.bind(timer);
    timer.unref = () => (unrefs++, unref());
    return timer;
  });

  vi.doMock(EXPRESS, async (importOriginal) => {
    const actual = await importOriginal<typeof ExpressModule>();
    return {
      createMcpExpressApp: (...options: Parameters<typeof actual.createMcpExpressApp>) => {
        const app = actual.createMcpExpressApp(...options);
        const listen = app.listen.bind(app);
        app.listen = ((port: number, host: string, ready: () => void) => {
          listenArgs = [port, host];
          server = listen(forcedPort, "127.0.0.1", ready);
          return server;
        }) as typeof app.listen;
        return app;
      },
    };
  });
});

afterEach(async () => {
  server?.closeAllConnections();
  server?.close();
  // Closes whatever sockets the cached contexts hold
  signals.get("SIGTERM")?.();
  await fake.close();
  vi.doUnmock(EXPRESS);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function start(): Promise<void> {
  await import("../../src/http.ts");
  const listening = must(server);
  if (!listening.listening) await once(listening, "listening");
  base = `http://127.0.0.1:${String((listening.address() as AddressInfo).port)}`;
}

interface Reply {
  status: number;
  body: unknown;
}

const toolReply = z.object({
  result: z.object({ content: z.array(z.object({ text: z.string() })) }),
});
const errorReply = z.object({ error: z.object({ message: z.string() }) });

async function send(
  path: string,
  { method = "POST", auth = `Bearer ${SESSION_SECRET}` as string | null, body = "" } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  if (auth !== null) headers["Authorization"] = auth;
  const response = await fetch(base + path, { method, headers, body: body || null });
  const text = await response.text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  const parsed: unknown = data.startsWith("{") ? JSON.parse(data) : data;
  return { status: response.status, body: parsed };
}

const rpc = (method: string, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const callTool = (name: string, args: object = {}) => rpc("tools/call", { name, arguments: args });
const listTrips = (options: { auth?: string | null; path?: string } = {}) =>
  send(options.path ?? "/mcp", { body: callTool("wanderlog_list_trips"), ...options });
const logins = () => fake.requestsTo("/api/user").length;
const failure = (message: string) => ({
  jsonrpc: "2.0",
  error: { code: -32000, message },
  id: null,
});

const NO_AUTH = failure(
  "Missing Authorization header. Set Bearer token to your Wanderlog connect.sid cookie value.",
);
const internalError = {
  jsonrpc: "2.0",
  error: { code: -32603, message: "Internal server error" },
  id: null,
};

describe("HTTP server startup", () => {
  it.each([
    [undefined, 3000],
    ["8123", 8123],
  ])("with PORT=%s listens on port %i of every interface", async (port, expected) => {
    vi.stubEnv("PORT", port);
    await start();

    expect(listenArgs).toEqual([expected, "0.0.0.0"]);
    expect(logs.log).toEqual([`[wanderdog] HTTP server listening on 0.0.0.0:${String(expected)}`]);
    expect([...signals.keys()]).toEqual(["SIGINT", "SIGTERM"]);
    // The eviction timer must not keep the process alive
    expect(unrefs).toBe(1);
    expect(intervals).toEqual([2 * 60 * 1000]);
    // The SDK must be told of the public bind, so that it warns of the missing Host check
    expect(logs.warn).toEqual([expect.stringContaining("0.0.0.0")]);
  });

  it("answers the health check for any Host, as a hosting platform sends its own", async () => {
    await start();

    const status = await new Promise((resolve) => {
      httpRequest(`${base}/health`, { headers: { Host: "wanderdog.fly.dev" } }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on("end", () => {
          resolve([res.statusCode, body]);
        });
      }).end();
    });

    expect(status).toEqual([200, '{"status":"ok"}']);
    expect(logins()).toBe(0);
  });

  it("exits 1 when the server cannot be built", async () => {
    vi.doMock(EXPRESS, () => ({
      createMcpExpressApp: () => {
        throw new Error("no app");
      },
    }));
    await import("../../src/http.ts");
    await vi.waitFor(() => {
      expect(exits).toEqual([1]);
    });

    expect(logs.error[0]).toMatch(/^\[wanderdog\] fatal: Error: no app\n {4}at /);
  });

  it("reports a fatal value that has no stack", async () => {
    vi.doMock(EXPRESS, () => ({
      createMcpExpressApp: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- a thrown non-Error is the case under test
        throw { toString: (): string => "bare" };
      },
    }));
    await import("../../src/http.ts");
    await vi.waitFor(() => {
      expect(exits).toEqual([1]);
    });

    expect(logs.error).toEqual(["[wanderdog] fatal: bare"]);
  });

  // Express 5 hands listen errors to the callback, which ignores them
  it.fails("exits 1 instead of claiming to listen when the port is taken", async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    forcedPort = (holder.address() as AddressInfo).port;
    try {
      await import("../../src/http.ts");
      await once(must(server), "error");

      expect(exits).toEqual([1]);
      expect(logs.log).toEqual([]);
    } finally {
      holder.close();
    }
  });
});

describe("HTTP authentication", () => {
  beforeEach(start);

  it.each([
    ["no credentials", "/mcp", null],
    ["another scheme", "/mcp", `Basic ${SESSION_SECRET}`],
    ["a scheme that only ends in Bearer", "/mcp", `NotBearer ${SESSION_SECRET}`],
    ["an empty token parameter", "/mcp?token=", null],
    ["Bearer with no space", "/mcp", `Bearer${SESSION_SECRET}`],
  ])("answers 401 to %s", async (_case, path, auth) => {
    await expect(listTrips({ path, auth })).resolves.toEqual({ status: 401, body: NO_AUTH });
    expect(fake.requests).toEqual([]);
  });

  it.each(["GET", "DELETE"])("requires credentials for %s too", async (method) => {
    await expect(send("/mcp", { method, auth: null })).resolves.toEqual({
      status: 401,
      body: NO_AUTH,
    });
  });

  it.each([
    ["a Bearer header", "/mcp", `Bearer ${SESSION_SECRET}`],
    ["a lower-case scheme and extra spaces", "/mcp", `bearer    ${SESSION_SECRET}`],
    ["a full cookie", "/mcp", `Bearer connect.sid=${SESSION_SECRET}`],
    ["the token parameter", `/mcp?token=${encodeURIComponent(SESSION_SECRET)}`, null],
    [
      "the token parameter beside another scheme",
      `/mcp?token=${encodeURIComponent(SESSION_SECRET)}`,
      "Basic x",
    ],
    ["the header over the parameter", "/mcp?token=s%253Aother", `Bearer ${SESSION_SECRET}`],
  ])("accepts %s", async (_case, path, auth) => {
    const { status, body } = await listTrips({ path, auth });

    expect(status).toBe(200);
    expect(must(toolReply.parse(body).result.content[0]).text).toContain(queenstownTrip.key);
    expect(logs.error).toEqual([]);
    expect(fake.problems).toEqual([]);
  });

  it.each([
    [
      "a cookie Wanderlog does not know",
      "Bearer s%3Astale",
      null,
      403,
      "Authentication failed",
      "auth failed",
      "No user returned for current session — cookie may be invalid\n",
    ],
    [
      "a malformed cookie",
      "Bearer nonsense",
      null,
      403,
      "Authentication failed",
      "auth failed",
      "WANDERLOG_COOKIE does not look like a connect.sid cookie\n",
    ],
    [
      "a 401 from Wanderlog",
      `Bearer ${SESSION_SECRET}`,
      401,
      403,
      "Authentication failed",
      "auth failed",
      "Wanderlog session invalid or expired\n",
    ],
    [
      "a Wanderlog outage",
      `Bearer ${SESSION_SECRET}`,
      503,
      502,
      "Wanderlog unavailable",
      "login check failed",
      "Wanderlog server error 503 on GET /api/user\n",
    ],
  ])("refuses %s", async (_case, auth, fault, status, label, logLabel, message) => {
    if (fault) fake.failNextRequest("/api/user", fault);

    const reply = await listTrips({ auth });

    expect(reply.status).toBe(status);
    const detail = errorReply.parse(reply.body).error.message.slice(`${label}: `.length);
    expect(detail.startsWith(message)).toBe(true);
    expect(reply.body).toEqual(failure(`${label}: ${detail}`));
    expect(logs.error).toEqual([`[wanderdog] ${logLabel}: ${detail}`]);
  });

  it("reports an unexpected login error by its message", async () => {
    const { RestClient } = await import("../../src/transport/rest.js");
    vi.spyOn(RestClient.prototype, "getUser").mockRejectedValue(new TypeError("boom"));

    await expect(listTrips()).resolves.toEqual({
      status: 403,
      body: failure("Authentication failed: boom"),
    });
    expect(logs.error).toEqual(["[wanderdog] auth failed: boom"]);
  });

  // fetch quotes a header value it rejects
  it("does not echo a token containing a line break", async () => {
    const reply = await listTrips({ path: "/mcp?token=s%3Aleaky%0Asecond", auth: null });

    expect(reply.status).toBe(403);
    expect(fake.requests).toEqual([]);
    expect(JSON.stringify(reply.body) + logs.error.join()).not.toContain("leaky");
  });
});

describe("HTTP per-user contexts", () => {
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const readTrip = () =>
    send("/mcp", { body: callTool("wanderlog_get_trip", { trip_key: queenstownTrip.key }) });
  /** Gives the server time to act on a close it has been sent. */
  const settle = () =>
    vi.waitFor(() => {
      expect(fake.connectionCount).toBe(0);
    });

  beforeEach(start);

  it("logs in once and reuses the session for the same cookie in any form", async () => {
    await listTrips();
    await listTrips({ auth: `Bearer connect.sid=${SESSION_SECRET}` });

    expect(logins()).toBe(1);
  });

  it("never serves one cookie's session to another", async () => {
    await listTrips();

    await expect(listTrips({ auth: "Bearer s%3Aintruder" })).resolves.toMatchObject({
      status: 403,
    });
    expect(logins()).toBe(2);
  });

  it("logs in once for requests that arrive together", async () => {
    const { RestClient } = await import("../../src/transport/rest.js");
    let finish!: () => void;
    const getUser = vi.spyOn(RestClient.prototype, "getUser").mockImplementation(
      () =>
        new Promise(
          (resolve) =>
            (finish = () => {
              resolve({ id: 1, username: "u" });
            }),
        ),
    );
    let arrived = 0;
    must(server).on("request", () => arrived++);

    // DELETE has no body to parse, so its handler runs as soon as it arrives
    const both = [send("/mcp", { method: "DELETE" }), send("/mcp", { method: "DELETE" })];
    await vi.waitFor(() => {
      expect(arrived).toBe(2);
    });
    expect(getUser).toHaveBeenCalledTimes(1);
    finish();

    expect((await Promise.all(both)).map((reply) => reply.status)).toEqual([200, 200]);
  });

  it("tries again after a failed login", async () => {
    fake.failNextRequest("/api/user", 503);
    await expect(listTrips()).resolves.toMatchObject({ status: 502 });

    await expect(listTrips()).resolves.toMatchObject({ status: 200 });
    expect(logins()).toBe(2);
  });

  it("closes and forgets a session idle for more than ten minutes", async () => {
    await readTrip();
    expect(fake.connectionCount).toBe(1);

    await advance(TEN_MINUTES);
    await listTrips();
    expect([logins(), fake.connectionCount]).toEqual([1, 1]);

    await advance(TEN_MINUTES + 2 * 60 * 1000);
    await settle();
    await listTrips();
    expect(logins()).toBe(2);
  });

  it("counts idle time from the last use, not from the login", async () => {
    await readTrip();
    await advance(8 * 60 * 1000);
    await listTrips();
    await advance(8 * 60 * 1000);

    await listTrips();
    expect([logins(), fake.connectionCount]).toEqual([1, 1]);
  });

  it("checks for idle sessions every two minutes", async () => {
    await advance(60 * 1000);
    await readTrip();
    expect(fake.connectionCount).toBe(1);

    // Idle for 11 minutes at the 12-minute check
    await advance(TEN_MINUTES + 60 * 1000);

    await settle();
  });

  it.each(["SIGINT", "SIGTERM"])("closes every session's sockets on %s", async (signal) => {
    await readTrip();
    expect(fake.connectionCount).toBe(1);

    must(signals.get(signal))();

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(logs.log.at(-1)).toBe(`[wanderdog] ${signal} received, shutting down`);
    await settle();
  });

  it("builds the context from the request's cookie and the environment", async () => {
    const { RestClient } = await import("../../src/transport/rest.js");
    const configs: unknown[] = [];
    vi.spyOn(RestClient.prototype, "getUser").mockImplementation(function (this: object) {
      configs.push((this as { config: unknown }).config);
      return Promise.resolve({ id: 1, username: "u" });
    });

    await send("/mcp", { method: "DELETE", auth: "Bearer s%3Aone" });
    for (const name of ["BASE_URL", "WS_BASE_URL", "USER_AGENT"]) {
      vi.stubEnv(`WANDERLOG_${name}`, undefined);
    }
    await send("/mcp", { method: "DELETE", auth: "Bearer s%3Atwo" });

    expect(configs).toEqual([
      {
        cookieHeader: "connect.sid=s%3Aone",
        baseUrl: fake.baseUrl,
        wsBaseUrl: fake.wsBaseUrl,
        userAgent: "http-test",
      },
      {
        cookieHeader: "connect.sid=s%3Atwo",
        baseUrl: "https://wanderlog.com",
        wsBaseUrl: "wss://wanderlog.com",
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
      },
    ]);
  });
});

describe("HTTP MCP requests", () => {
  beforeEach(start);

  it("serves MCP statelessly, closing each request's server afterwards", async () => {
    const closeServer = vi.spyOn(McpServer.prototype, "close");
    const closeTransport = vi.spyOn(StreamableHTTPServerTransport.prototype, "close");

    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SESSION_SECRET}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: rpc("tools/list"),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(await response.text()).toContain('"name":"wanderlog_list_trips"');
    await vi.waitFor(() => {
      expect(closeServer).toHaveBeenCalledOnce();
    });
    expect(closeTransport).toHaveBeenCalled();
    expect(logs.error).toEqual([]);
  });

  it("rejects a body that is not JSON", async () => {
    const { status } = await send("/mcp", { body: "{nope" });

    expect(status).toBe(400);
  });

  it.each([
    ["/mcp", "PUT"],
    ["/elsewhere", "POST"],
  ])("has no route for %s with %s", async (path, method) => {
    await expect(send(path, { method })).resolves.toMatchObject({ status: 404 });
  });

  it("answers 500, without the detail, when handling fails", async () => {
    vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest").mockRejectedValue(
      new Error("kaput"),
    );

    await expect(listTrips()).resolves.toEqual({ status: 500, body: internalError });
    expect(logs.error).toHaveLength(1);
    expect(logs.error[0]).toMatch(/^\[wanderdog\] error handling request: Error: kaput/);
  });

  it("leaves a response that already started alone when handling then fails", async () => {
    const closeServer = vi.spyOn(McpServer.prototype, "close");
    vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest").mockImplementation(
      (_req, res) => {
        res.writeHead(202).end("partial");
        return Promise.reject(new Error("late"));
      },
    );

    await expect(listTrips()).resolves.toEqual({ status: 202, body: "partial" });
    expect(logs.error).toHaveLength(1);
    expect(logs.error[0]).toMatch(/^\[wanderdog\] error handling request: Error: late/);
    await vi.waitFor(() => {
      expect(closeServer).toHaveBeenCalled();
    });
  });

  it("logs, rather than crashes on, a failure to close a request", async () => {
    vi.spyOn(McpServer.prototype, "close").mockRejectedValue(new Error("stuck"));

    await expect(listTrips()).resolves.toMatchObject({ status: 200 });

    await vi.waitFor(() => {
      expect(logs.error).toHaveLength(1);
    });
    expect(logs.error[0]).toMatch(/^\[wanderdog\] error closing request: Error: stuck/);
  });

  // handleRequest only returns once the stream ends, after "close" has already fired
  it.fails("closes the server of a GET stream the client drops", async () => {
    const closeServer = vi.spyOn(McpServer.prototype, "close");
    const dropped = new Promise((resolve) => {
      must(server).once("request", (_req, res: ServerResponse) => res.once("close", resolve));
    });
    const abort = new AbortController();
    const response = await fetch(`${base}/mcp`, {
      headers: { Authorization: `Bearer ${SESSION_SECRET}`, Accept: "text/event-stream" },
      signal: abort.signal,
    });
    expect(response.status).toBe(200);

    abort.abort();
    await dropped;
    await new Promise((resolve) => setImmediate(resolve));

    expect(closeServer).toHaveBeenCalled();
  });
});
