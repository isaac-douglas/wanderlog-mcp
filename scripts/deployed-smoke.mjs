// A short read-only check of a deployed server, run inside its machine by fly-deploy.mjs:
// piped to `node --input-type=module -` in /app, so it may import only the server's own
// dependencies. The server holds the owner's real login, so it calls only the tools in
// ALLOWED and prints no reply, only one line per check and a verdict as the last line.
// Env: SMOKE (base64 JSON of { url, version, tools }) and the server's own secrets.
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// search_hotels is not marked read-only for its `currency`, which is never passed
const ALLOWED = [
  "wanderlog_list_trips",
  "wanderlog_search_guides",
  "wanderlog_get_guide",
  "wanderlog_search_hotels",
];
const ATTEMPTS = 3;
// Under the 120 s that `flyctl machine exec` waits
const BUDGET_MS = 100_000;
const CALL_MS = 50_000;

/** @returns {unknown} */
const parseJson = (/** @type {string} */ text) => JSON.parse(text);
const { url, version, tools, retryMs } =
  /** @type {{ url: string, version: string, tools: string[], retryMs?: number }} */ (
    parseJson(Buffer.from(process.env["SMOKE"] ?? "", "base64").toString())
  );
const key = (process.env["WANDERLOG_ACCESS_KEY"] ?? "").replace(/[\r\n]+$/, "");
const deadline = Date.now() + BUDGET_MS;
const remaining = () => Math.max(1, Math.min(CALL_MS, deadline - Date.now()));
const endpoint = new URL("/mcp", url);

/**
 * Asked of Wanderlog directly, past the server under test: when this fails, the image
 * that ran before would fail too.
 */
async function loginWorks() {
  const cookie = (process.env["WANDERLOG_COOKIE"] ?? "").trim().replace(/^(set-)?cookie:\s*/i, "");
  try {
    const response = await fetch(
      `${process.env["WANDERLOG_BASE_URL"] ?? "https://wanderlog.com"}/api/user`,
      {
        headers: {
          Cookie: cookie.includes("connect.sid=") ? cookie : `connect.sid=${cookie}`,
          "User-Agent": process.env["WANDERLOG_USER_AGENT"] ?? "Mozilla/5.0",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    const body = /** @type {{ user?: { id?: unknown } | null }} */ (await response.json());
    return typeof body.user?.id === "number";
  } catch {
    return false;
  }
}

/** Who is at fault for the checks that failed. */
const faults = new Set();

/**
 * Runs a check up to ATTEMPTS times. What it throws is never printed: it can quote a reply.
 * @param {string} name
 * @param {() => Promise<void>} run
 * @param {boolean} [usesWanderlog]
 */
async function check(name, run, usesWanderlog = false) {
  let failure = "";
  for (let attempt = 1; attempt <= ATTEMPTS && Date.now() < deadline; attempt++) {
    try {
      await run();
      console.log(`PASS ${name}`);
      return true;
    } catch (error) {
      failure = error instanceof Error ? error.message : "";
      if (attempt < ATTEMPTS) await sleep(retryMs ?? 2_000);
    }
  }
  // A server error, a rate limit or silence from Wanderlog is not the release's doing
  const outside =
    usesWanderlog &&
    (/server error 5\d\d|rate limiting|timed out after/.test(failure) || !(await loginWorks()));
  faults.add(outside ? "Wanderlog" : "release");
  console.log(`FAIL ${name}${outside ? " (Wanderlog)" : ""}`);
  return false;
}

/** @param {boolean} good */
function expect(good) {
  if (!good) throw new Error("unexpected answer");
}

const client = new Client({ name: "deployed-smoke", version: "1" });

/**
 * The reply's text; throws it when the reply is an error.
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function call(name, args = {}) {
  expect(ALLOWED.includes(name));
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: remaining(),
  });
  const text = /** @type {{ text?: string }[]} */ (result.content)
    .map((part) => part.text ?? "")
    .join("\n");
  if (result.isError === true) throw new Error(text);
  return text;
}

/** @param {number} days from today */
const dateIn = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

await check("wrong-key", async () => {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${"x".repeat(40)}` },
    signal: AbortSignal.timeout(remaining()),
  });
  await response.body?.cancel();
  // 429 once anyone has sent 20 wrong keys within a minute
  expect(response.status === 401 || response.status === 429);
});

const connected = await check("initialize", async () => {
  await client.connect(
    new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
    { timeout: remaining() },
  );
  expect(client.getServerVersion()?.version === version);
});

if (connected) {
  await check("tools", async () => {
    const listed = (await client.listTools(undefined, { timeout: remaining() })).tools;
    expect(
      listed
        .map((tool) => tool.name)
        .sort()
        .join() === [...tools].sort().join(),
    );
  });
  await check(
    "list-trips",
    async () => {
      await call("wanderlog_list_trips");
    },
    true,
  );
  let guide = "";
  await check(
    "search-guides",
    async () => {
      const text = await call("wanderlog_search_guides", { destination: "Tokyo" });
      guide = /guide_key ([^\s:]+):/.exec(text)?.[1] ?? "";
      expect(guide !== "");
    },
    true,
  );
  if (guide !== "") {
    await check(
      "get-guide",
      async () => {
        // The line after the warning about strangers' text: title · dates · days · places
        const header = (await call("wanderlog_get_guide", { guide_key: guide })).split("\n")[2];
        expect(header !== undefined && !/\bundefined\b|\bNaN\b|null →|→ null/.test(header));
      },
      true,
    );
  }
  await check(
    "search-hotels",
    async () => {
      await call("wanderlog_search_hotels", {
        destination: "Tokyo",
        check_in: dateIn(60),
        check_out: dateIn(61),
      });
    },
    true,
  );
}

await client.close();
const fault = faults.has("release") ? "failed" : "unavailable";
console.log(`SMOKE ${faults.size === 0 ? "ok" : fault}`);
