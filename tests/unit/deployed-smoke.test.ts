// scripts/deployed-smoke.mjs, piped to node as in the machine, against the fake Wanderlog.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guard } from "../../src/access-key.js";
import { loadConfig } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { buildServer } from "../../src/server.js";
import { __resetCacheForTests } from "../../src/tools/search-guides.js";
import { VERSION } from "../../src/version.js";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.js";
import { must } from "../support/must.js";
import { LISBON, lisbonTrip } from "../support/trips.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = readFileSync(new URL("../../scripts/deployed-smoke.mjs", import.meta.url), "utf8");
const KEY = "k".repeat(32);
const TRIP_TITLE = "A trip that must not be printed";

let fake: FakeWanderlog;
let server: Server;
let url: string;
let tools: string[];
let hosted: ReturnType<typeof context>;
let serveHosted: RequestListener;
let withoutOAuth: () => void;

const env = () => ({ WANDERLOG_COOKIE: SESSION_SECRET, WANDERLOG_BASE_URL: fake.baseUrl });
const context = () =>
  createContext(loadConfig({ ...env(), WANDERLOG_WS_BASE_URL: fake.wsBaseUrl }));

async function registered() {
  const client = new Client({ name: "test", version: "1" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await buildServer(context()).connect(far);
  await client.connect(near);
  const listed = (await client.listTools()).tools;
  await client.close();
  return listed;
}

beforeEach(async () => {
  __resetCacheForTests();
  fake = await FakeWanderlog.start();
  fake.addTrip({ ...lisbonTrip(), title: TRIP_TITLE });
  const tokyo = { ...LISBON, name: "Tokyo" };
  fake.geos = [tokyo];
  fake.guideContent.set("guidekey", lisbonTrip());
  fake.guides.set(tokyo.id, {
    geo: tokyo,
    guides: [
      {
        id: 1,
        keyType: "view",
        key: "guidekey",
        type: "guide",
        title: "Tokyo",
        user: { id: 1, username: "ana", name: "Ana" },
      },
    ],
  });
  tools = (await registered()).map((tool) => tool.name);

  hosted = context();
  // The public address holds the port, which is known only once it listens
  let listener: RequestListener;
  server = createServer((req, res) => {
    listener(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  serveHosted = (req, res) => {
    const mcp = buildServer(hosted);
    const transport = new StreamableHTTPServerTransport({});
    void mcp.connect(transport).then(() => transport.handleRequest(req, res));
  };
  listener = guard(KEY, VERSION, serveHosted, url);
  withoutOAuth = () => {
    listener = guard(KEY, VERSION, serveHosted);
  };
});

afterEach(async () => {
  server.closeAllConnections();
  server.close();
  await fake.close();
});

async function smoke(
  expected: { version?: string; tools?: string[]; budgetMs?: number; limitMs?: number } = {},
) {
  const given = { url, version: VERSION, tools, retryMs: 1, ...expected };
  const child = spawn(process.execPath, ["--input-type=module", "-"], {
    cwd: ROOT,
    env: {
      ...env(),
      WANDERLOG_ACCESS_KEY: `${KEY}\n`,
      SMOKE: Buffer.from(JSON.stringify(given)).toString("base64"),
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  child.stdin.end(SCRIPT);
  await new Promise((done) => child.on("close", done));
  for (const secret of [KEY, SESSION_SECRET, TRIP_TITLE]) expect(output).not.toContain(secret);
  return output.trim().split("\n");
}

const CHECKS = [
  "wrong-key",
  "initialize",
  "oauth",
  "tools",
  "list-trips",
  "search-guides",
  "get-guide",
  "search-hotels",
];

describe("deployed-smoke", () => {
  it("passes a good server, changing nothing", async () => {
    await expect(smoke()).resolves.toEqual([...CHECKS.map((name) => `PASS ${name}`), "SMOKE ok"]);
    const writes = fake.requests.filter((request) => request.method !== "GET");
    expect(writes.map((request) => request.path)).toEqual(["/api/lodging/searchLodgings"]);
    expect(fake.ops).toEqual([]);
  });

  it("may call only tools that change nothing", async () => {
    const list = must(/const ALLOWED = \[([^\]]*)\]/.exec(SCRIPT)?.[1]);
    const allowed = [...list.matchAll(/"(\w+)"/g)].map((match) => must(match[1]));
    const listed = await registered();
    const readOnly = allowed.map(
      (name) => must(listed.find((tool) => tool.name === name)).annotations?.readOnlyHint,
    );
    // search_hotels alone is not marked so, for the `currency` the script never passes
    expect(Object.fromEntries(allowed.map((name, i) => [name, readOnly[i]]))).toEqual({
      wanderlog_list_trips: true,
      wanderlog_search_guides: true,
      wanderlog_get_guide: true,
      wanderlog_search_hotels: false,
    });
    expect(SCRIPT).not.toMatch(/currency:/);
  });

  it("fails another version and another tool list", async () => {
    const lines = await smoke({ version: "0.0.0", tools: tools.slice(1) });
    expect(lines).toContain("FAIL initialize");
    expect(lines.at(-1)).toBe("SMOKE failed");
    await expect(smoke({ tools: tools.slice(1) })).resolves.toContain("FAIL tools");
  });

  it("fails a broken OAuth sign-in without blaming the release for it", async () => {
    withoutOAuth();
    const lines = await smoke();
    expect(lines).toContain("FAIL oauth");
    expect(lines).toContain("PASS tools");
    expect(lines.at(-1)).toBe("SMOKE unavailable");
  });

  it("retries, so that one bad answer passes", async () => {
    fake.failNextRequest("/api/tripPlans/home", 500);
    expect((await smoke()).at(-1)).toBe("SMOKE ok");
  });

  it.each([
    [
      "an expired login",
      () => {
        fake.expireAuth();
      },
    ],
    [
      "errors from Wanderlog",
      () => {
        fake.failNextRequest("/api/tripPlans/home", 404);
        fake.failNextRequest("/api/tripPlans/home", 404);
      },
    ],
  ])("does not blame the release for %s", async (_, breakIt) => {
    breakIt();
    const lines = await smoke();
    expect(lines).toContain("FAIL list-trips");
    expect(lines.at(-1)).toBe("SMOKE unavailable");
  });

  it("does not blame the release for a Wanderlog that hangs", async () => {
    const held = fake.holdNextRequest("/api/tripPlans/home");
    const lines = await smoke({ limitMs: 1_000 });
    held.release();
    expect(lines).toContain("FAIL list-trips");
    expect(lines).toContain("PASS search-hotels");
    expect(lines.at(-1)).toBe("SMOKE unavailable");
  });

  it("names the checks it had no time left for", async () => {
    const held = fake.holdNextRequest("/api/tripPlans/home");
    const lines = await smoke({ budgetMs: 2_000 });
    held.release();
    expect(lines).toEqual([
      "PASS wrong-key",
      "PASS initialize",
      "PASS oauth",
      "PASS tools",
      "FAIL list-trips",
      "NOT RUN search-guides",
      "SKIP get-guide",
      "NOT RUN search-hotels",
      "SMOKE unavailable",
    ]);
  });

  it("does not blame the release for a tool that crashes, as bad data can cause it", async () => {
    vi.spyOn(hosted.rest, "listTrips").mockRejectedValue(new TypeError("boom"));
    const lines = await smoke();
    expect(lines).toContain("FAIL list-trips");
    expect(lines.at(-1)).toBe("SMOKE unavailable");
  });

  it("skips get-guide when the search shows no guide key", async () => {
    fake.guides.set(LISBON.id, { geo: must(fake.geos[0]), guides: [] });
    fake.goodGuideGeos = [];
    const lines = await smoke();
    expect(lines).toContain("SKIP get-guide");
    expect(lines.at(-1)).toBe("SMOKE ok");
  });
});
