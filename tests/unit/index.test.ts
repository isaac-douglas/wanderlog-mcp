import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.ts";
import { must } from "../support/must.ts";

// src/index.ts starts on import, so each test imports it afresh with the process
// boundary (stdio, signals, exit, stderr) replaced.

let fake: FakeWanderlog;
let stderr: string[];
/** Anything here would corrupt the MCP frames a real client reads. */
let stdout: unknown[];
let exits: unknown[];
let signals: Map<string, () => void>;
/** What the entry point listens for on the real stdio streams, kept off them. */
let streams: Map<string, () => void>;
let client: Client;
let connected: Promise<void>;
let serverTransport: InMemoryTransport;

beforeEach(async () => {
  fake = await FakeWanderlog.start();
  fake.addTrip(queenstownTrip);
  vi.resetModules();
  vi.stubEnv("WANDERLOG_COOKIE", SESSION_SECRET);
  vi.stubEnv("WANDERLOG_BASE_URL", fake.baseUrl);
  vi.stubEnv("WANDERLOG_WS_BASE_URL", fake.wsBaseUrl);

  stderr = [];
  stdout = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(chunk);
    return true;
  });
  // vitest's console does not go through process.stdout
  for (const method of ["log", "info", "debug", "dir", "table"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => void stdout.push(parts));
  }
  exits = [];
  signals = new Map();
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  // A real exit never returns. Only the startup failure has code after it to stop.
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exits.push(code);
    if (exits.length === 1 && stderr.at(-1)?.includes("startup failed")) throw new Error("exit");
    return undefined as never;
  });
  const on = process.on.bind(process);
  vi.spyOn(process, "on").mockImplementation((event, listener) => {
    if (event !== "SIGINT" && event !== "SIGTERM") return on(event, listener);
    signals.set(event, listener as () => void);
    return process;
  });

  streams = new Map();
  const streamsByName: [string, NodeJS.EventEmitter][] = [
    ["stdin", process.stdin],
    ["stdout", process.stdout],
    ["stderr", process.stderr],
  ];
  for (const [name, stream] of streamsByName) {
    vi.spyOn(stream, "on").mockImplementation((event, listener) => {
      streams.set(`${name} ${String(event)}`, listener as () => void);
      return stream;
    });
  }

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  serverTransport = serverSide;
  client = new Client({ name: "stdio-test", version: "0" });
  vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
    // `new` on a function yields the object it returns
    StdioServerTransport: function () {
      return serverTransport;
    },
  }));
  // Resolves only once the entry point serves; the pair queues `initialize` until then
  connected = client.connect(clientSide);
  connected.catch(() => undefined);
});

afterEach(async () => {
  await client.close();
  await fake.close();
  vi.doUnmock("@modelcontextprotocol/sdk/server/stdio.js");
  vi.doUnmock("../../src/context.js");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  expect(stdout, "wrote to stdout, the MCP channel").toEqual([]);
});

/** Starts the entry point and waits for it to serve or to exit. */
async function start(): Promise<void> {
  await import("../../src/index.ts");
  await vi.waitFor(() => {
    expect(exits.length > 0 || stderr.at(-1) === "[wanderdog] ready (stdio)\n").toBe(true);
  });
  if (exits.length === 0) await connected;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  return must((result.content as { text: string }[])[0]).text;
}

