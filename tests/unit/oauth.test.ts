import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guard } from "../../src/access-key.ts";
import { readPublicUrl } from "../../src/oauth.ts";
import { must } from "../support/must.ts";

const KEY = "k".repeat(16) + "0123456789abcdef";
const ORIGIN = "https://wanderdog.example";
const RESOURCE = `${ORIGIN}/mcp`;
const CHATGPT = "https://chatgpt.com/connector/oauth/abc-123_X";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(43);
const s256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const CHALLENGE = s256(VERIFIER);
const START = 1_800_000_000_000;
const FORM = "application/x-www-form-urlencoded";

let servers: Server[] = [];
let base: string;

async function listen(key = KEY, origin = ORIGIN): Promise<string> {
  const server = createServer(guard(key, "1", (_req, res) => res.end("served"), origin));
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  base = await listen();
});

afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  servers = [];
  vi.useRealTimers();
});

const get = (path: string, at = base) => fetch(`${at}${path}`, { redirect: "manual" });

function post(path: string, body: string | URLSearchParams, type = FORM, at = base) {
  return fetch(`${at}${path}`, {
    method: "POST",
    headers: { "Content-Type": type },
    body: body.toString(),
    redirect: "manual",
  });
}

const register = (metadata: unknown, at = base) =>
  post("/register", JSON.stringify(metadata), "application/json", at);

async function clientId(uri = CHATGPT, at = base): Promise<string> {
  const response = await register({ redirect_uris: [uri] }, at);
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** An authorization request's parameters; null drops one. */
function asking(client: string, changes: Record<string, string | null> = {}): URLSearchParams {
  const params = new URLSearchParams({
    client_id: client,
    redirect_uri: CHATGPT,
    response_type: "code",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "s-1",
    resource: RESOURCE,
  });
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) params.delete(name);
    else params.set(name, value);
  }
  return params;
}

async function codeFor(client: string, at = base): Promise<string> {
  const form = asking(client);
  form.set("access_key", KEY);
  const response = await post("/authorize", form, FORM, at);
  return must(new URL(must(response.headers.get("location"))).searchParams.get("code"));
}

const exchange = (client: string, code: string, changes: Record<string, string> = {}) => ({
  grant_type: "authorization_code",
  client_id: client,
  code,
  redirect_uri: CHATGPT,
  code_verifier: VERIFIER,
  ...changes,
});

const ask = (params: Record<string, string>, at = base) =>
  post("/token", new URLSearchParams(params), FORM, at);

interface Tokens {
  access_token: string;
  refresh_token: string;
}

async function signIn() {
  const client = await clientId();
  const code = await codeFor(client);
  const tokens = (await (await ask(exchange(client, code))).json()) as Tokens;
  return { client, code, ...tokens };
}

