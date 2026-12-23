# Experiments

What we tried to make development faster, including what didn't help, so nobody repeats it. Check here before trying a speed-up, and add a row in the same change, whatever the result. Retry a rejected idea only if the reason no longer holds.

| Date       | Idea                                                                            | Result                                                                                                                            | Kept |
| ---------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 2026-12-22 | Split CI mutation testing from 2 jobs into 8, balanced by estimated cost        | Slowest job went from 43 min to 14.6 (measured); the average is 9, so better balance could save about 5 more                      | Yes  |
| 2026-12-22 | Run unit tests alongside the build in `verify`                                  | CI `verify` about 21 s to 12 s (estimated)                                                                                        | Yes  |
| 2026-12-22 | Vitest without isolation, or with `vmThreads`                                   | Tests failed                                                                                                                      | No   |
| 2026-12-22 | Vitest `threads` pool; 4 workers; splitting the slowest test file               | No gain                                                                                                                           | No   |
| 2026-12-22 | `eslint --concurrency`                                                          | Slower: 4.5 s to 4.7-5.8 s                                                                                                        | No   |
| 2026-12-22 | On-disk caches for eslint, tsc and prettier                                     | Rejected: a stale cache could hide a failure                                                                                      | No   |
| 2026-12-22 | Lower Stryker `timeoutMS` below 20 s                                            | Rejected: a timeout counts as caught, and a lower limit had already hidden survivors on a busy machine                            | No   |
| 2026-12-22 | Reuse mutation results after a `src` edit                                       | Unsafe: a mutant that now survives stayed "Killed" when an imported module changed                                                | No   |
| 2026-12-22 | Copy `node_modules` or `reports/` into new worktrees                            | No gain: `npm ci` takes 3-9 s, copying 4-6 s                                                                                      | No   |
| 2026-12-22 | Skip the repeated checks on release pushes                                      | Could save 10-12 min per release (estimated), but not shown to be safe                                                            | No   |
| 2026-12-22 | Port to Rust                                                                    | Rejected without a trial: the slow part is mutation testing, which would recompile per mutant, and we'd lose upstream merges      | No   |
| 2026-12-22 | 10 mutation shards, with per-file costs for slow files read from CI log timings | Predicted, not measured: slowest job 17.5 min to about 10.5. `sharedb.ts` alone takes about 10 min, so more shards would not help | Yes  |
