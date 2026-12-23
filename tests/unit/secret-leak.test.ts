import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  WanderlogAuthError,
  WanderlogError,
  WanderlogNetworkError,
  WanderlogNotFoundError,
  WanderlogValidationError,
} from "../../src/errors.ts";
import { loadConfig, normalizeCookie } from "../../src/config.ts";
import { RestClient } from "../../src/transport/rest.ts";
import { ShareDBClient } from "../../src/transport/sharedb.ts";

/**
 * Secret-leak canary. The `connect.sid` cookie is a long-lived credential.
 * Invariant #5 in AGENTS.md: "Cookie must never appear in tool
 * responses, logs, or error messages." This test plants a sentinel cookie
 * and walks every path that might touch it — success, error, and parse
 * failure — asserting the sentinel never makes it out alive.
 *
 * If this test fails, something started echoing `config.cookieHeader` into
 * user-visible output. Find it and stop it — do not loosen the assertion.
 */
const SENTINEL = "s%3ASENTINEL-COOKIE-VALUE-DO-NOT-LEAK.signaturepart";
const SENTINEL_FRAGMENTS = [SENTINEL, "SENTINEL-COOKIE-VALUE", "signaturepart"];

function containsSentinel(s: string): string | null {
  for (const f of SENTINEL_FRAGMENTS) {
    if (s.includes(f)) return f;
  }
  return null;
}

async function assertNoLeakFromThrowable(fn: () => Promise<unknown>) {
  const err = await fn().then(
    () => {
      throw new Error("expected function to throw");
    },
    (thrown: unknown) => thrown,
  );
  const e = err as Error & { toUserMessage?: () => string; stack?: string };
  const surfaces = [
    e.message,
    e.stack ?? "",
    e instanceof WanderlogError ? e.toUserMessage() : "",
    JSON.stringify(e, Object.getOwnPropertyNames(e)),
    // Follows `cause`, nested errors and hidden properties
    inspect(e, { depth: Infinity, showHidden: true }),
  ];
  for (const s of surfaces) {
    const hit = containsSentinel(s);
    if (hit) {
      throw new Error(`secret leak: surface contained '${hit}'\n--- surface ---\n${s}`, {
        cause: err,
      });
    }
  }
}

describe("secret-leak canary — cookie never appears in errors", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeClient(): RestClient {
    return new RestClient({
      cookieHeader: `connect.sid=${SENTINEL}`,
      baseUrl: "https://wanderlog.test",
      wsBaseUrl: "wss://wanderlog.test",
      userAgent: "wanderdog-test",
    });
  }

  it("401 auth errors do not include the cookie", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    await assertNoLeakFromThrowable(() => makeClient().listTrips());
  });

  it("403 auth errors do not include the cookie", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    await assertNoLeakFromThrowable(() => makeClient().getTrip("abc123"));
  });

  it("404 not-found errors do not include the cookie", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("nope", { status: 404 }));
    await assertNoLeakFromThrowable(() => makeClient().getTrip("abc123"));
  });

  it("5xx server errors do not include the cookie", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("kaboom", { status: 503 }));
    await assertNoLeakFromThrowable(() => makeClient().listTrips());
  });

  it("network errors do not include the cookie", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await assertNoLeakFromThrowable(() => makeClient().listTrips());
  });

  // fetch quotes a header value it rejects
  it("a cookie containing a line break is not echoed in the error", async () => {
    globalThis.fetch = originalFetch;
    const client = new RestClient({
      cookieHeader: `connect.sid=${SENTINEL}\nsecond-line`,
      baseUrl: "http://127.0.0.1:9",
      wsBaseUrl: "ws://127.0.0.1:9",
      userAgent: "wanderdog-test",
    });
    await assertNoLeakFromThrowable(() => client.listTrips());
  });

  it("a fetch failure quoting the cookie, at any depth, is not repeated", async () => {
    const quoted = new TypeError(`Headers.append: "connect.sid=${SENTINEL}" is invalid`, {
      cause: Object.assign(new Error(SENTINEL), { code: SENTINEL }),
    });
    fetchSpy.mockRejectedValueOnce(Object.assign(quoted, { code: SENTINEL }));
    await assertNoLeakFromThrowable(() => makeClient().listTrips());
  });

  // JSON.parse quotes the text it could not read
  it("a body echoing the cookie is not quoted by the parse error", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("signaturepart"));
    await assertNoLeakFromThrowable(() => makeClient().listTrips());
  });

  it("JSON parse errors do not include the cookie", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response("<html>not json</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    await assertNoLeakFromThrowable(() => makeClient().listTrips());
  });

  it("unexpected 4xx status does not include the cookie", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("teapot", { status: 418 }));
    await assertNoLeakFromThrowable(() => makeClient().listTrips());
  });

  it("delete-trip error path does not include the cookie", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("nope", { status: 404 }));
    await assertNoLeakFromThrowable(() => makeClient().deleteTrip("abc123"));
  });
});

