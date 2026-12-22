import { defineConfig } from "vitest/config";

// Live tests. `--mode fake` runs them against the local fake server (tests/support/live-setup.ts)
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    globalSetup: ["tests/support/live-setup.ts"],
    setupFiles: ["tests/support/live-env.ts"],
    // One file at a time, to go easy on the service
    fileParallelism: false,
    testTimeout: 90_000,
    hookTimeout: 120_000,
    allowOnly: false,
  },
});
