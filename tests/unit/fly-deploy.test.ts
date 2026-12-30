// scripts/fly-deploy.mjs, run as release.yml runs it, against a fake flyctl and server.
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/fly-deploy.mjs", import.meta.url));
const OLD = "registry.fly.io/app:deployment-1@sha256:abc";
const SECRET = "value-that-must-not-be-logged";

interface State {
  /** What the server reports; null while it is down */
  version: string | null;
  mcp: number;
  calls: string[][];
  /** The outcome of each `flyctl deploy` in turn */
  deploys: { exit: number; version: string | null; mcp?: number; hang?: boolean }[];
  machines: object[];
  listExit?: number;
}

// Runs as `flyctl`, keeping its state in the file the server reads
const FAKE = `#!${process.execPath}
const fs = require("node:fs");
const file = process.env.FAKE_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
state.calls.push(args);
let exit = 0;
let hang = false;
if (args[0] === "machine") {
  exit = state.listExit ?? 0;
  process.stdout.write(JSON.stringify(state.machines));
} else if (args[0] === "config") {
  process.stdout.write(JSON.stringify({ env: { A: "${SECRET}" } }));
} else {
  const next = state.deploys.shift();
  exit = next.exit;
  hang = next.hang === true;
  state.version = next.version;
  state.mcp = next.mcp ?? 401;
}
fs.writeFileSync(file, JSON.stringify(state));
if (hang) setInterval(() => {}, 1000);
else process.exitCode = exit;
`;

let dir: string;
let server: Server;
let url: string;

const stateFile = () => join(dir, "state.json");
const state = () => JSON.parse(readFileSync(stateFile(), "utf8")) as State;
const deploys = () => state().calls.filter((args) => args[0] === "deploy");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fly-deploy-test-"));
  writeFileSync(join(dir, "flyctl"), FAKE);
  chmodSync(join(dir, "flyctl"), 0o755);
  writeFileSync(join(dir, "fly.toml"), "app = 'app'\n");
  server = createServer((req, res) => {
    const { version, mcp } = state();
    if (req.url === "/healthz") {
      res.writeHead(version === null ? 503 : 200);
      res.end(version === null ? "down" : JSON.stringify({ status: "ok", version }));
    } else {
      res.writeHead(mcp);
      res.end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function deploy(start: Partial<State>, env: Record<string, string> = {}) {
  const initial: State = {
    version: "1.0.0",
    mcp: 401,
    calls: [],
    deploys: [],
    machines: [{ state: "started", config: { image: OLD }, image_ref: { digest: "sha256:abc" } }],
    ...start,
  };
  writeFileSync(stateFile(), JSON.stringify(initial));
  const child = spawn(process.execPath, [SCRIPT], {
    env: {
      PATH: `${dir}${delimiter}${process.env["PATH"] ?? ""}`,
      FAKE_STATE: stateFile(),
      TAG: "v1.1.0",
      APP: "app",
      APP_URL: url,
      SOURCE_DIR: resolve(dir),
      HEALTH_TIMEOUT_MS: "150",
      POLL_MS: "20",
      ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  const code = await new Promise((done) => child.on("close", done));
  expect(output).not.toContain(SECRET);
  return { code, output };
}

const good = { exit: 0, version: "1.1.0" };
const restored = { exit: 0, version: "1.0.0" };

describe("fly-deploy", () => {
  it("deploys the release on one machine and checks it", async () => {
    const { code, output } = await deploy({ deploys: [good] });
    expect(output).toContain("Deployed 1.1.0");
    expect(code).toBe(0);
    expect(deploys()).toEqual([["deploy", "--app", "app", "--ha=false", "--remote-only"]]);
  });

  it.each([
    ["the deploy fails", { exit: 1, version: null }],
    ["another version answers", restored],
    ["a request without a key is accepted", { ...good, mcp: 200 }],
  ])("puts back the image that ran and fails when %s", async (_, broken) => {
    const { code, output } = await deploy({ deploys: [broken, restored] });
    expect(code).toBe(1);
    expect(output).toContain("the previous image is back and healthy");
    const rollback = deploys()[1];
    expect(rollback?.slice(0, 7)).toEqual([
      "deploy",
      "--app",
      "app",
      "--ha=false",
      "--image",
      OLD,
      "--config",
    ]);
  });

  it("kills a deploy that runs out of time, then rolls back", async () => {
    const hung = { exit: 0, version: null, hang: true };
    const { code, output } = await deploy(
      { deploys: [hung, restored] },
      { DEPLOY_TIMEOUT_MS: "3000" },
    );
    expect(code).toBe(1);
    expect(output).toContain("the previous image is back and healthy");
  });

  it("tries the rollback twice and says so when the server stays down", async () => {
    const down = { exit: 1, version: null };
    const { code, output } = await deploy({ deploys: [down, down, down] });
    expect(code).toBe(1);
    expect(output).toContain("THE SERVER MAY BE DOWN");
    expect(deploys()).toHaveLength(3);
  });

  it("names the image by digest when the machine's config has none", async () => {
    await deploy({
      machines: [
        {
          state: "started",
          image_ref: { registry: "registry.fly.io", repository: "app", digest: "sha256:def" },
        },
      ],
      deploys: [{ exit: 1, version: null }, restored],
    });
    expect(deploys()[1]).toContain("registry.fly.io/app@sha256:def");
  });

  it("adds the digest to an image that is named by tag alone", async () => {
    await deploy({
      machines: [{ config: { image: "r/app:t" }, image_ref: { digest: "sha256:def" } }],
      deploys: [{ exit: 1, version: null }, restored],
    });
    expect(deploys()[1]).toContain("r/app:t@sha256:def");
  });

  it("has nothing to put back on an app with no machine", async () => {
    const { code, output } = await deploy({
      version: null,
      machines: [],
      deploys: [{ exit: 1, version: null }],
    });
    expect(code).toBe(1);
    expect(output).toContain("nothing was put back");
    expect(deploys()).toHaveLength(1);
  });

  it.each([
    ["the machines cannot be listed", { listExit: 1 }],
    ["the running image cannot be told", { machines: [{ state: "started" }] }],
  ])("deploys nothing when %s", async (_, start) => {
    const { code } = await deploy(start);
    expect(code).toBe(1);
    expect(deploys()).toEqual([]);
  });

  it("does not replace a newer version by itself", async () => {
    const { code, output } = await deploy({ version: "1.10.0" });
    expect(code).toBe(0);
    expect(output).toContain("Not deployed");
    expect(state().calls).toEqual([]);
  });

  it("replaces a newer version when asked by hand", async () => {
    const { code } = await deploy(
      { version: "1.10.0", deploys: [good] },
      { ALLOW_DOWNGRADE: "true" },
    );
    expect(code).toBe(0);
    expect(deploys()).toHaveLength(1);
  });

  it("refuses a tag with no fly.toml", async () => {
    const { code, output } = await deploy({}, { SOURCE_DIR: join(dir, "none") });
    expect(code).toBe(1);
    expect(output).toContain("no fly.toml");
    expect(state().calls).toEqual([]);
  });
});
