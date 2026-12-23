// Mutation testing. Usage: mutation.mjs [--shard i/n | <src files...>] [--update-baseline]
// `--hash` prints the cache key for incremental results.
//
// The break threshold is a per-file ratchet: a file's undetected mutants may not
// exceed mutation-baseline.json, and a new file may leave 10% of its own. One
// average, Stryker's threshold, would let strong files hide a weak edit.
import { Instrumenter } from "@stryker-mutator/instrumenter";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import ts from "typescript";

/**
 * @typedef {Record<string, number>} Baseline
 * @typedef {{ status: string, mutatorName: string, replacement?: string, location: { start: { line: number } } }} ReportedMutant
 * @typedef {{ files: Record<string, { mutants: ReportedMutant[] } | undefined> }} Report
 * @typedef {{ status?: string, mutatorName?: string, replacement?: string, duration?: number, statusReason?: string, location?: { start?: { line?: number, column?: number } } }} LoggedMutant
 */

/** @returns {unknown} */
const parseJson = (/** @type {string} */ text) => JSON.parse(text);

const BASELINE = "mutation-baseline.json";
const REPORT = "reports/mutation/mutation.json";

const git = (/** @type {string[]} */ ...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
const list = (/** @type {string[]} */ ...paths) =>
  git("ls-files", "-co", "--exclude-standard", "--", ...paths)
    .split("\n")
    .filter((file) => file && existsSync(file));

// Stryker's incremental mode compares only the mutated file and the tests, so it
// reuses results after an edit to a module that file imports, or to a test
// helper. Any edit that can sway a result must discard them all
function inputsKey() {
  const hash = createHash("sha256").update(process.versions.node.replace(/\..*/, ""));
  const configs = ["package*.json", "stryker.config.json", "vitest*.config.ts", "tsconfig*.json"];
  for (const file of list("src", "tests", ":!tests/integration", ...configs)) {
    hash.update(`\0${file}\0`).update(readFileSync(file));
  }
  return hash.digest("hex").slice(0, 16);
}
const key = inputsKey();

/** @param {Baseline} baseline */
function warnOfRaises(baseline) {
  /** @type {Baseline} */
  let before;
  try {
    // An empty BASELINE_REF means unset
    const ref = process.env["BASELINE_REF"];
    const from = ref === undefined || ref === "" ? "HEAD^" : ref;
    before = /** @type {Baseline} */ (parseJson(git("show", `${from}:${BASELINE}`)));
  } catch {
    return; // no earlier baseline to compare with
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    if (allowed > (before[file] ?? 0)) {
      console.log(
        `::warning file=${BASELINE}::RAISED ${file}: ${String(before[file] ?? "new")} -> ${String(allowed)}`,
      );
    }
  }
}

/** @param {string[]} files */
async function mutantsIn(files) {
  const off = () => false;
  const drop = () => undefined;
  const logger = {
    isTraceEnabled: off,
    isDebugEnabled: off,
    isInfoEnabled: off,
    isWarnEnabled: off,
    isErrorEnabled: off,
    isFatalEnabled: off,
    trace: drop,
    debug: drop,
    info: drop,
    warn: drop,
    error: drop,
    fatal: drop,
  };
  const { mutants } = await new Instrumenter(logger).instrument(
    files.map((name) => ({ name, mutate: true, content: readFileSync(name, "utf8") })),
    { plugins: null, excludedMutations: [], ignorers: [], legacyDecorators: false },
  );
  return mutants;
}

/**
 * Returns whether every file is fully reported and within its allowance.
 * @param {string[]} files
 * @param {boolean} update
 */
async function ratchet(files, update) {
  const baseline = /** @type {Baseline} */ (parseJson(readFileSync(BASELINE, "utf8")));
  const report = /** @type {Report} */ (parseJson(readFileSync(REPORT, "utf8")));
  warnOfRaises(baseline);
  const expected = await mutantsIn(files);
  let ok = true;
  for (const file of files) {
    // A file with no mutants is left out of the report; any other gap is not a pass
    const mutants = report.files[file]?.mutants ?? [];
    const count = expected.filter((m) => m.fileName === file).length;
    if (mutants.length !== count) {
      console.error(
        `${file}: the report has ${String(mutants.length)} of its ${String(count)} mutants`,
      );
      ok = false;
      continue;
    }
    const undetected = mutants.filter((m) => ["Survived", "NoCoverage"].includes(m.status));
    const allowed = baseline[file] ?? Math.floor(mutants.length / 10);
    console.log(
      `${file}: ${String(undetected.length)} of ${String(mutants.length)} undetected, ${String(allowed)} allowed`,
    );
    if (undetected.length > allowed) {
      ok = false;
      for (const m of undetected) {
        console.error(
          `  ${file}:${String(m.location.start.line)} ${m.mutatorName} -> ${String(m.replacement)}`,
        );
      }
    } else if (update && mutants.length > 0) {
      baseline[file] = undetected.length;
    }
  }
  if (update) {
    const sorted = Object.fromEntries(Object.entries(baseline).sort());
    writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
  }
  if (!ok) console.error(`\nmutation ratchet failed (see ${REPORT})`);
  return ok;
}

// The job log is all that can be read of a CI run, and Stryker's own names no mutant.
// Reporting only: a missing report or field must not fail the run
function logSlowMutants() {
  if (!existsSync(REPORT)) return;
  const report = /** @type {{ files?: Record<string, { mutants?: LoggedMutant[] }> }} */ (
    parseJson(readFileSync(REPORT, "utf8"))
  );
  const mutants = Object.entries(report.files ?? {}).flatMap(([file, result]) =>
    (result.mutants ?? []).map((mutant) => ({ file, ...mutant })),
  );
  const describe = (/** @type {LoggedMutant & { file: string }} */ m) => {
    const at = `${m.file}:${String(m.location?.start?.line ?? "?")}:${String(m.location?.start?.column ?? "?")}`;
    const replacement = (m.replacement ?? "?").replace(/\s+/g, " ").slice(0, 60);
    const took = m.duration === undefined ? "?" : (m.duration / 1000).toFixed(1);
    // A timeout's reason is short; a kill's is a whole failure message
    const why = m.status === "Timeout" && m.statusReason ? `, ${m.statusReason}` : "";
    return `  ${at} ${m.mutatorName ?? "?"} -> ${replacement} (${took} s${why})`;
  };
  const timedOut = mutants.filter((m) => m.status === "Timeout");
  console.log(`${String(timedOut.length)} timed out:`);
  for (const m of timedOut) console.log(describe(m));
  console.log("Slowest mutants:");
  const slowest = [...mutants].sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0)).slice(0, 10);
  for (const m of slowest) console.log(describe(m));
}

