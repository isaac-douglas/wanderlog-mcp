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

const BASELINE = "mutation-baseline.json";
const REPORT = "reports/mutation/mutation.json";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
const list = (...paths) =>
  git("ls-files", "-co", "--exclude-standard", "--", ...paths)
    .split("\n")
    .filter((file) => file && existsSync(file));

// Stryker's incremental mode compares only the mutated file and the tests, so it
// reuses results after an edit to a module that file imports, or to a test
// helper. Any edit that can sway a result must discard them all
function inputsKey() {
  const hash = createHash("sha256").update(process.versions.node.split(".")[0]);
  const configs = ["package*.json", "stryker.config.json", "vitest*.config.ts", "tsconfig*.json"];
  for (const file of list("src", "tests", ":!tests/integration", ...configs)) {
    hash.update(`\0${file}\0`).update(readFileSync(file));
  }
  return hash.digest("hex").slice(0, 16);
}
const key = inputsKey();

function warnOfRaises(baseline) {
  let before;
  try {
    before = JSON.parse(git("show", `${process.env.BASELINE_REF || "HEAD^"}:${BASELINE}`));
  } catch {
    return; // no earlier baseline to compare with
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    if (allowed > (before[file] ?? 0)) {
      console.log(
        `::warning file=${BASELINE}::RAISED ${file}: ${before[file] ?? "new"} -> ${allowed}`,
      );
    }
  }
}

async function mutantsIn(files) {
  const logger = { isDebugEnabled: () => false, debug: () => undefined, info: () => undefined };
  const { mutants } = await new Instrumenter(logger).instrument(
    files.map((name) => ({ name, mutate: true, content: readFileSync(name, "utf8") })),
    { plugins: null, excludedMutations: [], ignorers: [] },
  );
  return mutants;
}

/** Returns whether every file is fully reported and within its allowance. */
async function ratchet(files, update) {
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  warnOfRaises(baseline);
  const expected = await mutantsIn(files);
  let ok = true;
  for (const file of files) {
    // A file with no mutants is left out of the report; any other gap is not a pass
    const mutants = report.files[file]?.mutants ?? [];
    const count = expected.filter((m) => m.fileName === file).length;
    if (mutants.length !== count) {
      console.error(`${file}: the report has ${mutants.length} of its ${count} mutants`);
      ok = false;
      continue;
    }
    const undetected = mutants.filter((m) => ["Survived", "NoCoverage"].includes(m.status));
    const allowed = baseline[file] ?? Math.floor(mutants.length / 10);
    console.log(
      `${file}: ${undetected.length} of ${mutants.length} undetected, ${allowed} allowed`,
    );
    if (undetected.length > allowed) {
      ok = false;
      for (const m of undetected) {
        console.error(`  ${file}:${m.location.start.line} ${m.mutatorName} -> ${m.replacement}`);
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

// Seconds per mutant relative to the usual file, measured from CI logs, where
// far from usual. Mostly tests that wait out a timer when the mutant breaks them
const SLOW = { "src/server.ts": 2.5, "src/tools/shared.ts": 2, "src/transport/sharedb.ts": 6 };

/** Each file's expected run time: its mutants, weighted by how slow each is to test. */
async function weigh(files) {
  const mutants = await mutantsIn(files);
  return new Map(
    files.map((file) => {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      const bodies = [];
      const visit = (node) => {
        if (ts.isFunctionLike(node) && node.body) {
          bodies.push([node.body.getStart(source), node.body.end]);
        } else ts.forEachChild(node, visit);
      };
      visit(source);
      let weight = 0;
      for (const { fileName, location } of mutants) {
        if (fileName !== file) continue;
        const at = source.getPositionOfLineAndCharacter(location.start.line, location.start.column);
        // Code that runs on import is tested against every related test, not just a few
        weight += bodies.some(([from, to]) => at >= from && at < to) ? (SLOW[file] ?? 1) : 8;
      }
      return [file, weight];
    }),
  );
}

// Each file goes to the first shard, in an order hashed from its name, that has
// room. Unlike filling the emptiest shard, this lets an edit move very few files,
// so each shard's cached results stay useful
function split(weights, count) {
  const room = ([...weights.values()].reduce((a, b) => a + b, 0) / count) * 1.05;
  const rank = (text) => createHash("sha256").update(text).digest("hex");
  const shards = Array.from({ length: count }, () => ({ files: [], weight: 0 }));
  // Big files first, while there is still room for them
  const big = (file) => Number(weights.get(file) > room / 4);
  for (const file of [...weights.keys()].sort().sort((a, b) => big(b) - big(a))) {
    const weight = weights.get(file);
    const preferred = shards
      .map((shard, i) => ({ shard, order: rank(`${file}#${i}`) }))
      .sort((a, b) => a.order.localeCompare(b.order))
      .find(({ shard }) => shard.weight + weight <= room)?.shard;
    const shard = preferred ?? shards.toSorted((a, b) => a.weight - b.weight)[0];
    shard.files.push(file);
    shard.weight += weight;
  }
  return shards.map((shard) => shard.files);
}

async function shardFiles(sources, spec) {
  const [index, count] = String(spec).split("/").map(Number);
  if (!(index >= 1 && index <= count)) throw new Error(`no such shard: ${spec}`);
  const shards = split(await weigh(sources), count);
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
  const sources = readdirSync("src", { recursive: true })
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
  const passed = status === 0 && (await ratchet(files, process.argv.includes("--update-baseline")));
  process.exitCode = passed ? 0 : 1;
}
