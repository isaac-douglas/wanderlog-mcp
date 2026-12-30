import { once } from "node:events";
import {
  createServer,
  request as httpRequest,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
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
  // The exit comes a turn later, and must not land in the next test
  const exited = exits.length;
  signals.get("SIGTERM")?.();
  await vi.waitFor(() => {
    if (signals.has("SIGTERM") && exits.length === exited) throw new Error("still running");
  });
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

  it("exits 1 instead of claiming to listen when the port is taken", async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    forcedPort = (holder.address() as AddressInfo).port;
    try {
      await import("../../src/http.ts");
      await once(must(server), "error");

      expect(exits).toEqual([1]);
      expect(logs.log).toEqual([]);
      expect(logs.error).toEqual([
        expect.stringMatching(
          /^\[wanderdog\] fatal: cannot listen on 0\.0\.0\.0:\d+: .*EADDRINUSE/,
        ),
      ]);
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
      500,
      502,
      "Wanderlog unavailable",
      "login check failed",
      "Wanderlog server error 500 on GET /api/user\n",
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
  // In steps of a heartbeat, with time to hear each pong
  const advance = async (ms: number) => {
    for (let left = ms; left > 0; left -= 30_000) {
      await vi.advanceTimersByTimeAsync(Math.min(left, 30_000));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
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
    fake.failNextRequest("/api/user", 500);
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
    const handled = vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest");
    handled.mockImplementation((_req, res) => {
      res.writeHead(202).end("partial");
      return Promise.reject(new Error("late"));
    });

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

  it("closes the server of a GET stream the client drops", async () => {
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
    await vi.waitFor(() => {
      expect(closeServer).toHaveBeenCalled();
    });
  });
});

/** Sends a request whose Host and Origin fetch would not let us choose. */
function raw(
  path: string,
  headers: Record<string, string>,
  body = callTool("wanderlog_list_trips"),
): Promise<{ status: number | undefined; text: string }> {
  return new Promise((resolve) => {
    const request = httpRequest(
      `${base}${path}`,
      {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${SESSION_SECRET}`,
          "Content-Type": "application/json",
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => (text += chunk.toString()));
        res.on("end", () => {
          resolve({ status: res.statusCode, text });
        });
      },
    );
    request.end(body);
  });
}

const refusal = (message: string) => JSON.stringify(failure(message));

describe("HTTP hardening", () => {
  it("leaves the health check open to any web page", async () => {
    await start();

    const health = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example" } });

    expect(health.status).toBe(200);
  });

  it.each(["https://evil.example", "null", "http://localhost.evil.example"])(
    "refuses a request from the web page at %s, before signing in",
    async (origin) => {
      await start();

      await expect(raw("/mcp", { Origin: origin })).resolves.toEqual({
        status: 403,
        text: refusal("Requests from this Origin are not allowed"),
      });
      expect(logins()).toBe(0);
    },
  );

  it.each([
    "http://localhost:6274",
    "http://127.0.0.1",
    "https://[::1]:8443",
    "https://app.example",
    "https://other.example",
  ])("accepts a request from %s", async (origin) => {
    vi.stubEnv("WANDERLOG_ALLOWED_ORIGINS", " https://app.example, https://other.example ,");
    await start();

    await expect(raw("/mcp", { Origin: origin })).resolves.toMatchObject({ status: 200 });
  });

  it("answers only the named hosts when some are named, but its health check to all", async () => {
    vi.stubEnv("WANDERLOG_ALLOWED_HOSTS", "mcp.example,127.0.0.1");
    await start();

    await expect(raw("/mcp", { Host: "rebound.example" })).resolves.toMatchObject({ status: 403 });
    await expect(raw("/mcp", { Host: "mcp.example" })).resolves.toMatchObject({ status: 200 });
    await expect(raw("/health", { Host: "anything.example" })).resolves.toMatchObject({
      status: 404,
    });
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
  });

  it("binds the address asked for", async () => {
    vi.stubEnv("HOST", "127.0.0.1");
    await start();

    expect(listenArgs).toEqual([3000, "127.0.0.1"]);
    expect(logs.log).toEqual(["[wanderdog] HTTP server listening on 127.0.0.1:3000"]);
  });

  it.each([
    ["not JSON", "{nope", 400, "Request body is not valid JSON"],
    ["too large", JSON.stringify("x".repeat(200_000)), 413, "Request body is too large"],
  ])("says, and nothing more, that a body is %s", async (_case, body, status, message) => {
    await start();

    await expect(raw("/mcp", {}, body)).resolves.toEqual({ status, text: refusal(message) });
    expect(logs.error).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ["encoding", { "Content-Encoding": "compress" }],
    ["charset", { "Content-Type": "application/json; charset=latin9" }],
  ])("answers 415 to an unsupported %s, logging nothing", async (_case, headers) => {
    await start();

    await expect(raw("/mcp", headers)).resolves.toEqual({
      status: 415,
      text: refusal("Request body encoding or charset is not supported"),
    });
    expect(logs.error).toEqual([]);
  });

  it("answers another unreadable request with its status alone", async () => {
    await start();

    await expect(raw("/mcp", { "Content-Encoding": "gzip" }, "not gzip")).resolves.toEqual({
      status: 400,
      text: refusal("Request body is not valid JSON"),
    });
    expect(logs.error).toEqual([]);
  });

  it("looks for overdue requests every second, so that the limit is the limit", async () => {
    await start();

    expect(must(server)).toMatchObject({ connectionsCheckingInterval: 1000 });
  });

  it("shows no stack when a request fails before it is handled", async () => {
    await start();
    vi.spyOn(McpServer.prototype, "registerTool").mockImplementation(() => {
      throw new Error("kaput");
    });

    await expect(raw("/mcp", {})).resolves.toEqual({
      status: 500,
      text: JSON.stringify(internalError),
    });
    expect(logs.error).toEqual([
      expect.stringMatching(/^\[wanderdog\] error handling request: Error: kaput/),
    ]);
  });

  it("limits how long a request may take to arrive", async () => {
    await start();

    expect([must(server).headersTimeout, must(server).requestTimeout]).toEqual([15_000, 30_000]);
  });

  const remove = (cookie: string) =>
    send("/mcp", { method: "DELETE", auth: `Bearer s%3A${cookie}` });

  it("asks Wanderlog about a refused cookie once a minute", async () => {
    await start();

    const first = await remove("stale");
    await vi.advanceTimersByTimeAsync(59_999);
    await expect(remove("stale")).resolves.toEqual(first);
    expect([first.status, logins()]).toEqual([403, 1]);

    await vi.advanceTimersByTimeAsync(1);
    await remove("stale");
    expect(logins()).toBe(2);
  });

  it("remembers no more than a thousand refused cookies", async () => {
    const { RestClient } = await import("../../src/transport/rest.js");
    const { WanderlogAuthError } = await import("../../src/errors.js");
    const getUser = vi
      .spyOn(RestClient.prototype, "getUser")
      .mockRejectedValue(new WanderlogAuthError());
    await start();

    const first = await remove("0");
    for (let i = 1; i < 1000; i++) await remove(String(i));
    // One past the limit is answered like any other
    await expect(remove("1000")).resolves.toEqual(first);
    getUser.mockClear();
    await remove("1");
    expect(getUser).not.toHaveBeenCalled();
    await remove("0");
    expect(getUser).toHaveBeenCalledOnce();
  }, 60_000);

  /** Signs any cookie in, as the user its number names; "u" cookies are all one user. */
  async function anyCookie() {
    const { RestClient } = await import("../../src/transport/rest.js");
    return vi.spyOn(RestClient.prototype, "getUser").mockImplementation(function (this: object) {
      const { cookieHeader } = (this as { config: { cookieHeader: string } }).config;
      const own = /s%3A(\d+)$/.exec(cookieHeader)?.[1];
      return Promise.resolve({ id: own === undefined ? 1 : 1000 + Number(own), username: "u" });
    });
  }
  async function closures() {
    const { ShareDBPool } = await import("../../src/transport/sharedb.js");
    return vi.spyOn(ShareDBPool.prototype, "closeAll");
  }
  /** Leaves every request unanswered until the returned function is called. */
  function holdRequests() {
    const held: ServerResponse[] = [];
    const handled = vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest");
    handled.mockImplementation((_req, res) => {
      held.push(res);
      return Promise.resolve();
    });
    const finish = () => {
      for (const res of held.splice(0)) res.writeHead(200).end();
    };
    return { held, finish, handled };
  }
  /** A tool call's kind of request: only a POST holds its session. */
  const post = (cookie: string) => send("/mcp", { auth: `Bearer s%3A${cookie}` });
  const busy = {
    status: 503,
    body: failure("The server is busy with other sessions. Retry in a moment."),
  };

  it("keeps at most a hundred sessions, dropping the one unused longest", async () => {
    const getUser = await anyCookie();
    const closeAll = await closures();
    await start();

    for (let i = 0; i < 100; i++) await remove(String(i));
    await remove("0");
    expect(closeAll).not.toHaveBeenCalled();
    await remove("100");
    expect(closeAll).toHaveBeenCalledOnce();
    const dropped = closeAll.mock.contexts[0] as { get: (key: string) => unknown };
    expect(() => dropped.get("trip")).toThrow(
      expect.objectContaining({ message: "This session was closed", code: "ws_closed" }) as Error,
    );

    getUser.mockClear();
    await remove("0");
    expect(getUser).not.toHaveBeenCalled();
    await remove("1");
    expect(getUser).toHaveBeenCalledOnce();
  }, 60_000);

  it("has one session for a login, whatever else its cookie header says", async () => {
    const getUser = await anyCookie();
    const closeAll = await closures();
    await start();

    for (let i = 0; i < 5; i++) {
      await send("/mcp", { method: "DELETE", auth: `Bearer connect.sid=s%3A7; v=${String(i)}` });
    }
    await send("/mcp", { method: "DELETE", auth: "Bearer theme=dark; connect.sid=s%3A7" });

    expect(getUser).toHaveBeenCalledOnce();
    expect(getUser.mock.contexts[0]).toMatchObject({
      config: { cookieHeader: "connect.sid=s%3A7" },
    });
    expect(closeAll).not.toHaveBeenCalled();
  });

  it("refuses a header that only seems to hold the session cookie", async () => {
    await start();

    const response = await send("/mcp", { method: "DELETE", auth: "Bearer xconnect.sid=s%3A7" });

    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).toContain(
      "WANDERLOG_COOKIE does not look like a connect.sid cookie",
    );
    expect(fake.requests).toEqual([]);
  });

  it("gives one user three sessions, and no one else's room", async () => {
    const getUser = await anyCookie();
    const closeAll = await closures();
    await start();
    await remove("9");

    for (const name of ["ua", "ub", "uc"]) await remove(name);
    expect(closeAll).not.toHaveBeenCalled();
    await remove("ud");
    expect(closeAll).toHaveBeenCalledOnce();

    getUser.mockClear();
    for (const name of ["9", "ub", "uc", "ud"]) await remove(name);
    expect(getUser).not.toHaveBeenCalled();
  });

  it.each([
    ["one user's three", (i: number) => `u${"abcdef"[i] ?? ""}`, 3],
    ["all hundred", (i: number) => String(i), 100],
  ])(
    "answers 503 while %s sessions are busy, and serves again after",
    async (_case, name, n) => {
      await anyCookie();
      const closeAll = await closures();
      await start();
      const { held, finish } = holdRequests();

      const waiting = Array.from({ length: n }, (_, i) => post(name(i)));
      // A hundred logins can take longer than waitFor allows by default
      await vi.waitFor(
        () => {
          expect(held).toHaveLength(n);
        },
        { timeout: 30_000 },
      );
      const response = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer s%3A${name(n === 100 ? 100 : n)}` },
      });
      expect([response.status, response.headers.get("retry-after")]).toEqual([503, "5"]);
      await expect(response.json()).resolves.toEqual(busy.body);
      expect(closeAll).not.toHaveBeenCalled();

      finish();
      await Promise.all(waiting);
      const after = post(name(n === 100 ? 100 : n));
      await vi.waitFor(() => {
        expect(held).toHaveLength(1);
      });
      finish();
      await expect(after).resolves.toMatchObject({ status: 200 });
    },
    60_000,
  );

  it("keeps a session whose call outlives its client, idle or crowded", async () => {
    const getUser = await anyCookie();
    const closeAll = await closures();
    await start();
    let arrived!: () => void;
    let release!: () => void;
    const received = new Promise<void>((resolve) => (arrived = resolve));
    fake.beforeNextOp(() => {
      arrived();
      return new Promise<void>((resolve) => (release = resolve));
    });
    const abort = new AbortController();
    const call = fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SESSION_SECRET}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: callTool("wanderlog_add_note", { trip_key: queenstownTrip.key, text: "Bring a coat" }),
      signal: abort.signal,
    })
      .then((response) => response.text())
      .catch(() => "gone");
    await received;
    abort.abort();
    await call;

    // The mocked sign-in gives this cookie user 1, as it does the "u" cookies
    for (const name of ["ua", "ub", "uc", "ud"]) await remove(name);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES + 2 * 60 * 1000);
    getUser.mockClear();
    await send("/mcp", { method: "DELETE" });
    expect(getUser).not.toHaveBeenCalled();

    release();
    await vi.waitFor(() => {
      expect(JSON.stringify(fake.trip(queenstownTrip.key))).toContain("Bring a coat");
    });
    // Idle now, so the next sweep takes it
    closeAll.mockClear();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES + 2 * 60 * 1000);
    expect(closeAll).toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(fake.connectionCount).toBe(0);
    });
  });

  it.each(["new", "already open"])(
    "keeps a session until the last request on it ends, the login %s",
    async (state) => {
      const getUser = await anyCookie();
      await start();
      if (state === "already open") await remove("ua");
      // The sign-in is not answered until both requests are waiting for it
      if (state === "new") {
        let read = 0;
        must(server).on("request", (req: IncomingMessage) => req.on("end", () => read++));
        getUser.mockImplementationOnce(async () => {
          await vi.waitFor(() => {
            expect(read).toBe(2);
          });
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { id: 1, username: "u" };
        });
      }
      const { held, finish } = holdRequests();
      const arrive = async (n: number) => {
        await vi.waitFor(() => {
          expect(held).toHaveLength(n);
        });
      };

      const first = post("ua");
      const second = post("ua");
      await arrive(2);
      must(held.shift()).writeHead(200).end();
      await Promise.race([first, second]);
      // A request that is not a POST lets go once, not twice
      const other = remove("ua");
      await arrive(2);
      must(held.pop()).writeHead(200).end();
      await other;
      const rest = [post("ub"), post("uc")];
      await arrive(3);

      await expect(post("ud")).resolves.toEqual(busy);
      finish();
      await Promise.all([first, second, ...rest]);
    },
  );

  it("counts a session's idle time from the end of its last request", async () => {
    const getUser = await anyCookie();
    await start();
    const { held, finish, handled } = holdRequests();
    const long = post("ua");
    await vi.waitFor(() => {
      expect(held).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    /** Serves a request at once, leaving the first one held. */
    const serve = async (cookie: string) => {
      const reply = remove(cookie);
      await vi.waitFor(() => {
        expect(held).toHaveLength(2);
      });
      must(held.pop()).writeHead(200).end();
      await reply;
    };
    await serve("ub");
    await serve("uc");
    finish();
    await long;

    // ub is now the longest unused, and ua is not due to be swept
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    handled.mockRestore();
    await remove("ud");
    getUser.mockClear();
    await remove("ua");
    expect(getUser).not.toHaveBeenCalled();
    await remove("ub");
    expect(getUser).toHaveBeenCalledOnce();
  });

  it("lets go of a session when the server for its request cannot be built", async () => {
    await anyCookie();
    const closeAll = await closures();
    await start();
    vi.spyOn(McpServer.prototype, "registerTool").mockImplementationOnce(() => {
      throw new Error("no tools");
    });

    await expect(post("ua")).resolves.toMatchObject({ status: 500 });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES + 2 * 60 * 1000);

    expect(closeAll).toHaveBeenCalledOnce();
  });

  it("lets a GET stream, which calls nothing, hold no session", async () => {
    await anyCookie();
    await start();
    const abort = new AbortController();
    for (const name of ["ua", "ub", "uc"]) {
      await fetch(`${base}/mcp`, {
        headers: { Authorization: `Bearer s%3A${name}`, Accept: "text/event-stream" },
        signal: abort.signal,
      });
    }

    await expect(remove("ud")).resolves.toMatchObject({ status: 200 });
    abort.abort();
  });
});
