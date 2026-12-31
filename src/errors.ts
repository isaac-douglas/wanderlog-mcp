export interface ErrorOptions {
  hint?: string | undefined;
  followUps?: string[] | undefined;
}

/** How someone who has never opened developer tools gets the cookie. */
export const COOKIE_STEPS =
  "In your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app).";

/** What a caller is told about replacing a refused login. */
let loginAdvice = {
  hint: COOKIE_STEPS,
  followUp: "Ask the user to do this, then restart Claude (or their MCP app).",
  reply: `${COOKIE_STEPS} Then restart Claude (or your MCP app).`,
};

const HOSTED_STEPS =
  'The login on this server has expired or is wrong. Whoever runs the server replaces it, as README.md says under "Host it for your phone", "Replacing the login".';

/** On a hosted server the caller has no settings to paste a cookie into. For the whole process. */
export function useHostedLoginAdvice(): void {
  loginAdvice = {
    hint: HOSTED_STEPS,
    followUp: "Tell the user this. Retrying will not help until the login is replaced.",
    reply: HOSTED_STEPS,
  };
}

export const loginReply = (): string => loginAdvice.reply;

export class WanderlogError extends Error {
  readonly code: string;
  readonly hint?: string | undefined;
  readonly followUps?: string[] | undefined;

  constructor(message: string, code: string, hintOrOptions?: string | ErrorOptions) {
    super(message);
    this.name = "WanderlogError";
    this.code = code;
    if (typeof hintOrOptions === "string") {
      this.hint = hintOrOptions;
    } else if (hintOrOptions) {
      this.hint = hintOrOptions.hint;
      this.followUps = hintOrOptions.followUps;
    }
  }

  /**
   * Render the error for the calling agent. Includes the hint (human advice)
   * and a "Next steps" list of suggested follow-up tool calls when present.
   * Follow-ups are phrased as concrete actions the model can take without
   * asking the user for more information.
   */
  toUserMessage(): string {
    const parts: string[] = [this.message];
    if (this.hint) parts.push("", this.hint);
    if (this.followUps && this.followUps.length > 0) {
      parts.push("", "Next steps:");
      for (const step of this.followUps) {
        parts.push(`• ${step}`);
      }
    }
    return parts.join("\n");
  }
}

export class WanderlogAuthError extends WanderlogError {
  constructor(message = "Wanderlog session invalid or expired") {
    super(message, "auth_expired", {
      hint: loginAdvice.hint,
      followUps: [loginAdvice.followUp],
    });
    this.name = "WanderlogAuthError";
  }
}

/** The advice when a reference matches none of a trip's own places. */
export const OWN_PLACES: ErrorOptions = {
  hint: "It may be in the trip under another spelling: read the names with wanderlog_get_trip and call again with one of them.",
  followUps: ["Call wanderlog_get_trip to see the trip's places."],
};

export class WanderlogNotFoundError extends WanderlogError {
  constructor(resource: string, identifier?: string, advice?: ErrorOptions) {
    const id = identifier ? ` '${identifier}'` : "";
    const res = resource.toLowerCase();
    const options: ErrorOptions =
      res === "trip"
        ? {
            hint: "Use wanderlog_list_trips to see available trips.",
            followUps: [
              "Call wanderlog_list_trips to find the correct trip_key, then retry this tool with that key.",
            ],
          }
        : res === "place"
          ? {
              hint: "Try a more specific name or use wanderlog_search_places to find the exact place.",
              followUps: [
                "Call wanderlog_search_places with a broader query to see candidates.",
                "Retry this tool with a more specific place name (include the city or neighborhood).",
              ],
            }
          : res === "guide" || res === "guides"
            ? {
                hint: "Use wanderlog_search_guides to find a valid guide_key for a destination.",
                followUps: [
                  "Call wanderlog_search_guides with a destination to discover available guides.",
                ],
              }
            : res === "geo"
              ? {
                  hint: "Name the destination instead of passing its geo id.",
                  followUps: ["Retry this tool with a destination name."],
                }
              : {};
    super(`${resource}${id} not found`, "not_found", advice ?? options);
    this.name = "WanderlogNotFoundError";
  }
}

export class WanderlogValidationError extends WanderlogError {
  constructor(message: string, hintOrOptions?: string | ErrorOptions) {
    super(message, "validation", hintOrOptions);
    this.name = "WanderlogValidationError";
  }
}

export class WanderlogNetworkError extends WanderlogError {
  constructor(
    message: string,
    options: ErrorOptions = {
      hint: "Check your internet connection and that wanderlog.com is reachable.",
      followUps: ["Retry the same tool call in a moment."],
    },
  ) {
    super(message, "network", options);
    this.name = "WanderlogNetworkError";
  }
}

/** A request given up at its time limit, so trying again costs that long again. */
export class WanderlogSlowError extends WanderlogNetworkError {}

/**
 * Status for a failed login. A Wanderlog 5xx or an unreachable wanderlog.com
 * is a 502, so the HTTP transport's clients, and requireAuth, can tell "try
 * again in a moment" from "refresh the cookie"; everything else stays a 403.
 */
export function loginFailureStatus(err: unknown): 403 | 502 {
  const wanderlogDown =
    err instanceof WanderlogNetworkError ||
    (err instanceof WanderlogError &&
      (err.code === "upstream_error" || err.code === "rate_limited"));
  return wanderlogDown ? 502 : 403;
}

// Upper case only, which no cookie value is
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The error code of a transport failure, as " (CODE)", or "". Nothing else of such an error is
 * passed on: its message can quote request headers, the cookie among them.
 */
export function codeSuffix(err: unknown): string {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
  const safe = [code, cause?.code].find(
    // A whole number is a ShareDB or close code; no cookie is one
    (value): value is string | number =>
      Number.isSafeInteger(value) || (typeof value === "string" && SAFE_CODE.test(value)),
  );
  return safe === undefined ? "" : ` (${String(safe)})`;
}

const PASSING = new Set(["rate_limited", "upstream_error", "unexpected_status", "parse_error"]);

/** A failure of this one request, which what was already found can stand without. */
export function isPassingFailure(err: unknown): boolean {
  if (err instanceof WanderlogNetworkError) return true;
  return err instanceof WanderlogError && PASSING.has(err.code);
}
