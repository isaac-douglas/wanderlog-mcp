// Mutation testing. Usage: mutation.mjs [--shard tools|other | <src files...>] [--update-baseline]
// `--hash` prints the cache key for incremental results.
//
// The break threshold is a per-file ratchet: a file's undetected mutants may not
// exceed mutation-baseline.json, and a new file may leave 10% of its own. One
// average, Stryker's threshold, would let strong files hide a weak edit.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const BASELINE = "mutation-baseline.json";
const REPORT = "reports/mutation/mutation.json";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
const list = (...paths) =>
  git("ls-files", "-co", "--exclude-standard", "--", ...paths)
    .split("\n")
    .filter((file) => file && existsSync(file));

// Stryker only notices edits to the mutated file and added or removed tests, not
// a weakened helper or assertion, so anything else that can sway a result has to
// discard the earlier ones
const hash = createHash("sha256").update(process.versions.node.split(".")[0]);
const configs = ["package-lock.json", "stryker.config.json", "vitest*.config.ts", "tsconfig*.json"];
for (const file of list("tests", ":!tests/integration", ...configs)) {
  hash.update(`\0${file}\0`).update(readFileSync(file));
}
const key = hash.digest("hex").slice(0, 16);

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

/** Returns whether every file is within its allowance. */
function ratchet(files, update) {
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  warnOfRaises(baseline);
  let ok = true;
  for (const file of files) {
    const mutants = report.files[file]?.mutants ?? [];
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

const args = process.argv.slice(2).filter((arg) => arg !== "--update-baseline");
if (args[0] === "--hash") {
  console.log(key);
} else {
  const sources = readdirSync("src", { recursive: true })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `src/${file}`);
  // "other" is a remainder, so a new folder cannot fall outside every shard
  const shards = {
    tools: sources.filter((file) => file.startsWith("src/tools/")),
    other: sources.filter((file) => !file.startsWith("src/tools/")),
  };
  const files = args[0] === "--shard" ? shards[args[1]] : args.length > 0 ? args : sources;
  if (!files?.length) throw new Error(`nothing to mutate for: ${args.join(" ")}`);

  // A stale report must not stand in for a run that produced none
  rmSync(REPORT, { force: true });
  const incremental = `reports/incremental/${key}.json`;
  // Outlive an interrupted Stryker, to discard the partial results it saves
  process.on("SIGINT", () => {});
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
  if (status !== 0) rmSync(incremental, { force: true });
  const passed = status === 0 && ratchet(files, process.argv.includes("--update-baseline"));
  process.exitCode = passed ? 0 : 1;
}