describe("stdio entry point", () => {
  it("probes the session, then serves MCP over the transport", async () => {
    await start();

    expect(stderr).toEqual([
      "[wanderdog] authenticated as traveller (4242)\n",
      "[wanderdog] ready (stdio)\n",
    ]);
    expect(fake.requestsTo("/api/user")).toHaveLength(1);
    expect(await call("wanderlog_list_trips")).toContain(queenstownTrip.key);
    // The probe's success is remembered: no second login for the tool call
    expect(fake.requestsTo("/api/user")).toHaveLength(1);
    expect([...signals.keys()]).toEqual(["SIGINT", "SIGTERM"]);
    expect(exits).toEqual([]);
  });

  it.each([
    [
      "missing",
      undefined,
      "WANDERLOG_COOKIE environment variable is not set\n\nIn your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app).",
    ],
    [
      "malformed",
      "leaky-not-a-cookie",
      "WANDERLOG_COOKIE does not look like a connect.sid cookie\n\nThe value should start with",
    ],
    [
      "split by a line break",
      "s%3Aleaky\nsecond",
      "WANDERLOG_COOKIE contains a line break or another character that cannot be sent in an HTTP header",
    ],
  ])("serves, and each call explains, when the cookie is %s", async (_case, cookie, message) => {
    vi.stubEnv("WANDERLOG_COOKIE", cookie);
    await start();

    expect(stderr[0]).toContain(`[wanderdog] not set up: ${message}`);
    expect(exits).toEqual([]);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain("wanderlog_add_place");

    for (const [name, args] of [
      ["wanderlog_list_trips", {}],
      ["wanderlog_add_note", { trip_key: queenstownTrip.key, text: "x" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      const text = must((result.content as { text: string }[])[0]).text;
      expect(text).toContain(`Wanderlog is not set up, so nothing was done. ${message}`);
      expect(text).toMatch(/\n\nThen restart Claude \(or your MCP app\)\.$/);
      expect(text).not.toContain("leaky");
    }
    expect(fake.requests).toEqual([]);
    expect(stderr.join("")).not.toContain("leaky");
    expect(stderr.join("")).not.toContain("auth probe");
  });

  it("exits 1 on an unexpected startup error, reporting its message", async () => {
    vi.doMock("../../src/context.js", () => ({
      createContext: () => {
        throw new Error("disk on fire");
      },
    }));
    await start();

    expect(stderr[0]).toBe("[wanderdog] startup failed: disk on fire\n");
    expect(exits[0]).toBe(1);
    // Nothing ran after the exit, which here throws to stop it
    expect(stderr[1]).toMatch(/^\[wanderdog\] fatal: Error: exit\n/);
  });

  it("stays alive when the probe is refused, and tools ask for credentials", async () => {
    fake.expireAuth();
    await start();

    expect(stderr[0]).toMatch(
      /^\[wanderdog\] auth probe failed: No user returned for current session — cookie may be invalid\n/,
    );
    expect(stderr[0]).toMatch(
      /Next steps:\n• Ask the user .*\n\[wanderdog\] server will start but all tools will require valid credentials\n$/,
    );
    expect(await call("wanderlog_list_trips")).toContain("did not accept the sign-in cookie");
    expect(exits).toEqual([]);
  });

  it("reports an unexpected probe error by its message", async () => {
    const { RestClient } = await import("../../src/transport/rest.js");
    vi.spyOn(RestClient.prototype, "getUser").mockRejectedValue(new TypeError("boom"));
    await start();

    expect(stderr[0]).toBe(
      "[wanderdog] auth probe failed: boom\n" +
        "[wanderdog] server will start but all tools will require valid credentials\n",
    );
    expect(exits).toEqual([]);
  });

  it("logs in on the first tool call after a failed probe", async () => {
    fake.failNextRequest("/api/user", 500);
    await start();

    expect(await call("wanderlog_list_trips")).toContain(queenstownTrip.key);
  });

  it("recovers once Wanderlog is back after two failed logins", async () => {
    fake.failNextRequest("/api/user", 500);
    fake.failNextRequest("/api/user", 500);
    await start();
    expect(await call("wanderlog_list_trips")).toContain("Could not reach Wanderlog");

    expect(await call("wanderlog_list_trips")).toContain(queenstownTrip.key);
  });

  it.each(["SIGINT", "SIGTERM"])("closes sockets and the server on %s", async (signal) => {
    await start();
    await call("wanderlog_get_trip", { trip_key: queenstownTrip.key });
    await vi.waitFor(() => {
      expect(fake.connectionCount).toBe(1);
    });
    const closed = vi.fn();
    client.onclose = closed;

    must(signals.get(signal))();

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(stderr.at(-1)).toBe(`[wanderdog] ${signal} received, shutting down\n`);
    expect(closed).toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(fake.connectionCount).toBe(0);
    });
  });

  it.each([
    ["stdin end", "stdin closed"],
    ["stdin close", "stdin closed"],
    ["stdout error", "stdout closed"],
  ])("shuts down once on %s", async (event, reason) => {
    await start();

    must(streams.get(event))();
    // Another sign of the same departure, with a reason of its own
    must(streams.get(event === "stdout error" ? "stdin end" : "stdout error"))();

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(stderr.slice(2)).toEqual([`[wanderdog] ${reason}, shutting down\n`]);
  });

  it("is not brought down by a closed stderr", async () => {
    await start();

    expect(() => {
      must(streams.get("stderr error"))();
    }).not.toThrow();
    expect(exits).toEqual([]);
  });

  it.each([
    ["stdin end", "waits for a read still pending", []],
    ["stdout error", "does not wait for a read", [0]],
  ])("on %s %s", async (event, _what, exitsAtOnce) => {
    await start();
    const { trackRead } = await import("../../src/lifecycle.js");
    let finish!: () => void;
    void trackRead(new Promise<void>((resolve) => (finish = resolve)));

    must(streams.get(event))();
    // Longer than a shutdown with nothing to wait for takes
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(exits).toEqual(exitsAtOnce);
    finish();

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(stderr.join("")).not.toContain("gave up");
  });

  it("says so when a change outlasts the wait", async () => {
    await start();
    const { trackWrite, SHUTDOWN_WAIT_MS } = await import("../../src/lifecycle.js");
    void trackWrite(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    must(streams.get("stdin end"))();
    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAIT_MS);
    vi.useRealTimers();

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(stderr.at(-1)).toBe("[wanderdog] gave up waiting for a change still being saved\n");
  });

  it.each([
    ["with its stack", new Error("pipe broke"), /^\[wanderdog\] fatal: Error: pipe broke\n {4}at /],
    ["without a stack", { toString: (): string => "bare" }, /^\[wanderdog\] fatal: bare\n$/],
  ])("exits 1 when the transport cannot start, reporting it %s", async (_case, error, line) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- one case rejects with a non-Error on purpose
    serverTransport.start = () => Promise.reject(error);
    await start();

    expect(stderr.at(-1)).toMatch(line);
    expect(exits[0]).toBe(1);
  });
});
