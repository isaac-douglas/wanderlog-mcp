# Contributing

This is a fork of [shaikhspeare/wanderlog-mcp](https://github.com/shaikhspeare/wanderlog-mcp). The architecture, invariants and testing rules are in [AGENTS.md](AGENTS.md); they apply to people too.

## Setup

Needs Node.js 22 or newer.

```bash
git clone https://github.com/isaac-douglas/wanderlog-mcp.git
cd wanderlog-mcp
npm ci
npm run verify
```

No Wanderlog account is needed for unit tests. For live tests and `npm run dev`, copy `.env.example` to `.env` and fill it in. `.env` is gitignored. Live tests need a dedicated, empty Wanderlog account: set `WANDERLOG_COOKIE` to its cookie and `WANDERLOG_TEST_USERNAME` to its username.

## Commands

| Command                                  | What it does                                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `npm run verify`                         | Format check, lint, types, unused code, build, unit tests with coverage, live tests against the fake |
| `npm test`                               | Unit and e2e tests (offline)                                                                         |
| `npm run test:watch`                     | Unit tests, watching                                                                                 |
| `npm run test:mutation -- src/config.ts` | Mutation testing; no file means all of `src`                                                         |
| `npm run smoke`                          | Pack the tarball, install it and check the server answers MCP                                        |
| `npm run format`                         | Apply Prettier                                                                                       |
| `npm run dev`                            | Run the stdio server from source with `.env`                                                         |
| `npm run test:integration`               | Live tests against wanderlog.com (uses `.env`)                                                       |
| `npm run test:integration:offline`       | The same tests against the local fake server                                                         |

CI and the weekly run split mutation testing into the jobs listed under `shard` in `ci.yml` and `mutation.yml`; keep the two lists the same. `scripts/mutation.mjs` shares out every file in `src`, so new files need no change. `npm run test:mutation -- --shard 1/10` repeats one job.

`tests/unit/e2e/random.test.ts` runs 30 seeds of random writes and faults against the fake. After changing the transport or the cache, run more with `RANDOM_RUNS=2000 npx vitest run tests/unit/e2e/random` (about 2 minutes); a failure names its seed, which `RANDOM_SEED=<n> RANDOM_RUNS=1` replays.

Read the live-test rules in [AGENTS.md](AGENTS.md#testing) before running anything live.

## Live tests in CI

`.github/workflows/live.yml` runs the live tests nightly and on demand (Actions, "Live tests", Run workflow), only on this repository's `main`. It needs:

- the repository secret `WANDERLOG_COOKIE`: the test account's `connect.sid` cookie;
- optionally the repository variable `WANDERLOG_TEST_USERNAME`, if the test account is not `mcptest20261222`.

When the cookie is renewed, store it as a secret of a GitHub environment restricted to `main` (and point the job at that environment), not as a repository secret.

GitHub disables scheduled workflows on forks, and on repositories with no activity for 60 days, until they are enabled in the Actions tab.

## Workflow

1. Branch from `main`.
2. Make the change with its tests. Run `npm run verify`, and `npm run test:mutation` on the files you changed.
3. Get it reviewed, merge into `main` and push. A pull request is optional; if you open one, CI requires `## Summary` and `## Test plan` sections.
4. Check that CI passes on `main`. If no run starts after a push, Actions may be switched off for the repository (starting a workflow by hand then fails with HTTP 422); the owner can turn it back on in the repository settings.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`, for example `fix: ...`, `feat: ...`, `docs: ...`, `test: ...`, `build: ...`, `ci: ...`. release-please reads them to choose the version and write the changelog, so don't edit `CHANGELOG.md` or version numbers by hand. Mark breaking changes with `!` or a `BREAKING CHANGE:` footer.

## Releases

Releases are GitHub Releases; nothing is published to npm.

1. A push to `main` runs the CI checks, then release-please opens or updates a release pull request.
2. Merging that pull request tags the version and creates a draft release.
3. The workflow re-runs all checks on the tag, builds and smoke-tests the tarball, attaches it as `wanderlog-mcp-VERSION.tgz` (and `wanderlog-mcp.tgz`), and publishes the release.
4. Last, it deploys that tag to the hosted server (Fly app `wanderlog-mcp-04ec2338`), if the repository secret `FLY_API_TOKEN` exists ([README.md](README.md#deploy-each-release-from-github)). It then smoke-tests the deployed server. If the deploy, the check or a part of the smoke test that does not depend on Wanderlog fails, the previous image is put back and the run fails; any other smoke-test failure fails the run and keeps the release.

If the tag and draft release exist but a later step failed, fix the cause on `main`, then run `gh workflow run release.yml -f tag=vX.Y.Z` (or Actions, Release, Run workflow): it repeats steps 3 and 4 with `main`'s workflows on the tag's code.

To deploy a published release again, or an older one, run `gh workflow run release.yml -f deploy_tag=vX.Y.Z`. Only this input replaces a newer version on the server with an older one. A tag made before the server could be hosted (its `fly.toml` has no `/healthz` check) is refused.

See `.github/workflows/release.yml`.

## Syncing with upstream

Merge upstream `main` regularly. Never rebase: it would rewrite the fork's published history.

```bash
git remote add upstream https://github.com/shaikhspeare/wanderlog-mcp.git   # once
git fetch upstream
git switch -c sync/upstream main
git merge upstream/main
npm ci && npm run verify
```

When resolving:

- Upstream's `CLAUDE.md` is our `AGENTS.md`; carry over only what is true here.
- New upstream tools and options need e2e cases, and new files must meet the mutation ratchet. Mutants that change nothing are listed in [docs/equivalent-mutants.md](docs/equivalent-mutants.md).
- Keep our `package.json` metadata, release configuration and install instructions.

Then review and merge the branch into `main` as usual.
