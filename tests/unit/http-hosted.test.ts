import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type * as ExpressModule from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.ts";
import { must } from "../support/must.ts";
import type * as LifecycleModule from "../../src/lifecycle.ts";

// src/http.ts with WANDERLOG_ACCESS_KEY set, imported afresh by each test

const EXPRESS = "@modelcontextprotocol/sdk/server/express.js";
const KEY = "fake-access-key-0123456789abcdef";

let fake: FakeWanderlog;
let server: Server | undefined;
let base: string;
let output: string[];
let signals: Map<string, () => void>;
let exits: unknown[];
let clients: Client[];

beforeEach(async () => {
  fake = await FakeWanderlog.start();
  fake.addTrip(queenstownTrip);
  vi.resetModules();
  vi.stubEnv("WANDERLOG_BASE_URL", fake.baseUrl);
  vi.stubEnv("WANDERLOG_WS_BASE_URL", fake.wsBaseUrl);
  vi.stubEnv("WANDERLOG_COOKIE", SESSION_SECRET);
  vi.stubEnv("WANDERLOG_ACCESS_KEY", `${KEY}\n`);
  vi.stubEnv("WANDERLOG_ALLOWED_ORIGINS", undefined);
  vi.stubEnv("WANDERLOG_ALLOWED_HOSTS", undefined);
  vi.stubEnv("HOST", undefined);
  vi.stubEnv("PORT", undefined);
  vi.stubEnv("WANDERLOG_PUBLIC_URL", undefined);
  vi.stubEnv("FLY_APP_NAME", undefined);

  server = undefined;
  clients = [];
  output = [];
  for (const level of ["log", "error", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation(
      (...parts) => void output.push(parts.map(String).join(" ")),
    );
  }
  signals = new Map();
  exits = [];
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
  vi.doMock(EXPRESS, async (importOriginal) => {
    const actual = await importOriginal<typeof ExpressModule>();
    return {
      createMcpExpressApp: (...options: Parameters<typeof actual.createMcpExpressApp>) => {
        const app = actual.createMcpExpressApp(...options);
        const listen = app.listen.bind(app);
        app.listen = ((_port: number, _host: string, ready: () => void) => {
          server = listen(0, "127.0.0.1", ready);
          return server;
        }) as typeof app.listen;
        return app;
      },
    };
  });
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  server?.closeAllConnections();
  server?.close();
  // The exit comes a turn later, and must not land in the next test
  const exited = exits.length;
  signals.get("SIGTERM")?.();
  await vi.waitFor(() => {
    if (signals.has("SIGTERM") && exits.length === exited) throw new Error("still running");
  });
  await fake.close();
  vi.doUnmock(EXPRESS);
  vi.doUnmock("../../src/lifecycle.js");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // Nothing printed by any test may hold a secret or a trip
  const printed = output.join("\n");
  for (const secret of [KEY, SESSION_SECRET, queenstownTrip.key, queenstownTrip.title]) {
    expect(printed).not.toContain(secret);
  }
});

async function start(): Promise<void> {
  await import("../../src/http.ts");
  const listening = must(server);
  if (!listening.listening) await once(listening, "listening");
  base = `http://127.0.0.1:${String((listening.address() as AddressInfo).port)}`;
}

async function connect(auth: string | null = `Bearer ${KEY}`, path = "/mcp"): Promise<Client> {
  const client = new Client({ name: "hosted-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(path, base), {
    requestInit: { headers: auth === null ? {} : { Authorization: auth } },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function call(client: Client, name = "wanderlog_list_trips", args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { text: string }[];
  return { text: must(content[0]).text, isError: result.isError === true };
}

const HOSTED_ADVICE =
  'The login on this server has expired or is wrong. Whoever runs the server replaces it, as README.md says under "Host it for your phone", "Replacing the login".';

describe("hosted server", () => {
  it("serves the owner's trips to the key alone", async () => {
    await start();
    const client = await connect();

    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
      "wanderlog_get_trip",
    );
    const reply = await call(client);
    expect(reply.isError).toBe(false);
    expect(reply.text).toContain(queenstownTrip.key);
    await expect(
      call(client, "wanderlog_get_trip", { trip_key: queenstownTrip.key }),
    ).resolves.toMatchObject({ isError: false });
    expect(fake.problems).toEqual([]);
    await vi.waitFor(() => {
      expect(output).toContain("[wanderdog] Wanderlog login accepted");
    });
  });

  it.each([
    ["a wrong key", `Bearer ${"w".repeat(32)}`, "/mcp"],
    ["no key", null, "/mcp"],
    ["the Wanderlog cookie as the key", `Bearer ${SESSION_SECRET}`, "/mcp"],
    ["the key in the URL", null, `/mcp?token=${KEY}`],
    ["the cookie in the URL", null, `/mcp?token=${encodeURIComponent(SESSION_SECRET)}`],
  ])("answers %s 401, asking Wanderlog nothing", async (_case, auth, path) => {
    await start();
    await vi.waitFor(() => {
      expect(fake.requests).toHaveLength(1);
    });

    await expect(connect(auth, path)).rejects.toMatchObject({ code: 401 });

    expect(fake.requests).toHaveLength(1);
  });

  it("answers a body that is not JSON 401 without the key, and 400 with it", async () => {
    await start();
    const post = async (auth: string) =>
      (
        await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json" },
          body: "{nope",
        })
      ).status;

    await expect(post("Bearer nope")).resolves.toBe(401);
    await expect(post(`Bearer ${KEY}`)).resolves.toBe(400);
  });

  it("takes a body of up to 1 MB, and only with the key", async () => {
    await start();
    const post = async (auth: string, bytes: number, method = "POST") => {
      const response = await fetch(`${base}/mcp`, {
        method,
        headers: {
          Authorization: auth,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        // Space after the message is still JSON, and counts to the size
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + " ".repeat(bytes),
      });
      return [response.status, await response.text()];
    };

    await expect(post(`Bearer ${KEY}`, 900_000)).resolves.toEqual([
      200,
      expect.stringContaining('"result":{}'),
    ]);
    await expect(post(`Bearer ${KEY}`, 1_100_000)).resolves.toEqual([
      413,
      '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Request body is too large"},"id":null}',
    ]);
    await expect(post("Bearer nope", 1_100_000)).resolves.toEqual([
      401,
      expect.stringContaining("Unauthorized"),
    ]);
  });

  it("answers the health check without asking Wanderlog again", async () => {
    await start();
    await vi.waitFor(() => {
      expect(fake.requests).toHaveLength(1);
    });

    const health = await fetch(`${base}/healthz`);

    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({
      status: "ok",
      version: expect.stringMatching(/^\d+\.\d+\.\d+/) as string,
    });
    expect(fake.requests).toHaveLength(1);
  });

  it("still refuses another site's page that has the key", async () => {
    await start();

    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, Origin: "https://evil.example" },
    });

    expect(response.status).toBe(403);
  });

  it("lists its tools and says how to replace a login Wanderlog refuses", async () => {
    fake.expireAuth();
    await start();
    const client = await connect();

    expect((await client.listTools()).tools.length).toBeGreaterThan(30);
    await expect(call(client)).resolves.toEqual({
      text: `Wanderlog did not accept the sign-in cookie, so nothing was done. ${HOSTED_ADVICE}`,
      isError: true,
    });
    await vi.waitFor(() => {
      expect(output).toContain("[wanderdog] Wanderlog login check failed; tool calls will say why");
    });
  });

  it("says the same of a login that expires while it runs", async () => {
    await start();
    const client = await connect();
    await expect(call(client)).resolves.toMatchObject({ isError: false });

    fake.expireAuth();
    const reply = await call(client);

    expect(reply.isError).toBe(true);
    expect(reply.text).toContain(HOSTED_ADVICE);
    expect(reply.text).toContain("Retrying will not help until the login is replaced.");
    expect(reply.text).not.toContain("restart Claude");
  });

  it("lists its tools while Wanderlog is down", async () => {
    vi.stubEnv("WANDERLOG_BASE_URL", "http://127.0.0.1:1");
    await start();
    const client = await connect();

    expect((await client.listTools()).tools.length).toBeGreaterThan(30);
    const reply = await call(client);
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("Could not reach Wanderlog");
  });

  it("survives a dropped Wanderlog socket", async () => {
    await start();
    const client = await connect();
    const read = () => call(client, "wanderlog_get_trip", { trip_key: queenstownTrip.key });
    await expect(read()).resolves.toMatchObject({ isError: false });

    fake.dropConnections();

    await expect(read()).resolves.toMatchObject({ isError: false });
    expect(exits).toEqual([]);
  });

  it("survives a client that goes away in the middle of a call", async () => {
    await start();
    const client = await connect();
    await call(client);
    const hold = fake.holdNextRequest("/api/tripPlans");
    const abort = new AbortController();
    const dropped = fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "wanderlog_list_trips", arguments: {} },
      }),
      signal: abort.signal,
    }).then((response) => response.text());
    await hold.received;

    abort.abort();
    await expect(dropped).rejects.toThrow();
    hold.release();

    await expect(call(client)).resolves.toMatchObject({ isError: false });
    expect(exits).toEqual([]);
  });

  it("logs only the kind of an error, which its text could quote", async () => {
    vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest").mockRejectedValue(
      new TypeError(`bad header Bearer ${KEY}`),
    );
    await start();

    await expect(connect()).rejects.toMatchObject({ code: 500 });

    expect(output).toContain("[wanderdog] error handling request: TypeError");
  });

  it.each(["SIGINT", "SIGTERM"])("closes its connections and exits 0 on %s", async (signal) => {
    await start();
    const client = await connect();
    await call(client, "wanderlog_get_trip", { trip_key: queenstownTrip.key });
    const { ShareDBPool } = await import("../../src/transport/sharedb.ts");
    const closeAll = vi.spyOn(ShareDBPool.prototype, "closeAll");

    must(signals.get(signal))();

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(closeAll).toHaveBeenCalledOnce();
    expect(output.join()).not.toContain("gave up");
  });

  it("says so when it exits with a change still being saved", async () => {
    vi.doMock("../../src/lifecycle.js", async (importOriginal) => ({
      ...(await importOriginal<typeof LifecycleModule>()),
      writesSettled: () => Promise.resolve(false),
    }));
    await start();

    must(signals.get("SIGTERM"))();

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(output).toContain("[wanderdog] gave up waiting for a change still being saved");
  });
});