const mcp = (token: string, at = base) =>
  fetch(`${at}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });

const refresh = (client: string, token: string, at = base) =>
  ask({ grant_type: "refresh_token", client_id: client, refresh_token: token }, at);

async function failure(response: Response): Promise<[number, string]> {
  return [response.status, ((await response.json()) as { error: string }).error];
}

/** One character of a signed value changed, in its body or its signature. */
function tampered(value: string, part: 1 | 2): string {
  const parts = value.split(".");
  const text = must(parts[part]);
  parts[part] = (text.startsWith("A") ? "B" : "A") + text.slice(1);
  return parts.join(".");
}

describe("readPublicUrl", () => {
  it.each([
    [{}, undefined],
    [{ FLY_APP_NAME: "" }, undefined],
    [{ FLY_APP_NAME: "my-app", WANDERLOG_PUBLIC_URL: "" }, undefined],
    [{ FLY_APP_NAME: "my-app" }, "https://my-app.fly.dev"],
    [{ FLY_APP_NAME: "my-app", WANDERLOG_PUBLIC_URL: `${ORIGIN}/` }, ORIGIN],
    [{ WANDERLOG_PUBLIC_URL: "http://localhost:3000" }, "http://localhost:3000"],
    [{ WANDERLOG_PUBLIC_URL: "http://127.0.0.1:3000" }, "http://127.0.0.1:3000"],
  ])("reads %j as %j", (env, expected) => {
    expect(readPublicUrl(env)).toBe(expected);
  });

  it.each([
    "wanderdog.example",
    "http://wanderdog.example",
    "ftp://localhost",
    `${ORIGIN}/mcp`,
    `${ORIGIN}?x=1`,
    "https://user@wanderdog.example",
  ])("refuses %j", (WANDERLOG_PUBLIC_URL) => {
    expect(() => readPublicUrl({ WANDERLOG_PUBLIC_URL })).toThrow(
      /^WANDERLOG_PUBLIC_URL must be an https address with no path/,
    );
  });
});

describe("metadata", () => {
  it.each(["", "/mcp"])("describes the resource and the server at suffix %j", async (suffix) => {
    const resource = await get(`/.well-known/oauth-protected-resource${suffix}`);
    await expect(resource.json()).resolves.toEqual({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      scopes_supported: ["trips"],
      bearer_methods_supported: ["header"],
    });
    const server = await get(`/.well-known/oauth-authorization-server${suffix}`);
    await expect(server.json()).resolves.toEqual({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/token`,
      registration_endpoint: `${ORIGIN}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["trips", "offline_access"],
      authorization_response_iss_parameter_supported: true,
    });
    expect(server.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("keeps the health check, and has nothing elsewhere", async () => {
    await expect(get("/healthz").then((r) => r.status)).resolves.toBe(200);
    for (const path of ["/", "/token/", "/%74oken", "/.well-known/openid-configuration"]) {
      await expect(get(path).then((r) => r.status)).resolves.toBe(404);
    }
  });

  it.each([
    ["/register", "GET", "POST"],
    ["/token", "GET", "POST"],
    ["/authorize", "PUT", "GET, POST"],
    ["/.well-known/oauth-authorization-server", "POST", "GET"],
  ])("answers %s by %s 405", async (path, method, allowed) => {
    const response = await fetch(`${base}${path}`, { method });
    expect([response.status, response.headers.get("allow")]).toEqual([405, allowed]);
  });
});

describe("registration", () => {
  it.each([
    "https://chatgpt.com/connector_platform_oauth_redirect",
    CHATGPT,
    CLAUDE,
    "http://localhost:5123/callback",
    "http://127.0.0.1/cb",
  ])("accepts %s, as a public client whatever is asked", async (uri) => {
    const response = await register({
      redirect_uris: [uri],
      token_endpoint_auth_method: "client_secret_basic",
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      client_id: expect.stringMatching(/^wdc\./) as string,
      client_id_issued_at: START / 1000,
      redirect_uris: [uri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  });

  it.each([
    "https://chatgpt.com.evil.example/connector/oauth/a",
    "https://evil.example/connector/oauth/a",
    "https://chatgpt.com@evil.example/connector/oauth/a",
    "https://user@chatgpt.com/connector/oauth/a",
    "https://@chatgpt.com/connector/oauth/a",
    "https://:pw@claude.ai/api/mcp/auth_callback",
    "http://user@localhost:1/cb",
    "http://:pw@localhost:1/cb",
    "https://chatgpt.com:8443/connector/oauth/a",
    "https://chatgpt.com/connector/oauth/",
    "https://chatgpt.com/connector/oauth/a/b",
    "https://chatgpt.com/connector/oauth/a%2Fb",
    "https://chatgpt.com/connector/oauth/%2e%2e",
    "https://chatgpt.com/x/../connector_platform_oauth_redirect",
    "https://chatgpt.com/connector_platform_oauth_redirect/x",
    "https://chatgpt.com/x/connector_platform_oauth_redirect",
    "https://chatgpt.com/x/connector/oauth/a",
    "https://chatgpt.com/connector/oauth/a?next=1",
    "https://chatgpt.com/connector/oauth/a#f",
    "https://chatgpt.com/connector/oauth/a?",
    "https://claude.ai/api/mcp/auth_callback/x",
    "https://claude.ai.evil.example/api/mcp/auth_callback",
    "http://claude.ai/api/mcp/auth_callback",
    "http://localhost.evil.example/cb",
    "http://127.1/cb",
    "http://localhost:1",
    "https://localhost/cb",
    `http://localhost/${"a".repeat(500)}`,
    "not a url",
  ])("refuses the redirect %s", async (uri) => {
    await expect(register({ redirect_uris: [uri] }).then(failure)).resolves.toEqual([
      400,
      "invalid_redirect_uri",
    ]);
  });

  it.each([
    null,
    {},
    { redirect_uris: CLAUDE },
    { redirect_uris: [] },
    { redirect_uris: [1] },
    { redirect_uris: [CLAUDE, "https://evil.example/cb"] },
    { redirect_uris: Array<string>(6).fill(CLAUDE) },
  ])("refuses %j", async (metadata) => {
    await expect(register(metadata).then(failure)).resolves.toEqual([400, "invalid_redirect_uri"]);
  });

  it("refuses a body that is not JSON, of another type or too large", async () => {
    await expect(post("/register", "{", "application/json").then(failure)).resolves.toEqual([
      400,
      "invalid_client_metadata",
    ]);
    await expect(post("/register", "{}", "text/plain").then(failure)).resolves.toEqual([
      415,
      "invalid_request",
    ]);
    const big = JSON.stringify({ redirect_uris: [CLAUDE], x: "x".repeat(17_000) });
    await expect(post("/register", big, "application/json").then(failure)).resolves.toEqual([
      413,
      "invalid_request",
    ]);
    // A body of no stated type
    const bare = await fetch(`${base}/register`, { method: "POST" });
    expect(bare.status).toBe(415);
  });

  it("survives a request cut off in its body", async () => {
    const req = request(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": FORM, "Content-Length": "100" },
    });
    req.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => {
      must(servers[0]).once("request", (incoming: { once: (e: string, f: () => void) => void }) => {
        incoming.once("close", resolve);
        setImmediate(() => req.destroy());
      });
    });
    req.write("grant_type=");
    await closed;
    await expect(get("/healthz").then((r) => r.status)).resolves.toBe(200);
  });
});

