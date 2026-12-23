#!/usr/bin/env node
import { createHash } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import type { NextFunction, Request, Response } from "express";
import { normalizeCookie, type Config } from "./config.js";
import { RestClient } from "./transport/rest.js";
import { ShareDBPool } from "./transport/sharedb.js";
import { TripCache } from "./cache/trip-cache.js";
import type { AppContext } from "./context.js";
import { WanderlogAuthError, WanderlogError, loginFailureStatus } from "./errors.js";
import { buildServer } from "./server.js";
import { nonEmpty } from "./guards.js";
import { writesSettled } from "./lifecycle.js";

// --- per-user context cache keyed by cookie hash ---

interface CachedContext {
  ctx: AppContext;
  lastUsed: number;
}

const CTX_TTL_MS = 10 * 60 * 1000; // 10 minutes
const ctxCache = new Map<string, CachedContext>();
const ctxPending = new Map<string, Promise<AppContext>>();
const MAX_CONTEXTS = 100;

/** Cookies Wanderlog lately refused, so that repeating one does not ask it again. */
const refusedLogins = new Map<string, { until: number; error: WanderlogAuthError }>();
const REFUSED_TTL_MS = 60_000;
const MAX_REFUSED = 1000;

/** Forgets the oldest entries until no more than `max` are left. */
function trim<Value>(map: Map<string, Value>, max: number, dropped?: (value: Value) => void) {
  for (const [key, value] of map) {
    if (map.size <= max) return;
    map.delete(key);
    dropped?.(value);
  }
}

function hashCookie(cookie: string): string {
  return createHash("sha256").update(cookie).digest("hex").slice(0, 16);
}

function evictStaleContexts() {
  const now = Date.now();
  for (const [key, entry] of ctxCache) {
    if (now - entry.lastUsed > CTX_TTL_MS) {
      entry.ctx.pool.closeAll();
      ctxCache.delete(key);
    }
  }
}

// Run eviction every 2 minutes
setInterval(evictStaleContexts, 2 * 60 * 1000).unref();

async function getOrCreateContext(cookieRaw: string): Promise<AppContext> {
  const cookie = normalizeCookie(cookieRaw);
  const key = hashCookie(cookie);

  const cached = ctxCache.get(key);
  if (cached) {
    cached.lastUsed = Date.now();
    // Keeps the map in the order of last use
    ctxCache.delete(key);
    ctxCache.set(key, cached);
    return cached.ctx;
  }

  const refused = refusedLogins.get(key);
  if (refused && Date.now() < refused.until) throw refused.error;
  refusedLogins.delete(key);

  // Deduplicate concurrent requests for the same cookie
  const pending = ctxPending.get(key);
  if (pending) return pending;

  const promise = (async () => {
    const config: Config = {
      cookieHeader: cookie,
      baseUrl: process.env["WANDERLOG_BASE_URL"] ?? "https://wanderlog.com",
      wsBaseUrl: process.env["WANDERLOG_WS_BASE_URL"] ?? "wss://wanderlog.com",
      userAgent:
        process.env["WANDERLOG_USER_AGENT"] ??
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
    };
    const rest = new RestClient(config);
    const pool = new ShareDBPool(config);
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

    ctxCache.set(key, { ctx, lastUsed: Date.now() });
    trim(ctxCache, MAX_CONTEXTS, (entry) => {
      entry.ctx.pool.closeAll();
    });
    return ctx;
  })();

  ctxPending.set(key, promise);
  try {
    return await promise;
  } finally {
    ctxPending.delete(key);
  }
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
]);

/** In place of Express's own error page, which carries the stack trace. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express tells an error handler by its four parameters
function answerError(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  const { status } = err as { status?: unknown };
  const message = typeof status === "number" ? BODY_ERRORS.get(status) : undefined;
  if (typeof status === "number" && message !== undefined) {
    sendError(res, status, message);
    return;
  }
  console.error("[wanderdog] error handling request:", err);
  sendError(res, 500, "Internal server error", -32603);
}

// --- HTTP server ---

function main() {
  // Every interface by default, as a container must
  const host = process.env["HOST"] ?? "0.0.0.0";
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

    let ctx: AppContext;
    try {
      ctx = await getOrCreateContext(cookie);
    } catch (err) {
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

    const server = buildServer(ctx);
    // No sessionIdGenerator: stateless, one transport per request
    const transport = new StreamableHTTPServerTransport({});

    // Before handling: a GET stream is only handled once it has closed
    res.on("close", () => {
      // An unhandled rejection here would take down every user's session
      Promise.all([transport.close(), server.close()]).catch((error: unknown) => {
        console.error("[wanderdog] error closing request:", error);
      });
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("[wanderdog] error handling request:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  };

  app.post("/mcp", handleMcp);
  app.get("/mcp", handleMcp);
  app.delete("/mcp", handleMcp);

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
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;

  const shutdown = async (signal: string) => {
    console.log(`[wanderdog] ${signal} received, shutting down`);
    await writesSettled();
    for (const [, entry] of ctxCache) {
      entry.ctx.pool.closeAll();
    }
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
