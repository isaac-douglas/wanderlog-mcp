import { configDefaults, defineConfig, mergeConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import base from "./vitest.config.ts";

/**
 * A mutant that runs on import faces every related test file, one worker at a time,
 * until one fails. Cheap files go first, where by default the longest do.
 */
class CheapestFirst extends BaseSequencer {
  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const results = new Map(
      files.map((file) => [file, this.ctx.cache.getTestSpecificationResult(file)]),
    );
    // A file that failed last time still goes first: its neighbours tend to fail it too
    const failed = (file: TestSpecification) => (results.get(file)?.failed ? 0 : 1);
    const duration = (file: TestSpecification) => results.get(file)?.duration ?? 0;
    return Promise.resolve(
      [...files].sort((a, b) => failed(a) - failed(b) || duration(a) - duration(b)),
    );
  }
}

const sequence = process.env["ORDER"] === "default" ? {} : { sequencer: CheapestFirst };

export default mergeConfig(
  base,
  defineConfig({
    test: { exclude: [...configDefaults.exclude, "tests/integration/**"], sequence },
  }),
);
