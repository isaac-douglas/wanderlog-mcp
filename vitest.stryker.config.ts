import { configDefaults, defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

export default mergeConfig(
  base,
  defineConfig({ test: { exclude: [...configDefaults.exclude, "tests/integration/**"] } }),
);
