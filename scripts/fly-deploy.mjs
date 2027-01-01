// Deploys a release to the hosted server on Fly.io, checks it and runs
// deployed-smoke.mjs inside the machine, putting back the image that ran before if
// any of that fails. release.yml runs it; needs flyctl on PATH
// and FLY_API_TOKEN. Env: TAG (vX.Y.Z), APP, SOURCE_DIR (the tag's checkout),
// ALLOW_DOWNGRADE ("true" for a redeploy asked for by hand).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * @typedef {{ id?: string, state?: string, image_ref?: { registry?: string, repository?: string, digest?: string } }} Machine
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
const EXEC_MS = duration("EXEC_TIMEOUT_MS", 120_000);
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
    // 429 once anyone has sent 20 wrong keys within a minute
    return response.status === 401 || response.status === 429;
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
      if (right) throw new Error("POST /mcp without a key was not refused");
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

/** The machines of the app, without destroyed ones. */
const machines = () =>
  /** @type {Machine[]} */ (query(["machine", "list", "--json"])).filter(
    (machine) => machine.state !== "destroyed",
  );

/** @param {Machine} machine */
function imageOf({ image_ref: ref }) {
  const { registry, repository, digest } = ref ?? {};
  if (registry === undefined || repository === undefined || digest === undefined) return undefined;
  return `${registry}/${repository}@${digest}`;
}

/**
 * The image and config that run now, or undefined for an app with no machine.
 * @param {string} dir
 */
function running(dir) {
  const all = machines();
  const machine = all.find((one) => one.state === "started") ?? all[0];
  if (machine === undefined) return undefined;

  const image = imageOf(machine);
  if (image === undefined) throw new Error("Could not tell which image runs now");

  const config = join(dir, "fly.json");
  writeFileSync(config, JSON.stringify(query(["config", "show"])), { mode: 0o600 });
  return { image, config };
}

/**
 * Whether a failed deploy left every machine on `image`, with the server still well.
 * @param {string} image
 */
async function untouched(image) {
  try {
    const all = machines();
    if (all.length === 0 || all.some((machine) => imageOf(machine) !== image)) return false;
  } catch {
    return false;
  }
  return (await healthy()) !== undefined && (await guarded());
}

/**
 * Deploys what ran before, and always throws an error that says how that went.
 * @param {{ image: string, config: string }} previous
 * @param {string | undefined} before the version that answered before the deploy
 */
async function rollBack(previous, before) {
  console.log(`Putting back ${previous.image}`);
  let back = false;
  // Twice: a killed or failed deploy can leave a machine leased for a moment
  for (let attempt = 1; attempt <= 2 && !back; attempt++) {
    try {
      flyDeploy(
        ["--remote-only", "--image", previous.image, "--config", previous.config],
        ROLLBACK_MS,
      );
      back = true;
    } catch (error) {
      console.log(`::warning::Rollback attempt ${String(attempt)}: ${reason(error)}`);
      if (attempt === 1) await sleep(POLL_MS);
    }
  }
  const outcome = back ? "the previous image was deployed again" : "both rollback attempts failed";
  try {
    await check(before);
  } catch (error) {
    const now = await healthy();
    const state = now === undefined ? "may be down" : `answers ok with version ${now}`;
    throw new Error(`CHECK THE SERVER, it ${state}: ${outcome}, and ${reason(error)}`, {
      cause: error,
    });
  }
  if (!back) {
    throw new Error(`${outcome}. The server is healthy, but which image it runs is not known`);
  }
  throw new Error(`${version} was not deployed; the previous image is back and healthy`);
}

