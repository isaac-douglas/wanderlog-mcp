import { spawn } from "node:child_process";

// Each lane runs concurrently; steps within a lane depend on the one before
const lanes = [
  ["format:check"],
  ["lint"],
  ["typecheck"],
  ["knip"],
  ["test:coverage"],
  ["build", "test:integration:fake"],
];

function run(step) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [process.env.npm_execpath, "run", step]);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      const ok = code === 0;
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      // Printed whole once the step ends, so concurrent steps don't interleave
      if (!ok) console.log(`\n--- ${step} output ---\n${output}`);
      console.log(`${ok ? "pass" : "FAIL"}  ${step} (${seconds}s)`);
      resolve({ step, ok });
    });
  });
}

async function runLane(steps) {
  const results = [];
  for (const step of steps) {
    const result = await run(step);
    results.push(result);
    if (!result.ok) break;
  }
  return results;
}

const results = (await Promise.all(lanes.map(runLane))).flat();
const failed = results.filter((r) => !r.ok).map((r) => r.step);
if (failed.length > 0) {
  console.error(`\nverify failed: ${failed.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("\nverify passed");
}
