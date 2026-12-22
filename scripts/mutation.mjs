// Mutation testing. Usage:
//   mutation.mjs                 every source file
//   mutation.mjs <src files...>  only these
//   mutation.mjs --since <ref>   only what changed since branching from <ref>
// Add --update-baseline to record improvements.
//
// The break threshold is a per-file ratchet in mutation-baseline.json: the number
// of undetected mutants may not rise, and a new file may leave at most 10% of its
// mutants undetected. Stryker's own threshold is one average over whatever ran,
// which would fail any edit to a weak file and hide a weak edit to a strong one.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8" }).split("\n").filter(Boolean);
const isSource = (file) => file.startsWith("src/") && file.endsWith(".ts") && existsSync(file);

/** The sources a changed test exercises: weakening it must re-score them. */
function importedSources(test) {
  const imports = readFileSync(test, "utf8").matchAll(/from "(\.[^"]+)"/g);
  return [...imports]
    .map(([, spec]) => posix.join(posix.dirname(test), spec).replace(/\.js$/, ".ts"))
    .filter(isSource);
}

/** Returns the files to mutate, or null for all of them. */
function changedSince(ref) {
  const [base] = git("merge-base", ref, "HEAD");
  const changed = [
    ...git("diff", "--name-only", "--no-renames", base),
    ...git("ls-files", "--others", "--exclude-standard"),
  ];
  const files = new Set();
  for (const file of changed) {
    if (file.startsWith("tests/integration/")) continue;
    if (isSource(file)) files.add(file);
    else if (file.endsWith(".test.ts") && existsSync(file)) {
      importedSources(file).forEach((source) => files.add(source));
    } else if (file.startsWith("tests/") || /^(vitest|stryker).*\.(ts|json)$/.test(file)) {
      // Deleted tests, shared helpers and runner config can affect any score
      return null;
    }
  }
  return [...files];
}

const BASELINE = "mutation-baseline.json";
const REPORT = "reports/mutation/mutation.json";
const UNDETECTED = new Set(["Survived", "NoCoverage"]);

/** Fails on any file with more undetected mutants than the baseline allows. */
function ratchet(files, update) {
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  const failures = [];
  // An incremental report also carries earlier results for files outside this run
  for (const file of files ?? Object.keys(report.files)) {
    const mutants = report.files[file]?.mutants ?? [];
    const undetected = mutants.filter((m) => UNDETECTED.has(m.status)).length;
    const allowed = baseline[file] ?? Math.floor(mutants.length / 10);
    console.log(`${file}: ${undetected} of ${mutants.length} undetected, ${allowed} allowed`);
    if (undetected > allowed) {
      const list = mutants
        .filter((m) => UNDETECTED.has(m.status))
        .map((m) => `\n    ${m.location.start.line}: ${m.mutatorName} -> ${m.replacement}`);
      failures.push(`${file}: ${undetected} undetected, ${allowed} allowed${list.join("")}`);
    } else if (update && mutants.length > 0) {
      baseline[file] = undetected;
    }
  }
  if (update) {
    const sorted = Object.fromEntries(Object.entries(baseline).sort());
    writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
  }
  if (failures.length === 0) return true;
  console.error(`\nmutation ratchet failed (see ${REPORT}):\n  ${failures.join("\n  ")}`);
  return false;
}

const update = process.argv.includes("--update-baseline");
const [first, ...rest] = process.argv.slice(2).filter((arg) => arg !== "--update-baseline");
const files = first === "--since" ? changedSince(rest[0] ?? "main") : first && [first, ...rest];

if (files?.length === 0) {
  console.log("mutation: nothing to mutate");
} else {
  const require = createRequire(import.meta.url);
  const stryker = join(dirname(require.resolve("@stryker-mutator/core/package.json")), "bin");
  const args = [join(stryker, "stryker.js"), "run"];
  if (files) args.push("--mutate", files.join(","));
  // A stale report must not stand in for a run that produced none
  rmSync(REPORT, { force: true });
  const { status } = spawnSync(process.execPath, args, { stdio: "inherit" });
  process.exitCode = status === 0 && ratchet(files, update) ? 0 : 1;
}
