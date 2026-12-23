import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 15_000,
    allowOnly: false,
    setupFiles: ["tests/support/no-network.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html", "lcov"],
      // Count every source file, not just the ones a test happens to import
      include: ["src/**"],
      // Floors, not targets: raise them as coverage improves, never lower them
      thresholds: {
        statements: 99.6,
        branches: 99.2,
        functions: 100,
        lines: 99.8,
        // Short of 100% only by fallbacks for cases the surrounding code appears to rule out
        "src/tools/**": { statements: 99.4, branches: 98.6, functions: 100, lines: 99.6 },
        // Everything outside src/tools, new files included, stays fully covered
        "src/*.ts": { 100: true },
        "src/!(tools)/**": { 100: true },
      },
    },
  },
});
