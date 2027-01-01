#!/usr/bin/env node
import { createHash } from "node:crypto";
import type { RequestListener } from "node:http";
import { finished } from "node:stream";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { loadConfig, normalizeCookie, type Config } from "./config.js";
import { createContext } from "./context.js";
import { guard, readAccessKey } from "./access-key.js";
import { readPublicUrl } from "./oauth.js";
import { VERSION } from "./version.js";
import { RestClient } from "./transport/rest.js";
import { ShareDBPool } from "./transport/sharedb.js";
import { TripCache } from "./cache/trip-cache.js";
import type { AppContext } from "./context.js";
import {
  WanderlogAuthError,
  WanderlogError,
  WanderlogValidationError,
  loginFailureStatus,
  useHostedLoginAdvice,
} from "./errors.js";
import { buildServer, checkAuth } from "./server.js";
import { nonEmpty } from "./guards.js";
import { isBusy, writesSettled } from "./lifecycle.js";

// --- sessions, one per login ---

interface Session {
  ctx: AppContext;
  lastUsed: number;
  /** Requests being served from it. */
  holds: number;
}

const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_SESSIONS = 100;
const MAX_PER_USER = 3;
/** By a hash of the connect.sid value, in the order of last use. */
const sessions = new Map<string, Session>();
const pendingLogins = new Map<string, { promise: Promise<Session>; waiting: { count: number } }>();

/** Cookies Wanderlog lately refused, so that repeating one does not ask it again. */
const refusedLogins = new Map<string, { until: number; error: WanderlogAuthError }>();
const REFUSED_TTL_MS = 60_000;
const MAX_REFUSED = 1000;

class BusyError extends Error {}

/** Its pool opens nothing once closed, so work that outlives the session cannot leak a socket. */
class SessionPool extends ShareDBPool {
  private closed = false;

  override get(tripKey: string) {
    if (this.closed) throw new WanderlogError("This session was closed", "ws_closed");
    return super.get(tripKey);
  }

  override closeAll(): void {
    this.closed = true;
    super.closeAll();
  }
}

/** Forgets the oldest entries until no more than `max` are left. */
function trim<Value>(map: Map<string, Value>, max: number) {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
}

const inUse = (session: Session): boolean => session.holds > 0 || isBusy(session.ctx);

function retire(key: string, session: Session): void {
  session.ctx.pool.closeAll();
  sessions.delete(key);
}

/** Puts a session at the back of the queue for retiring. */
function touch(key: string, session: Session): void {
  session.lastUsed = Date.now();
  sessions.delete(key);
  sessions.set(key, session);
}

/** Retires the longest unused idle session while its user, or the server, has no room. */
function makeRoom(userId: number): void {
  const limits: [number, (session: Session) => boolean][] = [
    [MAX_PER_USER, (session) => session.ctx.userId === userId],
    [MAX_SESSIONS, () => true],
  ];
  for (const [max, counted] of limits) {
    const matching = [...sessions].filter(([, session]) => counted(session));
    if (matching.length < max) continue;
    const idle = matching.find(([, session]) => !inUse(session));
    if (!idle) throw new BusyError("The server is busy with other sessions. Retry in a moment.");
    retire(...idle);
  }
}

function evictStaleSessions() {
  const now = Date.now();
  for (const [key, session] of sessions) {
    if (now - session.lastUsed > SESSION_TTL_MS && !inUse(session)) retire(key, session);
  }
}

// Run eviction every 2 minutes
setInterval(evictStaleSessions, 2 * 60 * 1000).unref();

/**
 * The connect.sid value of a Cookie header. It alone is the login: keyed or sent with whatever
 * else the header holds, one login could be any number of sessions.
 */
function sessionId(cookieHeader: string): string {
  const value = /(?:^|;)\s*connect\.sid=([^;]*)/.exec(cookieHeader)?.[1];
  if (!value) {
    throw new WanderlogValidationError("WANDERLOG_COOKIE does not look like a connect.sid cookie");
  }
  return value;
}

async function logIn(
  key: string,
  cookieHeader: string,
  waiting: { count: number },
): Promise<Session> {
  const config: Config = {
    cookieHeader,
    baseUrl: process.env["WANDERLOG_BASE_URL"] ?? "https://wanderlog.com",
    wsBaseUrl: process.env["WANDERLOG_WS_BASE_URL"] ?? "wss://wanderlog.com",
    userAgent:
      process.env["WANDERLOG_USER_AGENT"] ??
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  };
  const rest = new RestClient(config);
  const pool = new SessionPool(config);
  const tripCache = new TripCache(rest, pool);

  const user = await rest.getUser().catch((err: unknown) => {
    // Only a refusal: an outage says nothing about the cookie
    if (err instanceof WanderlogAuthError) {
      refusedLogins.set(key, { until: Date.now() + REFUSED_TTL_MS, error: err });
      trim(refusedLogins, MAX_REFUSED);
    }
    throw err;
  });
  const ctx: AppContext = { config, rest, pool, tripCache, userId: user.id, authenticated: true };

  makeRoom(user.id);
  // Held at once for every request waiting, so that the next login cannot retire it
  const session = { ctx, lastUsed: Date.now(), holds: waiting.count };
  sessions.set(key, session);
  return session;
}

