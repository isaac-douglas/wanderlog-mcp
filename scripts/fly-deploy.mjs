// Deploys a release to the hosted server on Fly.io and checks it, putting back the
// image that ran before if either fails. release.yml runs it; needs flyctl on PATH
// and FLY_API_TOKEN. Env: TAG (vX.Y.Z), APP, SOURCE_DIR (the tag's checkout),
// ALLOW_DOWNGRADE ("true" for a redeploy asked for by hand).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * @typedef {{ state?: string, config?: { image?: string }, image_ref?: { registry?: string, repository?: string, digest?: string } }} Machine
 */

/** @returns {unknown} */
const parseJson = (/** @type {string} */ text) => JSON.parse(text);

/** @param {string} name */
function required(name) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

/**
 * @param {string} name
 * @param {number} fallback
 */
const duration = (name, fallback) => Number(process.env[name] ?? fallback);

const tag = required("TAG");
if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("TAG is not a version tag");
const version = tag.slice(1);
const app = required("APP");
const source = required("SOURCE_DIR");
const url = process.env["APP_URL"] ?? `https://${app}.fly.dev`;
const allowDowngrade = process.env["ALLOW_DOWNGRADE"] === "true";

// Every wait is bounded, so that the job's own timeout never cuts off a rollback
const DEPLOY_MS = duration("DEPLOY_TIMEOUT_MS", 12 * 60_000);
const ROLLBACK_MS = duration("ROLLBACK_TIMEOUT_MS", 6 * 60_000);
const HEALTH_MS = duration("HEALTH_TIMEOUT_MS", 3 * 60_000);
const QUERY_MS = duration("QUERY_TIMEOUT_MS", 60_000);
const POLL_MS = duration("POLL_MS", 5_000);
const REQUEST_MS = 10_000;

/** @param {string} path @param {RequestInit} [init] */
const request = (path, init) =>
  fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(REQUEST_MS) });

/** The version /healthz reports, or undefined while the server does not answer ok. */
async function healthy() {
  try {
    const body = /** @type {{ status?: unknown, version?: unknown } | null} */ (
      await (await request("/healthz")).json()
    );
    return body?.status === "ok" && typeof body.version === "string" ? body.version : undefined;
  } catch {
    return undefined;
  }
}

/** Whether POST /mcp without a key is refused. */
async function guarded() {
  try {
    const response = await request("/mcp", { method: "POST" });
    await response.body?.cancel();
    return response.status === 401;
  } catch {
    return false;
  }
}

/**
 * Polls until /healthz is ok with `expected` (any version if undefined) and /mcp
 * refuses a request without a key.
 * @param {string | undefined} expected
 */
async function check(expected) {
  const deadline = Date.now() + HEALTH_MS;
  for (;;) {
    const running = await healthy();
    const right = running !== undefined && (expected === undefined || running === expected);
    if (right && (await guarded())) return;
    if (Date.now() >= deadline) {
      if (right) throw new Error("POST /mcp without a key was not answered 401");
      throw new Error(
        `/healthz did not answer ok${expected === undefined ? "" : ` with version ${expected}`}`,
      );
    }
    await sleep(POLL_MS);
  }
}

/** @param {string} a @param {string} b */
const newer = (a, b) => a.localeCompare(b, "en", { numeric: true }) > 0;

/**
 * Runs flyctl and returns what it printed, which is never logged: it holds the app's config.
 * @param {string[]} args
 */
function query(args) {
  const result = spawnSync("flyctl", [...args, "--app", app], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: QUERY_MS,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) throw new Error(`flyctl ${args.join(" ")} failed`);
  try {
    return parseJson(result.stdout);
  } catch {
    throw new Error(`flyctl ${args.join(" ")} did not print JSON`);
  }
}

/**
 * @param {string[]} args
 * @param {number} timeout
 */
function flyDeploy(args, timeout) {
  const result = spawnSync("flyctl", ["deploy", "--app", app, "--ha=false", ...args], {
    cwd: source,
    stdio: "inherit",
    timeout,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) throw new Error("flyctl deploy failed or ran out of time");
}

/**
 * The image and config that run now, or undefined for an app with no machine.
 * @param {string} dir
 */
function running(dir) {
  const machines = /** @type {Machine[]} */ (query(["machine", "list", "--json"])).filter(
    (machine) => machine.state !== "destroyed",
  );
  const machine = machines.find((one) => one.state === "started") ?? machines[0];
  if (machine === undefined) return undefined;

  const { registry, repository, digest } = machine.image_ref ?? {};
  let image = machine.config?.image;
  if (image === undefined && registry !== undefined && repository !== undefined) {
    image = `${registry}/${repository}`;
  }
  if (image === undefined || (!image.includes("@") && digest === undefined)) {
    throw new Error("Could not tell which image runs now");
  }
  if (!image.includes("@")) image = `${image}@${String(digest)}`;

  const config = join(dir, "fly.json");
  writeFileSync(config, JSON.stringify(query(["config", "show"])), { mode: 0o600 });
  return { image, config };
}

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : "unknown error");

/** @param {string} dir */
async function main(dir) {
  if (!existsSync(join(source, "fly.toml"))) throw new Error(`${tag} has no fly.toml to deploy`);

  const before = await healthy();
  // A release finished late must not replace a newer one
  if (!allowDowngrade && before !== undefined && newer(before, version)) {
    console.log(`::notice::Not deployed: the server runs ${before}, newer than ${version}`);
    return;
  }
  // Read before deploying: without it there is nothing to put back
  const previous = running(dir);

  try {
    flyDeploy(["--remote-only"], DEPLOY_MS);
    await check(version);
    console.log(`Deployed ${version}`);
    return;
  } catch (error) {
    console.log(`::error::Deploying ${version} failed: ${reason(error)}`);
    if (previous === undefined) {
      throw new Error("No machine ran before, so nothing was put back: check the app on Fly", {
        cause: error,
      });
    }
  }

  console.log(`Putting back ${previous.image}`);
  // Twice: a killed or failed deploy can leave a machine leased for a moment
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      flyDeploy(["--image", previous.image, "--config", previous.config], ROLLBACK_MS);
      break;
    } catch (error) {
      console.log(`::warning::Rollback attempt ${String(attempt)}: ${reason(error)}`);
      if (attempt === 1) await sleep(POLL_MS);
    }
  }
  try {
    await check(before);
  } catch (error) {
    throw new Error(`THE SERVER MAY BE DOWN, the rollback failed too: ${reason(error)}`, {
      cause: error,
    });
  }
  throw new Error(`${version} was not deployed; the previous image is back and healthy`);
}

const dir = mkdtempSync(join(tmpdir(), "fly-deploy-"));
try {
  await main(dir);
} catch (error) {
  console.log(`::error::${reason(error)}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