describe("secret-leak canary — WebSocket errors", () => {
  const config = (wsBaseUrl: string, cookie = `connect.sid=${SENTINEL}`) => ({
    cookieHeader: cookie,
    baseUrl: "http://127.0.0.1:9",
    wsBaseUrl,
    userAgent: "wanderdog-test",
  });

  it("a cookie the socket cannot send is not echoed", async () => {
    const client = new ShareDBClient(
      config("ws://127.0.0.1:9", `connect.sid=${SENTINEL}\nsecond-line`),
      "trip",
    );
    await assertNoLeakFromThrowable(() => client.connect());
    await expect(client.connect()).rejects.toMatchObject({
      code: "ws_error",
      message: "WebSocket connection failed (ERR_INVALID_CHAR)",
    });
    client.close();
  });

  it.each([
    ["a bare rejection", { code: 4001, message: SENTINEL }],
    ["an error frame", { a: "hs", error: { code: SENTINEL, message: SENTINEL } }],
    ["a string error frame", { error: SENTINEL }],
  ])("%s quoting the cookie is not repeated", async (_case, frame) => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    server.on("connection", (socket) => {
      socket.send(JSON.stringify(frame));
    });
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const client = new ShareDBClient(config(`ws://127.0.0.1:${String(port)}`), "trip");
    try {
      await assertNoLeakFromThrowable(() => client.connect());
    } finally {
      client.close();
      server.close();
    }
  });
});

describe("secret-leak canary — probe.mjs", () => {
  it("refuses a cookie with a line break before connecting, without printing it", () => {
    const script = fileURLToPath(new URL("../../probe.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [script, "trip"], {
      env: { WANDERLOG_COOKIE: `connect.sid=${SENTINEL}\nsecond-line` },
      encoding: "utf8",
      timeout: 10_000,
    });

    expect(run.status).toBe(1);
    expect(containsSentinel(run.stdout + run.stderr)).toBeNull();
    // No "connecting" line and no stack: it never got as far as a socket
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(
      "[probe] WANDERLOG_COOKIE contains a line break or other unprintable character\n",
    );
  });
});

describe("secret-leak canary — probe.mjs against a local server", () => {
  /** Runs probe.mjs against a server answering the upgrade with `reply`. */
  async function probe(reply: string) {
    const server = createServer();
    server.on("upgrade", (_request, socket) => {
      socket.end(reply);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const script = fileURLToPath(new URL("../../probe.mjs", import.meta.url));
    try {
      return await new Promise<{ status: unknown; stderr: string }>((resolve) => {
        const child = execFile(
          process.execPath,
          [script, "trip"],
          {
            env: {
              WANDERLOG_COOKIE: `connect.sid=${SENTINEL}`,
              WANDERLOG_WS_BASE_URL: `ws://127.0.0.1:${String(port)}`,
            },
            timeout: 10_000,
          },
          (_err, _stdout, stderr) => {
            resolve({ status: child.exitCode, stderr });
          },
        );
      });
    } finally {
      server.close();
    }
  }

  it("prints the status of a refused upgrade", async () => {
    await expect(probe("HTTP/1.1 403 Forbidden\r\n\r\n")).resolves.toEqual({
      status: 1,
      stderr: "[probe] upgrade refused: HTTP 403\n",
    });
  });

  it.each([
    // ws's message for this is "Invalid Sec-WebSocket-Accept header", with no code
    [
      "no code",
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n",
      "[probe] connection failed\n",
    ],
    ["a code", "not http at all\r\n\r\n", "[probe] connection failed (HPE_INVALID_CONSTANT)\n"],
  ])("never prints the message of a socket error with %s", async (_case, reply, stderr) => {
    await expect(probe(reply)).resolves.toEqual({ status: 1, stderr });
  });
});

describe("secret-leak canary — config errors", () => {
  it.each([
    ["a line feed", "\n"],
    ["a carriage return", "\r"],
    ["a NUL", "\0"],
    ["a tab", "\t"],
    ["a non-ASCII character", "é"],
  ])("a cookie holding %s is refused when configured, without quoting it", async (_case, bad) => {
    const raw = `${SENTINEL}${bad}tail`;
    const load = () => Promise.resolve().then(() => loadConfig({ WANDERLOG_COOKIE: raw }));
    await assertNoLeakFromThrowable(load);
    await expect(load()).rejects.toThrow("cannot be sent in an HTTP header");
    await expect(load()).rejects.toMatchObject({
      hint: expect.stringContaining("as a single line") as unknown,
    });
  });

  it("normalizeCookie validation error for malformed value does not echo the input", () => {
    // Defense in depth: even if a malformed cookie is passed in, we don't
    // want to echo it back in the error message.
    try {
      normalizeCookie("malformed-but-long-and-contains-SENTINEL-like-data");
      throw new Error("expected throw");
    } catch (err) {
      const e = err as WanderlogValidationError;
      expect(e).toBeInstanceOf(WanderlogValidationError);
      expect(e.message).not.toContain("SENTINEL");
      expect(e.toUserMessage()).not.toContain("SENTINEL");
    }
  });

  it("loadConfig missing env error does not contain environment dump", () => {
    try {
      loadConfig({ FOO: "bar" });
      throw new Error("expected throw");
    } catch (err) {
      const e = err as WanderlogValidationError;
      expect(e).toBeInstanceOf(WanderlogValidationError);
      expect(e.toUserMessage()).not.toContain("FOO=bar");
    }
  });
});

describe("secret-leak canary — toUserMessage is sanitized for all error types", () => {
  it("each error type's toUserMessage can be rendered without crashing", () => {
    const errors: WanderlogError[] = [
      new WanderlogAuthError(),
      new WanderlogNotFoundError("Trip", "abc"),
      new WanderlogNetworkError("connection reset"),
      new WanderlogError("generic", "generic_code"),
      new WanderlogValidationError("bad input"),
    ];
    for (const e of errors) {
      const msg = e.toUserMessage();
      expect(typeof msg).toBe("string");
      expect(containsSentinel(msg)).toBeNull();
    }
  });
});