/** A session held for one request, which must `release` it. */
async function acquire(cookieRaw: string): Promise<{ key: string; session: Session }> {
  const sid = sessionId(normalizeCookie(cookieRaw));
  const key = createHash("sha256").update(sid).digest("hex").slice(0, 16);

  const cached = sessions.get(key);
  if (cached) {
    cached.holds++;
    return { key, session: cached };
  }

  const refused = refusedLogins.get(key);
  if (refused && Date.now() < refused.until) throw refused.error;

  // Deduplicate concurrent requests for the same login
  let pending = pendingLogins.get(key);
  if (pending) {
    pending.waiting.count++;
  } else {
    // Counted up until the login ends, which is after Wanderlog has answered
    const waiting = { count: 1 };
    pending = { promise: logIn(key, `connect.sid=${sid}`, waiting), waiting };
    pendingLogins.set(key, pending);
    const done = () => pendingLogins.delete(key);
    pending.promise.then(done, done);
  }
  return { key, session: await pending.promise };
}

function release(key: string, session: Session): void {
  session.holds--;
  // Still listed: a held session is never retired
  touch(key, session);
}

// --- single-user mode: one login, behind the server's own access key ---

interface Owner {
  accessKey: string;
  /** Where OAuth says the server is; undefined leaves OAuth off. */
  publicUrl: string | undefined;
  ctx: AppContext;
}

/** Undefined without WANDERLOG_ACCESS_KEY: each request then brings its own login. */
function singleUser(): Owner | undefined {
  const raw = process.env["WANDERLOG_ACCESS_KEY"];
  if (raw === undefined) return undefined;
  const accessKey = readAccessKey(raw);
  if (!process.env["WANDERLOG_COOKIE"]) {
    throw new Error("WANDERLOG_COOKIE must be set when WANDERLOG_ACCESS_KEY is");
  }
  const publicUrl = readPublicUrl(process.env);
  useHostedLoginAdvice();
  return { accessKey, publicUrl, ctx: createContext(loadConfig()) };
}

/** An error's own text can quote a request, so a single-user server logs only its kind. */
function report(what: string, err: unknown): void {
  const hosted = process.env["WANDERLOG_ACCESS_KEY"] !== undefined;
  console.error(`[wanderdog] ${what}:`, hosted ? (err as Error).name : err);
}

// --- extract cookie from Authorization header or query param ---

function extractCookie(req: Pick<Request, "headers" | "url">): string | null {
  const auth = req.headers.authorization;
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (match?.[1]) return match[1];
  }

  // Fall back to ?token= query parameter (for clients without Bearer support)
  return nonEmpty(new URL(req.url, "http://localhost").searchParams.get("token")) ?? null;
}

// --- what a request must pass before it is served ---

// Time to receive a request, not to answer it
const HEADERS_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** For the owner of a single-user server, whose notes and lists can pass Express's 100 kB. */
const OWNER_BODY_LIMIT = "1mb";
/** How often Node looks for requests over those limits; by default only every 30 s. */
const TIMEOUT_CHECK_MS = 1_000;
const LOCAL_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

/** A comma-separated environment variable. */
function listed(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Browsers name the page a request comes from. Other sites are refused, as the MCP spec asks,
 * against DNS rebinding. Clients that are not browsers send no Origin.
 */
function checkOrigin(allowed: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const { origin } = req.headers;
    if (
      origin === undefined ||
      allowed.includes(origin) ||
      (URL.canParse(origin) && LOCAL_HOSTNAMES.includes(new URL(origin).hostname))
    ) {
      next();
      return;
    }
    sendError(res, 403, "Requests from this Origin are not allowed");
  };
}

function sendError(res: Response, status: number, message: string, code = -32000): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

const BODY_ERRORS = new Map([
  [400, "Request body is not valid JSON"],
  [413, "Request body is too large"],
  [415, "Request body encoding or charset is not supported"],
]);