describe("hosted server with a public address", () => {
  const ORIGIN = "https://wanderdog.example";
  const REDIRECT = "http://localhost:8976/callback";

  /** Requests to the public address, sent to the server on this machine. */
  const here: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin).toBe(ORIGIN);
    return fetch(new URL(`${url.pathname}${url.search}`, base), init);
  };

  it("signs in the MCP SDK's own OAuth client, which then lists the tools", async () => {
    vi.stubEnv("WANDERLOG_PUBLIC_URL", ORIGIN);
    await start();
    let information: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let verifier = "";
    let page: URL | undefined;
    const authProvider: OAuthClientProvider = {
      redirectUrl: REDIRECT,
      clientMetadata: { redirect_uris: [REDIRECT] },
      state: () => "xyz",
      clientInformation: () => information,
      saveClientInformation: (saved) => void (information = saved),
      tokens: () => tokens,
      saveTokens: (saved) => void (tokens = saved),
      saveCodeVerifier: (saved) => void (verifier = saved),
      codeVerifier: () => verifier,
      redirectToAuthorization: (url) => void (page = url),
    };
    const transport = () =>
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider, fetch: here });

    const first = transport();
    await expect(new Client({ name: "oauth", version: "1" }).connect(first)).rejects.toThrow(
      UnauthorizedError,
    );
    // What the owner does on the sign-in page
    const form = new URLSearchParams(must(page).searchParams);
    form.set("access_key", KEY);
    const allowed = await here(`${ORIGIN}/authorize`, {
      method: "POST",
      body: form,
      redirect: "manual",
    });
    const back = new URL(must(allowed.headers.get("location")));
    expect(back.searchParams.get("state")).toBe("xyz");
    expect(back.searchParams.get("iss")).toBe(ORIGIN);
    await first.finishAuth(must(back.searchParams.get("code")));

    const client = new Client({ name: "oauth", version: "1" });
    await client.connect(transport());
    clients.push(client);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
      "wanderlog_get_trip",
    );

    // An access token that no longer passes is renewed with the refresh token
    const old = must(tokens);
    tokens = { ...old, access_token: "wda.expired.token" };
    await expect(client.listTools()).resolves.toMatchObject({});
    expect(tokens.access_token).not.toBe("wda.expired.token");
    // The static key works as before
    await connect();
    for (const secret of [old.access_token, must(old.refresh_token), verifier]) {
      expect(output.join("\n")).not.toContain(secret);
    }
  });

  it("takes the address from Fly's app name", async () => {
    vi.stubEnv("FLY_APP_NAME", "my-app");
    await start();

    const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);

    await expect(metadata.json()).resolves.toMatchObject({
      resource: "https://my-app.fly.dev/mcp",
    });
  });
});

describe("hosted server configuration", () => {
  it.each([
    ["WANDERLOG_ACCESS_KEY", "short", "WANDERLOG_ACCESS_KEY must be at least 32 characters long"],
    ["WANDERLOG_ACCESS_KEY", "", "WANDERLOG_ACCESS_KEY must be at least 32 characters long"],
    ["WANDERLOG_COOKIE", undefined, "WANDERLOG_COOKIE must be set when WANDERLOG_ACCESS_KEY is"],
    ["WANDERLOG_COOKIE", "", "WANDERLOG_COOKIE must be set when WANDERLOG_ACCESS_KEY is"],
    ["WANDERLOG_COOKIE", "nonsense", "does not look like a connect.sid cookie"],
    ["WANDERLOG_PUBLIC_URL", "http://example.com", "WANDERLOG_PUBLIC_URL must be an https"],
  ])("refuses to start with %s=%j", async (name, value, message) => {
    vi.stubEnv(name, value);
    await import("../../src/http.ts");

    await vi.waitFor(() => {
      expect(exits).toEqual([1]);
    });
    expect(output.join("\n")).toContain(message);
    expect(server).toBeUndefined();
    expect(fake.requests).toEqual([]);
  });
});
