import { WanderlogValidationError } from "./errors.js";

export interface Config {
  cookieHeader: string;
  baseUrl: string;
  wsBaseUrl: string;
  userAgent: string;
  defaultCurrency?: string | undefined;
}

const COOKIE_STEPS =
  "In your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app).";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

/**
 * Normalizes a cookie value into a valid Cookie header.
 *
 * Accepts:
 *   - `s%3A...`                           → wraps as `connect.sid=s%3A...`
 *   - `connect.sid=s%3A...`               → passes through
 *   - `connect.sid=s%3A...; other=x`      → passes through
 *
 * Rejects empty strings, obviously malformed values and characters a header cannot carry.
 */
export function normalizeCookie(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new WanderlogValidationError("WANDERLOG_COOKIE is empty", COOKIE_STEPS);
  }

  // fetch and ws quote a header value they reject, so it must not get that far
  if (/[^ -~]/.test(trimmed)) {
    throw new WanderlogValidationError(
      "WANDERLOG_COOKIE contains a line break or another character that cannot be sent in an HTTP header",
      "Copy the connect.sid value again, as a single line, from DevTools → Application → Cookies.",
    );
  }

  if (trimmed.includes("connect.sid=")) {
    return trimmed;
  }

  if (trimmed.startsWith("s%3A") || trimmed.startsWith("s:")) {
    return `connect.sid=${trimmed}`;
  }

  throw new WanderlogValidationError(
    "WANDERLOG_COOKIE does not look like a connect.sid cookie",
    "Expected a value starting with 's%3A' or 'connect.sid=s%3A'. Copy the exact value from DevTools → Application → Cookies → wanderlog.com → connect.sid.",
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw = env["WANDERLOG_COOKIE"];
  if (!raw) {
    throw new WanderlogValidationError(
      "WANDERLOG_COOKIE environment variable is not set",
      COOKIE_STEPS,
    );
  }

  return {
    cookieHeader: normalizeCookie(raw),
    baseUrl: env["WANDERLOG_BASE_URL"] ?? "https://wanderlog.com",
    wsBaseUrl: env["WANDERLOG_WS_BASE_URL"] ?? "wss://wanderlog.com",
    userAgent: env["WANDERLOG_USER_AGENT"] ?? DEFAULT_USER_AGENT,
    defaultCurrency: env["WANDERLOG_DEFAULT_CURRENCY"],
  };
}