// Wall time per mutant relative to the usual one, fitted to the shard times of CI run 51351550732.
// Mostly mutants that are slow to test: parsing loops in rich-text.ts, real HTTP servers in http.ts,
// retry timers in shared.ts, and in server.ts mutants that run on server creation
// sharedb.ts's weight only matters when it isn't kept alone (ALONE, below)
/** @type {Record<string, number>} */
const SLOW = {
  "src/http.ts": 6,
  "src/rich-text.ts": 2.5,
  "src/server.ts": 3,
  "src/tools/shared.ts": 1.5,
  "src/transport/sharedb.ts": 1.7,
};
// The same, for code outside any function body
const ON_IMPORT = 2;

// Gets a shard to itself: it had 48 timeouts both times it shared one, none alone
const ALONE = "src/transport/sharedb.ts";

/**
 * Each file's expected run time: its mutants, weighted by how slow each is to test.
 * @param {string[]} files
 */
async function weigh(files) {
  const mutants = await mutantsIn(files);
  return new Map(
    files.map((file) => {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      /** @type {[number, number][]} */
      const bodies = [];
      const visit = (/** @type {ts.Node} */ node) => {
        if (ts.isFunctionLike(node) && "body" in node && node.body) {
          bodies.push([node.body.getStart(source), node.body.end]);
        } else ts.forEachChild(node, visit);
      };
      visit(source);
      let weight = 0;
      for (const { fileName, location } of mutants) {
        if (fileName !== file) continue;
        const at = source.getPositionOfLineAndCharacter(location.start.line, location.start.column);
        // Code that runs on import is tested against every related test, not just a few
        weight += bodies.some(([from, to]) => at >= from && at < to)
          ? (SLOW[file] ?? 1)
          : ON_IMPORT;
      }
      return [file, weight];
    }),
  );
}

