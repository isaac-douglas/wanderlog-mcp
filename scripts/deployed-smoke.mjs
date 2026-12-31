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
const ATTEMPTS = 2;

/** @returns {unknown} */
const parseJson = (/** @type {string} */ text) => JSON.parse(text);
// The limits are given only by tests
const {
  url,
  version,
  tools,
  retryMs = 2_000,
  budgetMs = 50_000,
  limitMs,
} = /** @type {{ url: string, version: string, tools: string[], retryMs?: number, budgetMs?: number, limitMs?: number }} */ (
  parseJson(Buffer.from(process.env["SMOKE"] ?? "", "base64").toString())
);
const key = (process.env["WANDERLOG_ACCESS_KEY"] ?? "").replace(/[\r\n]+$/, "");
const endpoint = new URL("/mcp", url);
// The whole run stays well inside the time `flyctl machine exec` waits
const deadline = Date.now() + budgetMs;
let checkDeadline = deadline;
/** What is left of the running check's time. */
const remaining = () => Math.max(1, checkDeadline - Date.now());

/** Who is at fault for what did not pass. */
const faults = new Set();

/**
 * Runs a check within its own time limit, again after a quick failure if `attempts`
 * allow. What it throws is never printed: it can quote a reply. A check that needs
 * Wanderlog is the release's fault only when a tool crashed: anything else may be
 * Wanderlog's, which the previous image would meet too.
 * @param {string} name
 * @param {{ seconds: number, wanderlog?: boolean, attempts?: number }} options
 * @param {() => Promise<void>} run
 */
async function check(name, { seconds, wanderlog = false, attempts = ATTEMPTS }, run) {
  if (Date.now() >= deadline) {
    console.log(`NOT RUN ${name}`);
    faults.add("Wanderlog");
    return false;
  }
  checkDeadline = Math.min(deadline, Date.now() + (limitMs ?? seconds * 1000));
  let crashed = false;
  for (let attempt = 1; attempt <= attempts && Date.now() < checkDeadline; attempt++) {
    try {
      await run();
      console.log(`PASS ${name}`);
      return true;
    } catch (error) {
      // What runTool answers to anything that is not one of the server's own errors
      crashed ||= error instanceof Error && error.message.startsWith("Unexpected error:");
      if (attempt < attempts) await sleep(Math.min(retryMs, remaining()));
    }
  }
  faults.add(wanderlog && !crashed ? "Wanderlog" : "release");
  console.log(`FAIL ${name}`);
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

await check("wrong-key", { seconds: 5 }, async () => {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${"x".repeat(40)}` },
    signal: AbortSignal.timeout(remaining()),
  });
  await response.body?.cancel();
  // 429 once anyone has sent 20 wrong keys within a minute
  expect(response.status === 401 || response.status === 429);
});

const connected = await check("initialize", { seconds: 10 }, async () => {
  await client.connect(
    new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
    { timeout: remaining() },
  );
  expect(client.getServerVersion()?.version === version);
});

if (connected) {
  await check("tools", { seconds: 5 }, async () => {
    const listed = (await client.listTools(undefined, { timeout: remaining() })).tools;
    expect(
      listed
        .map((tool) => tool.name)
        .sort()
        .join() === [...tools].sort().join(),
    );
  });
  // Only `isError` is judged from here on: an older release may word its replies otherwise
  await check("list-trips", { seconds: 10, wanderlog: true }, async () => {
    await call("wanderlog_list_trips");
  });
  let guide = "";
  await check("search-guides", { seconds: 10, wanderlog: true }, async () => {
    const text = await call("wanderlog_search_guides", { destination: "Tokyo" });
    guide = /guide_key ([^\s:]+):/.exec(text)?.[1] ?? "";
  });
  if (guide === "") console.log("SKIP get-guide");
  else {
    await check("get-guide", { seconds: 10, wanderlog: true }, async () => {
      await call("wanderlog_get_guide", { guide_key: guide });
    });
  }
  // Once: it can take 45 s
  await check("search-hotels", { seconds: 45, wanderlog: true, attempts: 1 }, async () => {
    await call("wanderlog_search_hotels", {
      destination: "Tokyo",
      check_in: dateIn(60),
      check_out: dateIn(61),
    });
  });
}

await client.close();
const fault = faults.has("release") ? "failed" : "unavailable";
console.log(`SMOKE ${faults.size === 0 ? "ok" : fault}`);
