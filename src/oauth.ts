// OAuth 2.1 sign-in for a single-user server, for clients that take no static key (ChatGPT).
// Stateless: everything handed out is signed with a key derived from the access key, so it
// survives a restart, and a new access key revokes it all. Nothing here is logged.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const CODE_MS = 2 * 60_000;
const ACCESS_SECONDS = 60 * 60;
const ACCESS_MS = ACCESS_SECONDS * 1000;
const REFRESH_MS = 90 * 24 * 60 * 60_000;
const BODY_LIMIT = 16 * 1024;
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_LENGTH = 512;
const SCOPE = "trips";
const SCOPES = [SCOPE, "offline_access"];
const LOOPBACK = ["localhost", "127.0.0.1"];
const ACCESS_PREFIX = "wda.";

/** What each signed value is for. Each has its own key, so that none passes as another. */
type Kind = "wdc" | "wdo" | "wda" | "wdr";

interface Claims {
  /** The resource the value is for. */
  aud: string;
  /** Milliseconds; a client id has none, as clients keep theirs for good. */
  exp?: number;
}
interface Client extends Claims {
  uris: string[];
}
interface Grant extends Claims {
  /** A hash of the client id. */
  cid: string;
}
interface Code extends Grant {
  uri: string;
  challenge: string;
  jti: string;
}

/**
 * The server's public address, as an origin, or undefined to leave OAuth off. Never taken from
 * a request, whose Host header anyone can set.
 */
export function readPublicUrl(env: NodeJS.ProcessEnv): string | undefined {
  const app = env["FLY_APP_NAME"];
  const raw = env["WANDERLOG_PUBLIC_URL"] ?? (app ? `https://${app}.fly.dev` : undefined);
  if (raw === undefined || raw === "") return undefined;
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  const secure =
    url?.protocol === "https:" || (url?.protocol === "http:" && LOOPBACK.includes(url.hostname));
  // The href of a bare origin is the origin and a slash: no path, query or user name
  if (!url || !secure || url.href !== `${url.origin}/`) {
    throw new Error(
      "WANDERLOG_PUBLIC_URL must be an https address with no path, such as https://example.com",
    );
  }
  return url.origin;
}

/** Only ChatGPT's and Claude's own callbacks, and a program on the user's device. */
function allowedRedirect(raw: string): boolean {
  if (raw.length > MAX_REDIRECT_LENGTH || /[?#]/.test(raw) || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  // Anything URL would rewrite (dot segments, other spellings of a host, an empty user) is refused
  if (url.href !== raw || url.username !== "" || url.password !== "") return false;
  if (url.protocol === "http:") return LOOPBACK.includes(url.hostname);
  if (raw === "https://claude.ai/api/mcp/auth_callback") return true;
  return (
    url.origin === "https://chatgpt.com" &&
    /^\/(connector_platform_oauth_redirect|connector\/oauth\/[\w-]+)$/.test(url.pathname)
  );
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();
const hash = (value: string): string => sha256(value).toString("base64url");

function signer(accessKey: string) {
  const keys = new Map<Kind, Buffer>();
  const mac = (kind: Kind, body: string): string => {
    let key = keys.get(kind);
    if (!key) {
      key = Buffer.from(hkdfSync("sha256", accessKey, "wanderdog-oauth", kind, 32));
      keys.set(kind, key);
    }
    return createHmac("sha256", key).update(`${kind}.${body}`).digest("base64url");
  };
  return {
    sign: (kind: Kind, claims: Claims): string => {
      const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
      return `${kind}.${body}.${mac(kind, body)}`;
    },
    /** The claims of a value this server signed as `kind`, for this resource and still in time. */
    verify: (kind: Kind, value: string, aud: string): unknown => {
      const [prefix, body, signature, ...rest] = value.split(".");
      if (prefix !== kind || body === undefined || signature === undefined || rest.length > 0) {
        return undefined;
      }
      // Compared as text, hashed to one length: no second spelling of a signature passes
      if (!timingSafeEqual(sha256(signature), sha256(mac(kind, body)))) return undefined;
      // Signed by us, so its shape is ours
      const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Claims;
      if (claims.aud !== aud) return undefined;
      return claims.exp !== undefined && Date.now() >= claims.exp ? undefined : claims;
    },
  };
}

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function json(res: ServerResponse, status: number, body: object, headers = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...NO_STORE, ...headers });
  res.end(JSON.stringify(body));
}

function oauthError(res: ServerResponse, error: string, description: string, status = 400): void {
  json(res, status, { error, error_description: description }, { Pragma: "no-cache" });
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => String(ESCAPES[c]));

const STYLE =
  "body{font:17px/1.5 -apple-system,system-ui,sans-serif;margin:0 auto;max-width:26rem;padding:1.5rem}" +
  "label{display:block;font-weight:600;margin:1.5rem 0 .25rem}" +
  "input,button{box-sizing:border-box;width:100%;font:inherit;padding:.75rem;border-radius:.5rem;border:1px solid #888}" +
  "button{margin-top:1rem;background:#1a5fd0;color:#fff;border:0}" +
  ".error{color:#b00020;font-weight:600}" +
  ".sr{position:absolute;width:1px;height:1px;opacity:0}";

// No form-action: browsers apply it to the redirect that follows the form, to another site
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  ...NO_STORE,
  "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${sha256(STYLE).toString("base64")}'; base-uri 'none'; frame-ancestors 'none'`,
  "Referrer-Policy": "no-referrer",
};