/** The names of the tools the release registers. */
function releasedTools() {
  const server = readFileSync(join(source, "src", "server.ts"), "utf8");
  const names = [...server.matchAll(/\btool\(\s*"(wanderlog_\w+)"/g)].map((match) =>
    String(match[1]),
  );
  if (names.length === 0) throw new Error(`Found no tool names in ${tag}'s src/server.ts`);
  return names;
}

/**
 * Runs deployed-smoke.mjs in the machine, so that the access key never leaves it.
 * "failed" is the release's fault; "unavailable" may be Wanderlog's; "not run" says nothing.
 * @param {string[]} tools
 * @returns {"ok" | "failed" | "unavailable" | "not run"}
 */
function smoke(tools) {
  const script = readFileSync(new URL("./deployed-smoke.mjs", import.meta.url), "base64");
  const expected = Buffer.from(JSON.stringify({ url, version, tools })).toString("base64");
  const command = `sh -c 'cd /app && echo ${script} | base64 -d | SMOKE=${expected} node --input-type=module -'`;

  // Twice: exec itself can fail on a machine that has only just started
  for (let attempt = 1; attempt <= 2; attempt++) {
    let reply;
    try {
      const all = machines();
      const id = (all.find((one) => one.state === "started") ?? all[0])?.id ?? "";
      const result = spawnSync(
        "flyctl",
        ["machine", "exec", id, command, "--app", app, "--timeout", "90", "--json"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "inherit"],
          timeout: EXEC_MS,
          killSignal: "SIGKILL",
        },
      );
      // fly exits 0 even when the command fails, and leaves out fields that are empty or 0
      reply = /** @type {{ stdout?: string, exit_code?: number }} */ (parseJson(result.stdout));
    } catch {
      reply = {};
    }
    const lines = (reply.stdout ?? "").trim().split("\n");
    // Only lines of the script's own making: nothing else the machine says is logged
    for (const line of lines) {
      if (/^(PASS|FAIL|SKIP|NOT RUN) [a-z-]+$/.test(line)) console.log(line);
    }
    const verdict = /^SMOKE (ok|failed|unavailable)$/.exec(lines.at(-1) ?? "")?.[1];
    if (verdict !== undefined && (reply.exit_code ?? 0) === 0) {
      return /** @type {"ok" | "failed" | "unavailable"} */ (verdict);
    }
    console.log(`::warning::The smoke test gave no verdict (attempt ${String(attempt)})`);
  }
  return "not run";
}

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : "unknown error");

/** @param {string} dir */
async function main(dir) {
  // Older tags have a fly.toml too, without the check that only a hostable server passes
  let toml = "";
  try {
    toml = readFileSync(join(source, "fly.toml"), "utf8");
  } catch {
    // no file: refused below
  }
  if (!/^\s*path\s*=\s*['"]\/healthz['"]/m.test(toml)) {
    throw new Error(`${tag} cannot be hosted: its fly.toml has no /healthz check`);
  }

  const tools = releasedTools();
  const before = await healthy();
  // A release finished late must not replace a newer one
  if (!allowDowngrade && before !== undefined && newer(before, version)) {
    console.log(`::notice::Not deployed: the server runs ${before}, newer than ${version}`);
    return;
  }
  // Read before deploying: without it there is nothing to put back
  const previous = running(dir);

  let verdict;
  try {
    flyDeploy(["--remote-only"], DEPLOY_MS);
    await check(version);
    verdict = smoke(tools);
    if (verdict === "failed") throw new Error("the smoke test failed");
  } catch (error) {
    console.log(`::error::Deploying ${version} failed: ${reason(error)}`);
    if (previous === undefined) {
      throw new Error("No machine ran before, so nothing was put back: check the app on Fly", {
        cause: error,
      });
    }
    if (await untouched(previous.image)) {
      throw new Error(`${version} was not deployed; the server still runs the previous image`, {
        cause: error,
      });
    }
    await rollBack(previous, before);
  }
  if (verdict !== "ok") {
    const why =
      verdict === "not run"
        ? "the smoke test did not run (/healthz and the key check had passed)"
        : 'a smoke-test check failed. Wanderlog may be down, slow or rate-limiting, or the login may have expired, or OAuth sign-in (`oauth`) is broken (README.md, "Replacing the login")';
    throw new Error(`${version} is deployed and was NOT rolled back: ${why}`);
  }
  console.log(`Deployed ${version}`);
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