describe("limits and wording", () => {
  it("takes five redirects of up to 512 characters, in a body of up to 16 KB", async () => {
    const longest = `http://localhost/${"a".repeat(512 - "http://localhost/".length)}`;
    const metadata = { redirect_uris: Array<string>(5).fill(longest), pad: "" };
    metadata.pad = "x".repeat(16 * 1024 - JSON.stringify(metadata).length);

    await expect(register(metadata).then((r) => r.status)).resolves.toBe(201);
    metadata.pad += "x";
    const over = await register(metadata);
    expect([over.status, over.headers.get("connection")]).toEqual([413, "close"]);
    await expect(over.json()).resolves.toEqual({
      error: "invalid_request",
      error_description: "The request body is too large",
    });
  });

  it("reads the type whatever its case and parameters", async () => {
    const type = " Application/JSON ; charset=utf-8";
    const response = await post("/register", `{"redirect_uris":["${CLAUDE}"]}`, type);
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json");
    const wrong = await post("/register", "{}", "text/plain");
    expect(wrong.headers.get("connection")).toBe("close");
    await expect(wrong.json()).resolves.toEqual({
      error: "invalid_request",
      error_description: "The request must be application/json",
    });
  });

  it("says what was wrong with a registration or a token request", async () => {
    const said = async (response: Promise<Response>) =>
      ((await (await response).json()) as { error_description: string }).error_description;
    await expect(said(post("/register", "{", "application/json"))).resolves.toBe(
      "The request body is not JSON",
    );
    await expect(said(register({ redirect_uris: ["x", CLAUDE] }))).resolves.toBe(
      "Only ChatGPT, Claude and loopback are allowed",
    );
    for (const [body, description] of [
      ["a=1&a=2", "A parameter was sent twice"],
      ["resource=x", "That resource is not served here"],
      ["grant_type=authorization_code", "The code is not valid for this request"],
      ["grant_type=refresh_token", "The refresh token is not valid"],
      ["grant_type=x", "That grant type is not supported"],
    ] as const) {
      const response = await post("/token", body);
      expect(response.headers.get("pragma")).toBe("no-cache");
      await expect(said(Promise.resolve(response))).resolves.toBe(description);
    }
    const signedIn = await ask({ grant_type: "x" });
    expect(signedIn.headers.get("cache-control")).toBe("no-store");
    const client = await clientId();
    const tokens = await ask(exchange(client, await codeFor(client)));
    expect(tokens.headers.get("pragma")).toBe("no-cache");
  });

  it("refuses a method with the ones allowed, and closes", async () => {
    const response = await get("/token");
    expect(response.headers.get("connection")).toBe("close");
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
  });
});

