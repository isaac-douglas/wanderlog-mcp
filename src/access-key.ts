// What a single-user HTTP server answers before a request reaches Express or MCP.
import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestListener, ServerResponse } from "node:http";
import { oauth } from "./oauth.js";

const MIN_KEY_LENGTH = 32;
/** Wrong keys answered 401 in each window; further ones get 429. The right key is never counted. */
const MAX_WRONG = 20;
const WINDOW_MS = 60_000;

/** The key from WANDERLOG_ACCESS_KEY. Its errors never quote it. */
export function readAccessKey(raw: string): string {
  // A secret piped in from a file or a command often ends in a newline
  const key = raw.replace(/[\r\n]+$/, "");
  if (key.length < MIN_KEY_LENGTH) {
    throw new Error(
      `WANDERLOG_ACCESS_KEY must be at least ${String(MIN_KEY_LENGTH)} characters long`,
    );
  }
  if (!/^[!-~]+$/.test(key)) {
    throw new Error(
      "WANDERLOG_ACCESS_KEY may hold only printable ASCII characters, with no spaces",
    );
  }
  return key;
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function reply(res: ServerResponse, status: number, body: object, headers = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/** Refuses a request without reading its body, and drops the connection it would come on. */
function refuse(res: ServerResponse, status: number, message: string, headers = {}): void {
  const body = { jsonrpc: "2.0", error: { code: -32000, message }, id: null };
  reply(res, status, body, { Connection: "close", ...headers });
}

/**
 * Lets through to `serve` only POST and DELETE on /mcp with `Authorization: Bearer <key>`. Without a
 * `publicUrl` no refusal has a WWW-Authenticate header, which would have Claude start an OAuth sign-in.
 * With one, OAuth's own paths are answered too, and an access token it issued serves as the key does.
 */
export function guard(
  key: string,
  version: string,
  serve: RequestListener,
  publicUrl?: string,
): RequestListener {
  const expected = digest(key);
  let windowStart = 0;
  let wrong = 0;

  // Hashed, so that both sides have one length and the comparison takes one time
  const isKey = (given: string) => timingSafeEqual(digest(given), expected);
  const wrongKey = () => {
    // A limit for everyone, as all of Claude's requests come from shared addresses
    if (Date.now() - windowStart >= WINDOW_MS) {
      windowStart = Date.now();
      wrong = 0;
    }
    wrong++;
    return wrong > MAX_WRONG ? 429 : 401;
  };
  const auth = publicUrl === undefined ? undefined : oauth(publicUrl, key, { isKey, wrongKey });

  return (req, res) => {
    const path = String(req.url?.split("?")[0]);
    if (path === "/healthz" && req.method === "GET") {
      reply(res, 200, { status: "ok", version });
      return;
    }
    if (path !== "/mcp") {
      if (!auth?.handle(req, res, path)) refuse(res, 404, "Not found");
      return;
    }

    const given = /^Bearer +(.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!isKey(given) && !auth?.accepts(given)) {
      // An OAuth client's first request has no token, and its expired one is no guess at the key:
      // both must get a 401 to go on, however many there are
      const counted = !auth || (given !== "" && !auth.isToken(given));
      if (counted && wrongKey() === 429) {
        refuse(res, 429, "Too many refused requests", { "Retry-After": "60" });
      } else {
        const headers = auth ? { "WWW-Authenticate": auth.challenge(given !== "") } : {};
        refuse(res, 401, "Unauthorized", headers);
      }
      return;
    }

    // Nothing is ever sent on a GET stream, which would only hold a connection open
    if (req.method !== "POST" && req.method !== "DELETE") {
      refuse(res, 405, "Method not allowed", { Allow: "POST, DELETE" });
      return;
    }
    serve(req, res);
  };
}