function page(res: ServerResponse, status: number, content: string): void {
  res.writeHead(status, PAGE_HEADERS);
  res.end(
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<title>Wanderdog sign-in</title><style>${STYLE}</style></head><body><main>${content}</main></body></html>`,
  );
}

const errorPage = (res: ServerResponse, message: string): void => {
  page(res, 400, `<h1>Cannot sign in</h1><p>${escape(message)}</p>`);
};

const PARAMETERS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
];

/** A parameter's value; empty when absent, which nothing accepts. */
const param = (params: URLSearchParams, name: string): string => params.get(name) ?? "";

function signInPage(
  res: ServerResponse,
  status: number,
  params: URLSearchParams,
  problem?: string,
): void {
  const uri = new URL(param(params, "redirect_uri"));
  const where =
    uri.protocol === "http:" ? `a program on your device (${uri.host})` : `the site ${uri.host}`;
  const hidden = PARAMETERS.filter((name) => params.has(name))
    .map((name) => `<input type="hidden" name="${name}" value="${escape(param(params, name))}">`)
    .join("");
  page(
    res,
    status,
    "<h1>Allow access to your trips?</h1>" +
      `<p><strong>${escape(where)}</strong> will be able to read, change and delete your Wanderlog trips.</p>` +
      (problem === undefined ? "" : `<p class="error" role="alert">${escape(problem)}</p>`) +
      `<form method="post" action="/authorize">${hidden}` +
      // Gives a password manager a name to file the key under
      '<input class="sr" type="text" name="username" value="Wanderdog" autocomplete="username" tabindex="-1" aria-hidden="true" readonly>' +
      '<label for="key">Access key</label>' +
      '<input id="key" type="password" name="access_key" autocomplete="current-password" autocapitalize="off" spellcheck="false" required>' +
      '<button type="submit">Allow</button></form>',
  );
}

function redirect(res: ServerResponse, uri: string, query: Record<string, string | null>): void {
  const location = new URL(uri);
  for (const [name, value] of Object.entries(query)) {
    if (value !== null) location.searchParams.set(name, value);
  }
  res.writeHead(303, { Location: location.href, ...NO_STORE, "Referrer-Policy": "no-referrer" });
  res.end();
}

const repeated = (params: URLSearchParams): boolean =>
  new Set(params.keys()).size !== [...params.keys()].length;

/** The body of a POST of the given type; undefined once it has been answered with a refusal. */
async function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  type: string,
): Promise<string | undefined> {
  const refuse = (status: number, message: string) => {
    oauthError(res, "invalid_request", message, status);
  };
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== type) {
    res.setHeader("Connection", "close");
    refuse(415, `The request must be ${type}`);
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) {
      res.setHeader("Connection", "close");
      refuse(413, "The request body is too large");
      return undefined;
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString();
}

export interface KeyCheck {
  isKey(given: string): boolean;
  /** Counts a wrong key and gives the status to answer it with. */
  wrongKey(): 401 | 429;
}

export interface OAuth {
  /** Answers a request to one of OAuth's own paths; false for any other. */
  handle(req: IncomingMessage, res: ServerResponse, path: string): boolean;
  accepts(token: string): boolean;
  /** Whether a refused value is an old or foreign access token rather than a guess at the key. */
  isToken(value: string): boolean;
  /** The WWW-Authenticate header of a 401 on /mcp. */
  challenge(sent: boolean): string;
}

export function oauth(origin: string, accessKey: string, keys: KeyCheck): OAuth {
  const resource = `${origin}/mcp`;
  const { sign, verify } = signer(accessKey);
  /** Codes already exchanged, until they would have expired anyway. */
  const used = new Map<string, number>();

  const protectedResource = {
    resource,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
  };
  const authorizationServer = {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
  const documents = new Map<string, object>([
    ["/.well-known/oauth-protected-resource", protectedResource],
    ["/.well-known/oauth-protected-resource/mcp", protectedResource],
    ["/.well-known/oauth-authorization-server", authorizationServer],
    ["/.well-known/oauth-authorization-server/mcp", authorizationServer],
  ]);

  async function register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res, "application/json");
    if (body === undefined) return;
    let metadata: unknown;
    try {
      metadata = JSON.parse(body);
    } catch {
      oauthError(res, "invalid_client_metadata", "The request body is not JSON");
      return;
    }
    const uris = (metadata as { redirect_uris?: unknown } | null)?.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every((uri): uri is string => typeof uri === "string" && allowedRedirect(uri))
    ) {
      oauthError(res, "invalid_redirect_uri", "Only ChatGPT, Claude and loopback are allowed");
      return;
    }
    // Whatever secret method was asked for: a public client, proved by PKCE
    json(res, 201, {
      client_id: sign("wdc", { aud: resource, uris } as Client),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: authorizationServer.grant_types_supported,
      response_types: authorizationServer.response_types_supported,
    });
  }

  /** Whether an authorization request may go on; otherwise it has been answered. */
  function checked(res: ServerResponse, params: URLSearchParams): boolean {
    if (repeated(params)) {
      errorPage(res, "A parameter was sent twice.");
      return false;
    }
    const client = verify("wdc", param(params, "client_id"), resource) as Client | undefined;
    if (!client) {
      errorPage(res, "This app is not registered here. Remove the connector and add it again.");
      return false;
    }
    const uri = param(params, "redirect_uri");
    if (!client.uris.includes(uri)) {
      errorPage(res, "This app asked to return to an address it did not register.");
      return false;
    }
    const target = params.get("resource");
    let error: string | undefined;
    if (params.get("response_type") !== "code") error = "unsupported_response_type";
    else if (
      params.get("code_challenge_method") !== "S256" ||
      !/^[\w-]{43}$/.test(param(params, "code_challenge"))
    ) {
      error = "invalid_request";
    } else if (target !== null && target !== resource) error = "invalid_target";
    if (error === undefined) return true;
    redirect(res, uri, { error, state: params.get("state"), iss: origin });
    return false;
  }

  async function allow(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res, "application/x-www-form-urlencoded");
    if (body === undefined) return;
    const params = new URLSearchParams(body);
    if (!checked(res, params)) return;
    // A key pasted on a phone often brings a space with it, and holds none
    if (!keys.isKey(param(params, "access_key").trim())) {
      const status = keys.wrongKey();
      signInPage(
        res,
        status,
        params,
        status === 429
          ? "Too many wrong keys. The right key still works."
          : "That is not the access key.",
      );
      return;
    }
    const uri = param(params, "redirect_uri");
    const code = sign("wdo", {
      aud: resource,
      exp: Date.now() + CODE_MS,
      cid: hash(param(params, "client_id")),
      uri,
      challenge: param(params, "code_challenge"),
      jti: randomBytes(16).toString("base64url"),
    } as Code);
    redirect(res, uri, { code, state: params.get("state"), iss: origin });
  }

  function issue(res: ServerResponse, cid: string): void {
    const now = Date.now();
    json(
      res,
      200,
      {
        access_token: sign("wda", { aud: resource, exp: now + ACCESS_MS }),
        token_type: "Bearer",
        expires_in: ACCESS_SECONDS,
        refresh_token: sign("wdr", { aud: resource, exp: now + REFRESH_MS, cid } as Grant),
        scope: SCOPES.join(" "),
      },
      { Pragma: "no-cache" },
    );
  }

  /** A code's claims, once, to the client that proves it asked for it. */
  function redeem(params: URLSearchParams): Code | undefined {
    const code = verify("wdo", param(params, "code"), resource) as Code | undefined;
    const verifier = param(params, "code_verifier");
    for (const [jti, exp] of used) if (Date.now() >= exp) used.delete(jti);
    if (
      !code ||
      used.has(code.jti) ||
      code.cid !== hash(param(params, "client_id")) ||
      code.uri !== params.get("redirect_uri") ||
      !/^[\w.~-]{43,128}$/.test(verifier) ||
      hash(verifier) !== code.challenge
    ) {
      return undefined;
    }
    used.set(code.jti, Date.now() + CODE_MS);
    return code;
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res, "application/x-www-form-urlencoded");
    if (body === undefined) return;
    const params = new URLSearchParams(body);
    const grant = params.get("grant_type");
    const target = params.get("resource");
    if (repeated(params)) oauthError(res, "invalid_request", "A parameter was sent twice");
    else if (target !== null && target !== resource) {
      oauthError(res, "invalid_target", "That resource is not served here");
    } else if (grant === "authorization_code") {
      const code = redeem(params);
      if (code) issue(res, code.cid);
      else oauthError(res, "invalid_grant", "The code is not valid for this request");
    } else if (grant === "refresh_token") {
      const old = verify("wdr", param(params, "refresh_token"), resource) as Grant | undefined;
      if (old?.cid === hash(param(params, "client_id"))) issue(res, old.cid);
      else oauthError(res, "invalid_grant", "The refresh token is not valid");
    } else oauthError(res, "unsupported_grant_type", "That grant type is not supported");
  }

  function authorize(req: IncomingMessage, res: ServerResponse): void {
    const url = String(req.url);
    const start = url.indexOf("?");
    const params = new URLSearchParams(start === -1 ? "" : url.slice(start));
    if (checked(res, params)) signInPage(res, 200, params);
  }

  const routes = new Map<
    string,
    Map<string, (req: IncomingMessage, res: ServerResponse) => unknown>
  >([
    ["/register", new Map([["POST", register]])],
    ["/token", new Map([["POST", token]])],
    [
      "/authorize",
      new Map<string, (req: IncomingMessage, res: ServerResponse) => unknown>([
        ["GET", authorize],
        ["POST", allow],
      ]),
    ],
  ]);
  for (const [path, document] of documents) {
    const answer = (_req: IncomingMessage, res: ServerResponse) => {
      json(res, 200, document);
    };
    routes.set(path, new Map([["GET", answer]]));
  }

  return {
    handle(req, res, path) {
      const route = routes.get(path);
      if (!route) return false;
      const answer = route.get(String(req.method));
      if (!answer) {
        const headers = { Allow: [...route.keys()].join(", "), Connection: "close" };
        json(res, 405, { error: "invalid_request" }, headers);
        return true;
      }
      // Only a request cut off while its body is read fails, and there is no one to answer
      void Promise.resolve(answer(req, res)).catch(() => res.destroy());
      return true;
    },
    accepts: (value) => verify("wda", value, resource) !== undefined,
    isToken: (value) => value.startsWith(ACCESS_PREFIX),
    challenge: (sent) =>
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` +
      (sent ? ', error="invalid_token"' : ""),
  };
}