describe("the sign-in page", () => {
  it("names the site and asks for the key, safely", async () => {
    const client = await clientId();
    const response = await get(`/authorize?${asking(client).toString()}`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    const csp = must(response.headers.get("content-security-policy"));
    expect(csp).toMatch(/^default-src 'none'; style-src 'sha256-/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("form-action");
    const style = must(/<style>(.*)<\/style>/.exec(html)?.[1]);
    expect(csp).toContain(createHash("sha256").update(style).digest("base64"));
    expect(html).toContain(
      "<strong>the site chatgpt.com</strong> will be able to read, change and delete",
    );
    expect(html).toContain('<label for="key">Access key</label><input id="key" type="password"');
    expect(html).toContain('autocomplete="current-password"');
    expect(html).toContain(`<input type="hidden" name="client_id" value="${client}">`);
    expect(html).not.toContain("<script");
    expect(html).not.toContain('role="alert"');
  });

  it("is this page", async () => {
    const client = await clientId();
    const form = asking(client);
    form.set("access_key", "nope");
    const html = await (await post("/authorize", form)).text();

    expect(html.replace(client, "CLIENT").replace(CHALLENGE, "CHALLENGE")).toMatchInlineSnapshot(
      `"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wanderdog sign-in</title><style>body{font:17px/1.5 -apple-system,system-ui,sans-serif;margin:0 auto;max-width:26rem;padding:1.5rem}label{display:block;font-weight:600;margin:1.5rem 0 .25rem}input,button{box-sizing:border-box;width:100%;font:inherit;padding:.75rem;border-radius:.5rem;border:1px solid #888}button{margin-top:1rem;background:#1a5fd0;color:#fff;border:0}.error{color:#b00020;font-weight:600}.sr{position:absolute;width:1px;height:1px;opacity:0}</style></head><body><main><h1>Allow access to your trips?</h1><p><strong>the site chatgpt.com</strong> will be able to read, change and delete your Wanderlog trips.</p><p class="error" role="alert">That is not the access key.</p><form method="post" action="/authorize"><input type="hidden" name="client_id" value="CLIENT"><input type="hidden" name="redirect_uri" value="https://chatgpt.com/connector/oauth/abc-123_X"><input type="hidden" name="response_type" value="code"><input type="hidden" name="code_challenge" value="CHALLENGE"><input type="hidden" name="code_challenge_method" value="S256"><input type="hidden" name="state" value="s-1"><input type="hidden" name="resource" value="https://wanderdog.example/mcp"><input class="sr" type="text" name="username" value="Wanderdog" autocomplete="username" tabindex="-1" aria-hidden="true" readonly><label for="key">Access key</label><input id="key" type="password" name="access_key" autocomplete="current-password" autocapitalize="off" spellcheck="false" required><button type="submit">Allow</button></form></main></body></html>"`,
    );
  });

  it("names a program on the device, and leaves out parameters not sent", async () => {
    const uri = "http://localhost:5123/callback";
    const client = await clientId(uri);
    const params = asking(client, { redirect_uri: uri, state: null, resource: null });
    const html = await (await get(`/authorize?${params.toString()}`)).text();

    expect(html).toContain("<strong>a program on your device (localhost:5123)</strong>");
    expect(html).not.toContain('name="state"');
    expect(html).not.toContain('name="resource"');
  });

  it("escapes what it shows back", async () => {
    const client = await clientId();
    const state = `"><script>alert('x')</script>&`;
    const html = await (await get(`/authorize?${asking(client, { state }).toString()}`)).text();

    expect(html).toContain(
      'value="&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;"',
    );
    expect(html).not.toContain("<script");
  });

  it("never redirects for a wrong client or return address", async () => {
    const client = await clientId();
    const other = await listen("o".repeat(32));
    const bad: [URLSearchParams, string][] = [
      [asking(client, { client_id: null }), "not registered here"],
      [asking(tampered(client, 1)), "not registered here"],
      [asking(tampered(client, 2)), "not registered here"],
      [asking(`${client}.x`), "not registered here"],
      [asking("wdc.e30"), "not registered here"],
      [asking(await clientId(CHATGPT, other)), "not registered here"],
      [asking(client, { redirect_uri: CLAUDE }), "did not register"],
      [asking(client, { redirect_uri: `${CHATGPT}/` }), "did not register"],
      [asking(client, { redirect_uri: null }), "did not register"],
    ];
    const twice = asking(client);
    twice.append("redirect_uri", "https://evil.example/");
    bad.push([twice, "sent twice"]);

    for (const [params, message] of bad) {
      for (const response of [
        await get(`/authorize?${params.toString()}`),
        await post("/authorize", `${params.toString()}&access_key=${KEY}`),
      ]) {
        expect([response.status, response.headers.get("location")]).toEqual([400, null]);
        await expect(response.text()).resolves.toContain(message);
      }
    }
    await expect(get("/authorize").then((r) => r.status)).resolves.toBe(400);
  });

  it.each([
    [{ response_type: "token" }, "unsupported_response_type"],
    [{ response_type: null }, "unsupported_response_type"],
    [{ code_challenge_method: "plain" }, "invalid_request"],
    [{ code_challenge_method: null }, "invalid_request"],
    [{ code_challenge: null }, "invalid_request"],
    [{ code_challenge: "short" }, "invalid_request"],
    [{ code_challenge: `${CHALLENGE}x` }, "invalid_request"],
    [{ code_challenge: `x${CHALLENGE}` }, "invalid_request"],
    [{ resource: "https://evil.example/mcp" }, "invalid_target"],
  ])("sends the client back for %j", async (changes, error) => {
    const client = await clientId();
    const response = await get(`/authorize?${asking(client, changes).toString()}`);

    expect(response.status).toBe(303);
    const back = new URL(must(response.headers.get("location")));
    expect(`${back.origin}${back.pathname}`).toBe(CHATGPT);
    expect(Object.fromEntries(back.searchParams)).toEqual({ error, state: "s-1", iss: ORIGIN });
  });

  it("takes a request with no state or resource", async () => {
    const client = await clientId();
    const form = asking(client, { state: null, resource: null });
    form.set("access_key", KEY);
    const response = await post("/authorize", form);

    const back = new URL(must(response.headers.get("location")));
    expect([...back.searchParams.keys()]).toEqual(["code", "iss"]);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("gives a code for the right key only", async () => {
    const client = await clientId();
    const form = asking(client);
    for (const wrong of [null, "nope", `${KEY}x`]) {
      if (wrong !== null) form.set("access_key", wrong);
      const response = await post("/authorize", form);
      expect([response.status, response.headers.get("location")]).toEqual([401, null]);
      const html = await response.text();
      expect(html).toContain('role="alert">That is not the access key.');
      expect(html).not.toContain(KEY);
    }

    form.set("access_key", ` ${KEY}\n`);
    const response = await post("/authorize", form);

    expect(response.status).toBe(303);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const back = new URL(must(response.headers.get("location")));
    expect([...back.searchParams.keys()]).toEqual(["code", "state", "iss"]);
    expect(back.href).not.toContain(KEY);
  });

  it("refuses a form of another type or too large", async () => {
    await expect(post("/authorize", "{}", "application/json").then((r) => r.status)).resolves.toBe(
      415,
    );
    await expect(post("/authorize", "a".repeat(17_000)).then((r) => r.status)).resolves.toBe(413);
  });

  it("shares the limit on wrong keys with /mcp, and still takes the right one", async () => {
    const client = await clientId();
    const form = asking(client);
    form.set("access_key", "nope");
    for (let i = 0; i < 10; i++) {
      await expect(post("/authorize", form).then((r) => r.status)).resolves.toBe(401);
      await expect(mcp("nope").then((r) => r.status)).resolves.toBe(401);
    }

    const limited = await post("/authorize", form);
    expect(limited.status).toBe(429);
    await expect(limited.text()).resolves.toContain("Too many wrong keys");
    await expect(mcp("nope").then((r) => r.status)).resolves.toBe(429);
    await expect(codeFor(client)).resolves.toMatch(/^wdo\./);
    await expect(mcp(KEY).then((r) => r.status)).resolves.toBe(200);
  });
});

describe("tokens", () => {
  it("trades a code for tokens that open /mcp", async () => {
    const client = await clientId();
    const response = await ask(exchange(client, await codeFor(client), { resource: RESOURCE }));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const tokens = (await response.json()) as Tokens;
    expect(tokens).toEqual({
      access_token: expect.stringMatching(/^wda\./) as string,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: expect.stringMatching(/^wdr\./) as string,
      scope: "trips offline_access",
    });
    const served = await mcp(tokens.access_token);
    await expect(served.text()).resolves.toBe("served");
  });

  it("takes a code once, even after others expire", async () => {
    const { client, code } = await signIn();
    await expect(ask(exchange(client, code)).then(failure)).resolves.toEqual([
      400,
      "invalid_grant",
    ]);
    vi.setSystemTime(START + 119_999);
    await expect(ask(exchange(client, code)).then(failure)).resolves.toEqual([
      400,
      "invalid_grant",
    ]);
    vi.setSystemTime(START + 120_000);
    await expect(ask(exchange(client, code)).then(failure)).resolves.toEqual([
      400,
      "invalid_grant",
    ]);
  });

  it("takes a code for two minutes", async () => {
    const client = await clientId();
    const [early, late] = [await codeFor(client), await codeFor(client)];
    vi.setSystemTime(START + 119_999);
    await expect(ask(exchange(client, early)).then((r) => r.status)).resolves.toBe(200);
    vi.setSystemTime(START + 120_000);
    await expect(ask(exchange(client, late)).then(failure)).resolves.toEqual([
      400,
      "invalid_grant",
    ]);
  });

  it("binds a code to its client, return address and verifier", async () => {
    const client = await clientId();
    const other = await clientId(CLAUDE);
    const code = await codeFor(client);
    const wrong = [
      exchange(other, code),
      exchange(client, code, { redirect_uri: CLAUDE }),
      exchange(client, code, { code_verifier: "w".repeat(43) }),
      exchange(client, code, { code_verifier: CHALLENGE }),
      exchange(client, code, { code_verifier: "" }),
      exchange(client, tampered(code, 1)),
      exchange(client, tampered(code, 2)),
      { grant_type: "authorization_code" },
    ];
    for (const params of wrong) {
      await expect(ask(params).then(failure)).resolves.toEqual([400, "invalid_grant"]);
    }
    await expect(ask(exchange(client, code)).then((r) => r.status)).resolves.toBe(200);
  });

  it.each([
    ["short", "v".repeat(42)],
    ["long", "v".repeat(129)],
    ["spelled with a space", `${"v".repeat(43)} `],
    ["led by a space", ` ${"v".repeat(43)}`],
  ])("refuses a verifier that is too %s, though it matches", async (_, verifier) => {
    const client = await clientId();
    const form = asking(client, { code_challenge: s256(verifier) });
    form.set("access_key", KEY);
    const back = must((await post("/authorize", form)).headers.get("location"));
    const code = must(new URL(back).searchParams.get("code"));

    await expect(
      ask(exchange(client, code, { code_verifier: verifier })).then(failure),
    ).resolves.toEqual([400, "invalid_grant"]);
  });

  it("refuses other resources, grants, repeats, types and sizes", async () => {
    const client = await clientId();
    const good = exchange(client, await codeFor(client));
    const cases: [string, string][] = [
      [
        new URLSearchParams({ ...good, resource: "https://x.example/mcp" }).toString(),
        "invalid_target",
      ],
      [`${new URLSearchParams(good).toString()}&code=${good.code}`, "invalid_request"],
      ["grant_type=password", "unsupported_grant_type"],
      ["", "unsupported_grant_type"],
    ];
    for (const [body, error] of cases) {
      await expect(post("/token", body).then(failure)).resolves.toEqual([400, error]);
    }
    await expect(post("/token", "{}", "application/json").then((r) => r.status)).resolves.toBe(415);
    await expect(post("/token", "a".repeat(17_000)).then((r) => r.status)).resolves.toBe(413);
  });

  it("renews with a refresh token, at once and again, for its own client", async () => {
    const { client, refresh_token } = await signIn();
    const both = await Promise.all([
      refresh(client, refresh_token),
      refresh(client, refresh_token),
    ]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    await expect(refresh(await clientId(CLAUDE), refresh_token).then(failure)).resolves.toEqual([
      400,
      "invalid_grant",
    ]);
    for (const bad of [tampered(refresh_token, 1), tampered(refresh_token, 2), ""]) {
      await expect(refresh(client, bad).then(failure)).resolves.toEqual([400, "invalid_grant"]);
    }
  });

  it("expires an access token after an hour and an unused refresh token after 90 days", async () => {
    const { client, access_token, refresh_token } = await signIn();
    vi.setSystemTime(START + 3_599_999);
    await expect(mcp(access_token).then((r) => r.status)).resolves.toBe(200);
    vi.setSystemTime(START + 3_600_000);
    await expect(mcp(access_token).then((r) => r.status)).resolves.toBe(401);

    const day = 24 * 3_600_000;
    vi.setSystemTime(START + 90 * day - 1);
    const renewed = (await (await refresh(client, refresh_token)).json()) as Tokens;
    vi.setSystemTime(START + 90 * day);
    await expect(refresh(client, refresh_token).then(failure)).resolves.toEqual([
      400,
      "invalid_grant",
    ]);
    await expect(refresh(client, renewed.refresh_token).then((r) => r.status)).resolves.toBe(200);
  });

  it("never lets one kind of value pass as another", async () => {
    const { client, code, access_token, refresh_token } = await signIn();
    const relabelled = [client, code, refresh_token].map((v) => v.replace(/^wd./, "wda"));
    for (const value of [client, code, refresh_token, ...relabelled]) {
      await expect(mcp(value).then((r) => r.status)).resolves.toBe(401);
    }
    for (const value of [access_token, code, client]) {
      for (const token of [value, value.replace(/^wd./, "wdr")]) {
        await expect(refresh(client, token).then(failure)).resolves.toEqual([400, "invalid_grant"]);
      }
    }
    await expect(
      ask(exchange(client, refresh_token.replace("wdr", "wdo"))).then(failure),
    ).resolves.toEqual([400, "invalid_grant"]);
  });

  it("outlives a restart, but not another access key or address", async () => {
    const { client, access_token, refresh_token } = await signIn();
    const restarted = await listen();
    await expect(mcp(access_token, restarted).then((r) => r.status)).resolves.toBe(200);
    await expect(refresh(client, refresh_token, restarted).then((r) => r.status)).resolves.toBe(
      200,
    );

    for (const at of [await listen("o".repeat(32)), await listen(KEY, "https://other.example")]) {
      await expect(mcp(access_token, at).then((r) => r.status)).resolves.toBe(401);
      await expect(refresh(client, refresh_token, at).then(failure)).resolves.toEqual([
        400,
        "invalid_grant",
      ]);
    }
  });
});

describe("401 on /mcp", () => {
  const METADATA = `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`;

  it("points to the metadata, and says when a token was refused", async () => {
    const none = await fetch(`${base}/mcp`, { method: "POST" });
    expect([none.status, none.headers.get("www-authenticate")]).toEqual([401, METADATA]);

    const bad = await mcp("nope");
    expect(bad.headers.get("www-authenticate")).toBe(`${METADATA}, error="invalid_token"`);
  });

  it("counts neither a missing token nor an old one as a wrong key", async () => {
    const { client, access_token, refresh_token } = await signIn();
    vi.setSystemTime(START + 3_600_000);
    for (let i = 0; i < 25; i++) {
      await expect(mcp(access_token).then((r) => r.status)).resolves.toBe(401);
      await expect(fetch(`${base}/mcp`, { method: "POST" }).then((r) => r.status)).resolves.toBe(
        401,
      );
    }
    await expect(mcp("nope").then((r) => r.status)).resolves.toBe(401);
    await expect(refresh(client, refresh_token).then((r) => r.status)).resolves.toBe(200);
    await expect(mcp(randomBytes(32).toString("hex")).then((r) => r.status)).resolves.toBe(401);
  });
});
