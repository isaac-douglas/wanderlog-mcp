import { once } from "node:events";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guard, readAccessKey } from "../../src/access-key.ts";
import { must } from "../support/must.ts";

const KEY = "k".repeat(16) + "0123456789abcdef";

describe("readAccessKey", () => {
  it.each(["", "\n", "\r\n", "\n\n"])("drops the newline %j at the end", (ending) => {
    expect(readAccessKey(KEY + ending)).toBe(KEY);
  });

  it.each([
    ["", "an empty key"],
    ["x".repeat(31), "31 characters"],
    [`${"x".repeat(31)}\n`, "31 characters and a newline"],
  ])("refuses %j: %s", (raw) => {
    expect(() => readAccessKey(raw)).toThrow(
      /^WANDERLOG_ACCESS_KEY must be at least 32 characters long$/,
    );
  });

  it.each([
    `${"x".repeat(20)} ${"x".repeat(20)}`,
    ` ${KEY}`,
    `${KEY} `,
    `${KEY}\n${KEY}`,
    `${KEY}é`,
    `${KEY}\t`,
  ])("refuses a key no header would carry unchanged: %j", (raw) => {
    expect(() => readAccessKey(raw)).toThrow(
      /^WANDERLOG_ACCESS_KEY may hold only printable ASCII characters, with no spaces$/,
    );
  });
});

interface Answer {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

let server: Server;
let served: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  served = [];
  server = createServer(
    guard(KEY, "9.9.9", (req, res) => {
      served.push(`${must(req.method)} ${must(req.url)}`);
      res.end("served");
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  vi.useRealTimers();
});

/** With `unsent`, promises a body that never arrives, so only an early answer can come. */
function ask(
  path: string,
  { method = "POST", auth = `Bearer ${KEY}` as string | null, unsent = false } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        port: (server.address() as AddressInfo).port,
        host: "127.0.0.1",
        path,
        method,
        headers: {
          ...(auth === null ? {} : { Authorization: auth }),
          ...(unsent ? { "Content-Length": "1000000" } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () => {
          resolve({ status: res.statusCode, headers: res.headers, body });
          req.destroy();
        });
      },
    );
    req.on("error", reject);
    if (unsent) req.flushHeaders();
    else req.end();
  });
}

const refusal = (message: string) =>
  `{"jsonrpc":"2.0","error":{"code":-32000,"message":"${message}"},"id":null}`;

describe("guard", () => {
  it.each([`Bearer ${KEY}`, `bearer   ${KEY}`])("serves /mcp to %j", async (auth) => {
    await expect(ask("/mcp", { auth })).resolves.toMatchObject({ status: 200, body: "served" });
    expect(served).toEqual(["POST /mcp"]);
  });

  it.each(["POST", "DELETE"])("passes %s on, whatever the query", async (method) => {
    await expect(ask("/mcp?token=x", { method })).resolves.toMatchObject({ status: 200 });
    expect(served).toEqual([`${method} /mcp?token=x`]);
  });

  it.each([
    ["no header", null],
    ["a wrong key", `Bearer ${"z".repeat(32)}`],
    ["the key cut short", `Bearer ${KEY.slice(0, -1)}`],
    ["the key with more after it", `Bearer ${KEY}x`],
    ["the key without a scheme", KEY],
    ["another scheme", `Basic ${KEY}`],
    ["a scheme ending in Bearer", `NotBearer ${KEY}`],
    ["no space after Bearer", `Bearer${KEY}`],
  ])("answers %s 401 without reading the body or offering OAuth", async (_case, auth) => {
    const { status, headers, body } = await ask("/mcp", { auth, unsent: true });

    expect([status, body]).toEqual([401, refusal("Unauthorized")]);
    expect(headers).not.toHaveProperty("www-authenticate");
    expect(headers).toMatchObject({ connection: "close", "content-type": "application/json" });
    expect(served).toEqual([]);
  });

  it("never takes the key from the URL", async () => {
    await expect(ask(`/mcp?token=${KEY}`, { auth: null })).resolves.toMatchObject({ status: 401 });
    expect(served).toEqual([]);
  });

  it("answers 405 to a GET with the key, and 401 without", async () => {
    const answer = await ask("/mcp", { method: "GET" });

    expect([answer.status, answer.body]).toEqual([405, refusal("Method not allowed")]);
    expect(answer.headers.allow).toBe("POST, DELETE");
    await expect(ask("/mcp", { method: "GET", auth: null })).resolves.toMatchObject({
      status: 401,
    });
    expect(served).toEqual([]);
  });

  it.each(["PUT", "PATCH", "OPTIONS"])("answers 405 to %s with the key", async (method) => {
    await expect(ask("/mcp", { method })).resolves.toMatchObject({
      status: 405,
      body: refusal("Method not allowed"),
    });
    expect(served).toEqual([]);
  });

  it.each(["/healthz", "/healthz?x=1"])("answers %s to anyone", async (path) => {
    const { status, body, headers } = await ask(path, { method: "GET", auth: null });

    expect([status, body]).toEqual([200, '{"status":"ok","version":"9.9.9"}']);
    expect(headers["content-type"]).toBe("application/json");
    expect(served).toEqual([]);
  });

  it.each([
    ["POST", "/healthz"],
    ["GET", "/"],
    ["GET", "/health"],
    ["GET", "/mcp/"],
    ["GET", "/.well-known/oauth-protected-resource"],
    ["POST", "/register"],
  ])("has nothing at %s %s, key or not", async (method, path) => {
    for (const auth of [null, `Bearer ${KEY}`]) {
      await expect(ask(path, { method, auth })).resolves.toMatchObject({
        status: 404,
        body: refusal("Not found"),
      });
    }
    expect(served).toEqual([]);
  });

  it("answers 429 past twenty wrong keys a minute, and still lets the owner in", async () => {
    vi.setSystemTime(1_000_000);
    const wrong = () => ask("/mcp", { auth: null });
    for (let i = 0; i < 20; i++) await expect(wrong()).resolves.toMatchObject({ status: 401 });

    const limited = await wrong();
    expect([limited.status, limited.body]).toEqual([429, refusal("Too many refused requests")]);
    expect(limited.headers["retry-after"]).toBe("60");
    await expect(ask("/mcp")).resolves.toMatchObject({ status: 200 });

    vi.setSystemTime(1_059_999);
    await expect(wrong()).resolves.toMatchObject({ status: 429 });
    vi.setSystemTime(1_060_000);
    await expect(wrong()).resolves.toMatchObject({ status: 401 });
  });
});
