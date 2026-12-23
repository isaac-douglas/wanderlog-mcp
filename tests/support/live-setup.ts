// Vitest global setup for the live tests: check the account before any test file runs, then
// clear out leftovers. `--mode fake` points the whole run at a local stand-in instead.
import type { TestProject } from "vitest/node";
import { loadConfig } from "../../src/config.ts";
import { RestClient } from "../../src/transport/rest.ts";
import {
  assertCookieShape,
  assertTestAccount,
  newRunId,
  removeRunTrips,
  removeStaleTrips,
} from "./live.ts";
import { startSeededFake } from "./seeded-fake.ts";

declare module "vitest" {
  interface ProvidedContext {
    liveEnv: Record<string, string>;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const fake = project.config.mode === "fake" ? await startSeededFake() : undefined;
  const runId = newRunId();
  const liveEnv = { ...fake?.env, WANDERLOG_TEST_RUN_ID: runId };
  Object.assign(process.env, liveEnv);
  project.provide("liveEnv", liveEnv);

  assertCookieShape(process.env["WANDERLOG_COOKIE"]);
  const config = loadConfig();
  const rest = new RestClient(config);
  const user = await assertTestAccount(rest, process.env["WANDERLOG_TEST_USERNAME"]);
  const leftovers = await removeStaleTrips({ rest, config }, user);
  if (leftovers.removed > 0) {
    console.log(`Removed ${String(leftovers.removed)} leftover test trip(s)`);
  }
  // Counts only: a trip key is a secret, and these logs may be public
  if (leftovers.refused > 0) {
    console.warn(
      `Wanderlog refused to delete ${String(leftovers.refused)} leftover test trip(s); checking again after the tests`,
    );
  }

  return async () => {
    try {
      await removeRunTrips({ rest, config }, user, runId);
      await leftovers.assertGone();
    } catch (err) {
      // Vitest only logs a teardown error; the run must fail
      process.exitCode = 1;
      throw err;
    } finally {
      await fake?.server.close();
    }
  };
}
