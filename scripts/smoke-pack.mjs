// Packs the package, installs the tarball the way a user would, and checks the
// installed bin answers MCP over stdio. Usage: smoke-pack.mjs [keep-tarball-dir]
import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const TIMEOUT_MS = 30_000;
/** @returns {unknown} */
const parseJson = (/** @type {string} */ text) => JSON.parse(text);
const { name, version } = /** @type {{ name: string, version: string }} */ (
  parseJson(readFileSync("package.json", "utf8"))
);
const npmCli = process.env["npm_execpath"];
assert.ok(npmCli !== undefined, "run this through npm: npm run smoke");

const temp = mkdtempSync(join(tmpdir(), "smoke-pack-"));
const out = resolve(process.argv[2] ?? temp);
const app = join(temp, "app");
mkdirSync(out, { recursive: true });
mkdirSync(app);

/**
 * @param {string[]} args
 * @param {string} [cwd]
 */
const npm = (args, cwd) =>
  execFileSync(process.execPath, [npmCli, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

/** @type {import("node:child_process").ChildProcessWithoutNullStreams | undefined} */
let server;
try {
  const [{ filename }] = /** @type {[{ filename: string }]} */ (
    parseJson(npm(["pack", "--json", "--pack-destination", out]))
  );
  npm(["install", "--no-audit", "--no-fund", "--prefer-offline", join(out, filename)], app);

  const child = spawn(join(app, "node_modules", ".bin", name), {
    cwd: app,
    env: {
      PATH: process.env["PATH"],
      WANDERLOG_COOKIE: "s%3Adummy",
      // Nothing listens here, so the startup auth probe never leaves the machine
      WANDERLOG_BASE_URL: "http://127.0.0.1:9",
      WANDERLOG_WS_BASE_URL: "ws://127.0.0.1:9",
    },
  });
  server = child;
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  child.stdin.on("error", () => undefined); // a dead server is reported by the exit below

  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (/** @type {object} */ message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  /**
   * @param {number} id
   * @param {string} method
   * @param {object} params
   */
  const request = async (id, method, params) => {
    send({ jsonrpc: "2.0", id, method, params });
    const next = await lines.next();
    assert.ok(next.done !== true, `server exited before answering ${method}:\n${stderr}`);
    const { value } = next;
    const reply = /** @type {{ id: number, result?: unknown }} */ (parseJson(value));
    assert.equal(reply.id, id, `unexpected frame: ${value}`);
    assert.ok(reply.result, `${method} failed: ${value}`);
    return reply.result;
  };

  const timeout = setTimeout(() => child.kill(), TIMEOUT_MS);
  const { serverInfo } = /** @type {{ serverInfo: { version: string } }} */ (
    await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "smoke-pack", version: "0" },
    })
  );
  assert.equal(serverInfo.version, version);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const { tools } = /** @type {{ tools: { name: string }[] }} */ (
    await request(2, "tools/list", {})
  );
  assert.ok(
    tools.some((tool) => tool.name === "wanderlog_list_trips"),
    "tools/list is missing wanderlog_list_trips",
  );
  clearTimeout(timeout);
  console.log(`smoke test passed: ${filename}, ${String(tools.length)} tools`);
} finally {
  server?.kill();
  rmSync(temp, { recursive: true, force: true });
}