/** In place of Express's own error page, which carries the stack trace. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express tells an error handler by its four parameters
function answerError(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  const { status = 500 } = err as { status?: number };
  const message = BODY_ERRORS.get(status);
  if (message !== undefined) {
    sendError(res, status, message);
    return;
  }
  report("error handling request", err);
  sendError(res, 500, "Internal server error", -32603);
}

// --- HTTP server ---

/** Answers one authenticated MCP request from a context. */
async function serve(ctx: AppContext, req: Request, res: Response): Promise<void> {
  const server = buildServer(ctx);
  // No sessionIdGenerator: stateless, one transport per request
  const transport = new StreamableHTTPServerTransport({});

  // Before handling: a GET stream is only handled once it has closed
  finished(res, () => {
    // An unhandled rejection here would take down every user's session
    Promise.all([transport.close(), server.close()]).catch((error: unknown) => {
      report("error closing request", error);
    });
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    report("error handling request", error);
    if (!res.headersSent) sendError(res, 500, "Internal server error", -32603);
  }
}

function main() {
  // Every interface by default, as a container must
  const host = process.env["HOST"] ?? "0.0.0.0";
  const owner = singleUser();
  const app = createMcpExpressApp({ host });
  app.use("/mcp", checkOrigin(listed("WANDERLOG_ALLOWED_ORIGINS")));
  const hosts = listed("WANDERLOG_ALLOWED_HOSTS");
  if (hosts.length > 0) app.use("/mcp", hostHeaderValidation(hosts));

  // All MCP methods (POST, GET, DELETE) go through auth + transport so
  // the transport itself decides what's allowed per the spec.
  const handleMcp = async (req: Request, res: Response) => {
    const cookie = extractCookie(req);
    if (!cookie) {
      res.status(401).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message:
            "Missing Authorization header. Set Bearer token to your Wanderlog connect.sid cookie value.",
        },
        id: null,
      });
      return;
    }

    let held: { key: string; session: Session };
    try {
      held = await acquire(cookie);
    } catch (err) {
      if (err instanceof BusyError) {
        res.setHeader("Retry-After", "5");
        sendError(res, 503, err.message);
        return;
      }
      const msg = err instanceof WanderlogError ? err.toUserMessage() : (err as Error).message;
      const status = loginFailureStatus(err);
      const label = status === 403 ? "Authentication failed" : "Wanderlog unavailable";
      console.error(`[wanderdog] ${status === 403 ? "auth failed" : "login check failed"}: ${msg}`);
      res.status(status).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: `${label}: ${msg}` },
        id: null,
      });
      return;
    }

    const { key, session } = held;
    // A request other than a POST calls no tool, and a GET stream may stay open for ever.
    // `finished` also fires for a client that had gone before this was reached, and for the 500
    // that answers anything thrown below
    if (req.method === "POST") {
      finished(res, () => {
        release(key, session);
      });
    } else release(key, session);
    await serve(session.ctx, req, res);
  };

  const route = owner ? (req: Request, res: Response) => serve(owner.ctx, req, res) : handleMcp;
  app.post("/mcp", route);
  app.get("/mcp", route);
  app.delete("/mcp", route);

  // Health check for fly.io
  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.use(answerError);

  const port = parseInt(process.env["PORT"] ?? "3000", 10);
  const address = `${host}:${String(port)}`;
  const server = app.listen(port, host, (error?: Error) => {
    // Express hands a failure to listen to this callback
    if (error) {
      console.error(`[wanderdog] fatal: cannot listen on ${address}: ${error.message}`);
      process.exit(1);
    } else {
      console.log(`[wanderdog] HTTP server listening on ${address}`);
    }
  });
  if (owner) {
    // In front of Express, whose first step is to read the body
    // Express skips a body already read, so this limit replaces the app's own
    const owned = express().use(express.json({ limit: OWNER_BODY_LIMIT }), app, answerError);
    const guarded: RequestListener = guard(owner.accessKey, VERSION, owned, owner.publicUrl);
    server.removeAllListeners("request").on("request", guarded);
    void checkAuth(owner.ctx).then((problem) => {
      console.log(
        problem
          ? "[wanderdog] Wanderlog login check failed; tool calls will say why"
          : "[wanderdog] Wanderlog login accepted",
      );
    });
  }
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  // Read when the server starts listening, which is after this
  Object.assign(server, { connectionsCheckingInterval: TIMEOUT_CHECK_MS });

  const shutdown = async (signal: string) => {
    console.log(`[wanderdog] ${signal} received, shutting down`);
    if (!(await writesSettled())) {
      console.error("[wanderdog] gave up waiting for a change still being saved");
    }
    // Lets the reply to a call that has just finished go out
    await new Promise((resolve) => setImmediate(resolve));
    for (const session of sessions.values()) {
      session.ctx.pool.closeAll();
    }
    owner?.ctx.pool.closeAll();
    process.exit(0);
  };
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

try {
  main();
} catch (err) {
  console.error(`[wanderdog] fatal: ${String((err as Error).stack ?? err)}`);
  process.exit(1);
}