// Each file goes to the first shard, in an order hashed from its name, that has
// room. Unlike filling the emptiest shard, this lets an edit move very few files,
// so each shard's cached results stay useful
/**
 * @param {Map<string, number>} weights
 * @param {number} count
 */
function split(weights, count) {
  const room = ([...weights.values()].reduce((a, b) => a + b, 0) / count) * 1.05;
  const rank = (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex");
  /** @type {{ files: string[], weight: number }[]} */
  const shards = Array.from({ length: count }, () => ({ files: [], weight: 0 }));
  // Big files first, while there is still room for them
  const big = (/** @type {number} */ weight) => Number(weight > room / 4);
  const inOrder = [...weights]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .sort(([, a], [, b]) => big(b) - big(a));
  for (const [file, weight] of inOrder) {
    const preferred = shards
      .map((shard, i) => ({ shard, order: rank(`${file}#${String(i)}`) }))
      .sort((a, b) => a.order.localeCompare(b.order))
      .find(({ shard }) => shard.weight + weight <= room)?.shard;
    // Otherwise the emptiest, the first of them on a tie
    const shard = preferred ?? shards.reduce((a, b) => (b.weight < a.weight ? b : a));
    shard.files.push(file);
    shard.weight += weight;
  }
  return shards.map((shard) => shard.files);
}

/**
 * @param {string[]} sources
 * @param {string | undefined} spec
 */
async function shardFiles(sources, spec) {
  const [index = NaN, count = NaN] = String(spec).split("/").map(Number);
  if (!(index >= 1 && index <= count)) throw new Error(`no such shard: ${String(spec)}`);
  for (const file of Object.keys(SLOW).filter((name) => !existsSync(name))) {
    console.log(`::warning file=scripts/mutation.mjs::SLOW names ${file}, which no longer exists`);
  }
  const weights = await weigh(sources);
  const alone = count > 1 && weights.delete(ALONE);
  const shards = split(weights, alone ? count - 1 : count);
  if (alone) shards.push([ALONE]);
  const assigned = shards.flat();
  const missing = sources.filter((file) => !assigned.includes(file));
  if (assigned.length !== sources.length || missing.length > 0) {
    throw new Error(`shards do not cover src exactly once: missing ${missing.join(", ")}`);
  }
  return shards[index - 1];
}

const args = process.argv.slice(2).filter((arg) => arg !== "--update-baseline");
if (args[0] === "--hash") {
  console.log(key);
} else {
  const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `src/${file}`);
  const files =
    args[0] === "--shard" ? await shardFiles(sources, args[1]) : args.length > 0 ? args : sources;
  if (!files?.length) throw new Error(`nothing to mutate for: ${args.join(" ")}`);

  // A stale report must not stand in for a run that produced none
  rmSync(REPORT, { force: true });
  const incremental = `reports/incremental/${key}.json`;
  // Outlive an interrupted Stryker, to discard the partial results it saves
  process.on("SIGINT", () => undefined);
  const { status } = spawnSync(
    process.execPath,
    [
      "node_modules/@stryker-mutator/core/bin/stryker.js",
      "run",
      "--mutate",
      files.join(","),
      "--incrementalFile",
      incremental,
    ],
    { stdio: "inherit" },
  );
  // Results from a run that was edited under it belong to neither version
  if (status !== 0 || inputsKey() !== key) rmSync(incremental, { force: true });
  try {
    logSlowMutants();
  } catch (error) {
    console.log(`could not list the slow mutants: ${String(error)}`);
  }
  const passed = status === 0 && (await ratchet(files, process.argv.includes("--update-baseline")));
  process.exitCode = passed ? 0 : 1;
}
