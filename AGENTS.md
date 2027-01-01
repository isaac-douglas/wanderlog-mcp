# Agent instructions

`wanderlog-mcp` (also "Wanderdog" in code and logs) is an MCP server that lets LLM agents read and edit [Wanderlog](https://wanderlog.com) trips through Wanderlog's private web API. TypeScript, Node 22+, cookie auth. This is a fork of `shaikhspeare/wanderlog-mcp`.

Setup, commands, commits, releases and upstream sync are in [CONTRIBUTING.md](CONTRIBUTING.md).

**Update this file in the same change that makes it wrong.**

Work spans many sessions, so nothing worth keeping may live only in a conversation. Read these before starting, and update them in the same change:

- [docs/findings.md](docs/findings.md): known bugs, gaps, observed Wanderlog behaviour and the order of work. Before fixing anything.
- [docs/experiments.md](docs/experiments.md): speed-ups tried, with results, including failures. Before trying one.

## Workflow

- Changes land on the fork's `main` without human PR review. Sonnet agents implement; an Opus agent reviews every change before it merges, including whether `docs/findings.md` and `docs/experiments.md` were updated.
- The safety net is `npm run verify`, CI and the mutation ratchet. Run `npm run verify` before claiming work is done.

## Invariants (do not violate)

If a change would require breaking one, stop and ask the user. A note marks where the wording and the current code differ; do not "fix" either without asking.

1. Never assume block shape. Real trips contain `place`, `note`, `flight`, `train`, and unknown types. Always discriminate on `block.type` with a fallback.
2. Never expose raw IDs (`place_id`, section indices, ShareDB paths) to the LLM by default. Use natural references.
   - Note: they reach the LLM today: ShareDB paths in `pathInvalid` errors (`ot/apply.ts`), and the `place_id` in "Place '…' not found" (`rest.ts` `getPlaceDetails`).
3. Every REST response is `{success, payload}`. Always unwrap.
   - Note: there is no `payload` key in `src/transport/rest.ts`. Data sits beside `success` under endpoint-specific keys (`user`, `tripPlan`, `data`, ...). Unwrap in `RestClient` and return the inner value.
   - `RestClient.request` is the one place that checks `success`. A refusal is an explicit `false`, a 403 (except on `/api/user`), or, for a `DELETE`, an `error` without `success`. It then rechecks `GET /api/user` once (shared by calls refused together) to tell an expired login from an unknown trip or a refused action. Never match on or repeat Wanderlog's error text.
4. Startup must surface auth errors clearly. The server stays alive (for hosting platform health checks) but every tool returns an auth-required error until valid credentials are provided.
   - A failed probe is retried on every later tool call until one succeeds, and only success is cached; concurrent calls share one probe. A check that finds the login expired makes the next tool call probe again. "Could not reach Wanderlog" and "login refused" are told apart.
   - With a missing or malformed `WANDERLOG_COOKIE`, `src/index.ts` stays up and lists the tools, and each call says what is wrong. `src/http.ts` authenticates each request instead; with `WANDERLOG_ACCESS_KEY` it serves one login from the environment (it exits if that or the key is unusable, and stays up if Wanderlog refuses it).
5. Cookie value must never appear in tool responses, logs, or error messages. So never pass on the text of a `fetch`, `ws` or JSON parse error, or of a server error frame: they can quote it. Use fixed wording plus `codeSuffix` (`errors.ts`), and attach no raw error as `cause`. `probe.mjs` is the exception for frames: showing what the server sends, error frames included, is its purpose.
   - Trip and view keys stay out of error text too, as logs can be public: `RestClient` names a request as method and path, with `{key}` for the key and no query. The deliberate exceptions name the trip the caller asked for: "Trip '…' not found", "Guide '…' not found" and "Wanderlog refused to delete trip '…'". The live-test cleanup catches all three and logs counts only. Outside `RestClient`, one subscription error (`cache/trip-cache.ts`) names the caller's trip too.
6. Section indices are not stable across edits. Always resolve by `date`/`heading`/`type` from a fresh snapshot.
7. Natural language in, natural language out: the LLM shouldn't need to touch ShareDB paths or `ChIJ...` place_ids.
8. **All mutations go through `submitOp` in `src/tools/shared.ts`.** That helper holds the per-trip mutex, checks that each write landed (`write-check.ts`), and invalidates the cache on failure. An add tool sends its inserts and its reply through `Added` (`added.ts`), so that it never says added of what went with a day or list removed at the same moment. Do NOT call `ShareDBClient.submit()` directly from a tool: it bypasses parallel-safety and cache-consistency guarantees.
   - Creating or deleting a trip and setting the currency preference are REST calls, not ops.
9. Failed submits must invalidate the cache (`tripCache.invalidate(tripKey)`) so the next read refetches a fresh snapshot.
   - Note: `submitOp` keeps the cache for `empty_op`, `rate_limited` and `ws_not_open`, which mean the server never processed the op. A rejection (`ws_op_rejected`) drops it: Wanderlog has applied ops it reported as rejected. A callback that throws after a successful submit drops it.
10. Error frames in `ShareDBClient.handleFrame` must be matched by `seq` first; only fall back to `failAllPending` when the error can't be attributed. One op's error must not kill unrelated in-flight ops.
    - Note: bare `{code}` frames (no `a`) fail all pending ops without checking `seq`.

## Architecture

| Layer                 | Files                                        | Role                                                                                                                                      |
| --------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Entry                 | `src/index.ts` (stdio), `src/http.ts` (HTTP) | Config, auth, transport                                                                                                                   |
| Registration          | `src/server.ts`                              | All tools, `requireAuth`, server instructions                                                                                             |
| Tools                 | `src/tools/`                                 | One file per tool plus `*-shared.ts`, `tool-result.ts` (results, error mapping) and `shared.ts` (locking, section lookup, block builders) |
| Resolvers, formatters | `src/resolvers/`, `src/formatters/`          | Natural-language refs to days/places/flights; trip to text                                                                                |
| Lifecycle             | `src/lifecycle.ts`                           | What shutting down waits for                                                                                                              |
| Cache                 | `src/cache/trip-cache.ts`                    | One live snapshot per trip, updated by ops                                                                                                |
| OT                    | `src/ot/`, `src/rich-text.ts`                | Apply JSON0 ops locally; judge whether they landed                                                                                        |
| Transport             | `src/transport/rest.ts`, `sharedb.ts`        | REST calls; one WebSocket per trip                                                                                                        |

- **Read:** tool → `tripCache.read` (warm snapshot; else subscribe, falling back to REST after 5 s) → formatter. Only `get_trip` does this: the other read tools use `tripCache.get`, and `search_places` and all writes use `getEntry`; both wait for the subscription. A handshake or subscribe left unanswered is tried once more on a new connection (not by the refresh after a write).
- **HTTP mode:** with `WANDERLOG_ACCESS_KEY` (single user, hosted by `fly.toml`), `access-key.ts` answers in front of Express: `/healthz`, 404, 401/429 and 405 on any method but POST and DELETE, with bodies of up to 1 MB; errors are logged by kind only. With a public address (`WANDERLOG_PUBLIC_URL`, or `FLY_APP_NAME`) it also serves OAuth from `oauth.ts` (metadata, `/register`, `/authorize`, `/token`) and accepts its access tokens; that code logs nothing. Otherwise each request brings its cookie, as follows. In both, a browser `Origin` other than localhost or one in `WANDERLOG_ALLOWED_ORIGINS` is refused; `WANDERLOG_ALLOWED_HOSTS`, when set, limits `Host` on `/mcp`; `HOST` sets the bind address. A session is one `connect.sid` value, of which only that cookie is sent on; at most 3 per user and 100 in all, the longest idle retired first, never one with a request or call in progress (else 503). A refused cookie is remembered for 60 s. Errors never carry a stack.
- **REST limits:** every request has a time limit (20 s, hotel search 45 s), and `search_hotels` stops searching at 40 s, to answer within the 60 s an MCP client waits. `RestClient` sends only reads twice: a GET after a 429 or 503 (at most twice more), and the hotel search, a POST that opts in with `resendOnGatewayError`, once after a 502, 503 or 504, within its one 45 s. The one write repeated is `search_hotels` setting the currency preference back, as setting a value again is harmless. `Retry-After` is honoured up to 10 s. The MCP request's cancellation (`cancellation.ts`) stops reads, never a write already sent, nor a read other calls share (`shared: true`). A new `RestClient` POST that changes nothing needs `readOnly: true`.
- **Shutdown:** the stdio server ends when stdin ends or closes, stdout breaks or it is signalled. It first waits, up to 10 s, for calls to tools without `readOnlyHint` (and, when stdin closed, up to 2 s for reads); HTTP mode waits for the writes on a signal. A write tool that drops its cache must also do so when a failure leaves the outcome unknown, and not when Wanderlog clearly refused (dropping fails writes under way on the trip).
- **Write:** tool → `submitOp` (per-trip lock, cache entry) → resolve targets in `entry.snapshot` → build JSON0 ops → `submit` (waits for ack, retries rate limits) → `tripCache.applyLocalOp` → fetch of the op log. Calls queued behind one whose connection timed out share its failure, and nothing is sent for a request cancelled before its first send. On any sign of trouble the trip is read again and judged by `ot/verify.ts`; a write is sent again only if confirmed missing, with the same ids. A tool's own check after `submit` must stand aside when `entry.othersChanged`. Other clients' ops arrive as `remoteOp` events and are applied to the snapshot.
- **Silent sockets:** a connection that dies without closing is found by a ping every 30 s (`sharedb.ts`), and a trip unused for 10 minutes is dropped, never one being written (`trip-cache.ts`).
- **Versions** (as ShareDB's client, `lib/client/doc.js`): a remote op below our version is dropped, one above it is a gap. After a gap, a frame with no `op` (create, delete), or an ack at another version than the op was written for, the trip is subscribed afresh: inside `submit` for the writer (tried twice), otherwise on the next use (never during a `submitOp` call, rate-limit waits included). `ws` hands over every frame of a packet at once, so whatever a frame establishes is set in `handleFrame`, not after an `await`.

### Adding a tool

1. `src/tools/<name>.ts`: export the input schema (zod), description and handler. Wrap the handler body in `runTool` and return `textResult` or `errorResult` (`tool-result.ts`). Throw `WanderlogError` for failures; `runTool` turns anything thrown into an error result, so don't write your own `try`/`catch` for that.
2. Register it in `src/server.ts` with `tool(name, { title, description, inputSchema, annotations }, handler)`, which adds the auth check and checks the handler's args against the schema; add to `SERVER_INSTRUCTIONS` only what agents need across tools and cannot learn from the description. Clients load it into every conversation and may cut it (keep it under 2048 characters).
3. Add its success and failure case to `tests/unit/e2e/tool-cases.ts`, and every other option to `param-cases.ts`.
4. Add unit tests and a row in the README tool table.

Tool descriptions, parameter docs and error messages are prompts for other agents: write them clearly and never interpolate secrets.

## Protocol facts and landmines

**Observed live** (throwaway trips; causes of failures are inferred):

- Handshake is `init` → `hs`. Whether an `hs` sent before `init` is answered is **undefined** (it was in one run, not in another): always wait for `init`. Subscribe returns `s {v, data}`. An ack is `{a:"op", v, seq, src}` with no `op`.
- A stale op is transformed by the server, and the ops it missed are resent to the submitter even if already broadcast. Dedupe by version matters.
- On simultaneous commits the loser gets its op back with an error and no `src`, sometimes having applied it anyway. Acked writes have been lost or stored twice. **An ack or an error does not prove the outcome:** verify against a fresh read after a conflict, and never auto-revert content we did not write.
- A wrong `od` is accepted silently. A bad `lm` gives `ERR_OT_OP_NOT_APPLIED`. At one index, the later insert lands first.
- Autocomplete mixes in entries with no `place_id`; `RestClient` filters them out.
- A version from the future is refused with `ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT`.

- A refused session or unknown trip gets HTTP **200** `{success: false, error}`, so a status check sees neither: check `success`. `GET /api/user` with a bad cookie gets 200 `{success: true, user: null}`. No refused delete has been seen; it is assumed to look the same.
- The WebSocket **accepts** a made-up cookie at upgrade, and a subscribe then returned the whole document of our own throwaway trip: for that trip the key alone was enough to read it. Treat trip keys as secrets.
- A new trip has two default lists, the second headed `""`. The server updates `placeCount` itself; our cached trip does not follow (1 on the server, 0 cached after `add_place`).
- A transformed rich-text op arrives as `{o: {ops: [...]}}`, not a bare array. Read rich text, stored or in a payload, through `deltaOps` (`src/rich-text.ts`), and write edits with `richTextEdit`.
- ShareDB's fetch (`a: "f"`) returns the op log, each entry with `src`, `seq` and `v`, and a repeated `(src, seq)` is stored once (live probe, docs/findings.md, "Write verification").

**Reported or assumed, not confirmed by us:**

- Rate limiting is a bare `{code: 4001, message: "Too many requests"}` frame with no `a` or `seq` (a comment in `sharedb.ts` says observed).
- New trips have an empty budget and journal.
- Website UI edits and a socket drop mid-write have not been tested.

`tests/support/fake-wanderlog.ts` models the above and is deliberately **stricter** than live: it rejects a wrong `od`/`ld`, an `oi` over an existing key without `od`, a text delta past the end, and any frame sent before `init`. Update its header comment when you learn something new. `tests/unit/e2e/real-sharedb.test.ts` runs the same client against the real ShareDB server library (`tests/support/real-sharedb.ts`), for what the protocol itself does.

Also:

- The default list is headed `"Places to visit"` (any case), or `""` only where it is the trip's one list; use `findPlacesToVisitSection`, which is null when it can't be told.
- Rich-text lengths are in Quill units, where an embed counts as 1 (`quillLength`), not string length.

## While editing

Check one source or test file before running all of `npm run verify`:

```bash
f=src/resolvers/day.ts
npx vitest related --run --exclude 'tests/integration/**' $f && npx eslint --max-warnings 0 $f && npm run typecheck
npm run test:mutation -- $f   # optional, source files only; minutes for a large one
```

A new worktree needs only `npm ci`. Don't copy `reports/` into it: any edit to `src` or `tests` starts mutation testing cold anyway.

## Lint and types

ESLint runs typescript-eslint's `strictTypeChecked` and `stylisticTypeChecked` sets, and `tsconfig.json` adds the strictest checks. Both cover the JavaScript files too (`scripts/`, `probe.mjs`, `eslint.config.js`; typed with JSDoc through `tsconfig.scripts.json`). Rules keep their default options. Fix findings; don't turn rules or options down.

- No `!`. Restructure so the type follows, or use `defined(value)` (`src/guards.ts`) where our own code guarantees the value, never for data from Wanderlog. `nonEmpty` covers fallbacks that must also replace an empty string.
- An "unnecessary condition" on data from Wanderlog usually means the type claims too much. Loosen the type (where needed, on a parameter); don't delete the guard (invariant 1).
- In tests, use `must(value)` (`tests/support/must.ts`), not `defined`: a mutant in `src` must not be able to change what a test checks.
- A disable is for a rule that is wrong on that one line, with the reason after `--`. Unused disables are errors.

## Testing

- Keep unit coverage at **100%** with assertions that would fail if the code were wrong. No coverage padding. 100% is the target: the floors in `vitest.config.ts` are lower; raise them as coverage improves and never lower them.
- A bug fix starts with a failing test.
- `it.fails` marks a known bug; the `it.fails` tests are the bug list. When you fix one, turn it into `it`.
- Every tool option needs an e2e case in `tests/unit/e2e/`. The suite fails if a parameter is unused or leaving an optional one out changes nothing asserted.
- E2E tests run the real server against the fake through an MCP client. Teardown fails on unexpected requests or refused ops.
- `.only` is rejected by vitest; lint rejects `skip`/`todo` in unit tests.
- **Mutation ratchet** (`npm run test:mutation -- src/path.ts`): for each file, surviving plus uncovered mutants may not exceed its number in `mutation-baseline.json`; a file not listed may leave 10%. After killing mutants, run with `--update-baseline` to lock in the gain. A timeout counts as caught, so a busy machine flatters the score: lock numbers in from CI or an idle machine only. CI runs it on every push to `main` and every PR.
- Raising a baseline number (CI warns) or adding `// Stryker disable` needs a justification: in the commit message for a raise, in the comment for a disable (lint requires one).
- Run unit tests with `npm test`. Bare `vitest run` also picks up the live tests.
- Unit tests cannot connect beyond this machine (`tests/support/no-network.ts`). Don't lift that: a mutant that drops a test's base URL would otherwise reach wanderlog.com.
- Under fake timers, await a promise that should already be settled through `settlesAtOnce` (`tests/support/settles-at-once.ts`): a bare `await` costs Stryker the whole test timeout when a mutant leaves it pending.

**Live tests** (`npm run test:integration`, `npm run probe`) hit real wanderlog.com. `npm run probe -- TRIP_KEY` only reads; `probe.mjs` sends `WANDERLOG_COOKIE` as the whole header, so it needs the `connect.sid=` prefix. Run them for `src/transport/**` or `src/tools/**` changes when credentials are available; CI runs the integration tests nightly and on demand (`.github/workflows/live.yml`, `main` only, never on PRs). Its `probe` input (`WANDERLOG_PROBE=1`) adds the probes and the one `search_hotels` test that lets the tool switch the currency preference (`lettingCurrencyChanges`).

Rules for integration tests (`tests/integration/`):

- Get a context only from `openLiveSession()` (`tests/support/live.ts`). It writes nothing unless the signed-in username equals `WANDERLOG_TEST_USERNAME`, and refuses to edit or delete a trip the run did not create. Never use a personal account or an existing trip.
- Create trips with `session.createTrip` (titled `MCP test - <run id> <label>`) and delete them with `session.close()` in `afterAll`. Each run first removes leftovers with that prefix that are over a day old.
- Logs are public: never print or assert on a whole user object, a cookie or request headers.
- Be gentle: files run one at a time; don't provoke rate limiting.
- `protocol.test.ts` checks the facts the fake relies on. `npm run test:integration:offline` runs the whole suite against the fake, so keep it passing; it proves nothing about the real service.

## Don't

- Never print, log or commit the cookie (`connect.sid`, in `.env`). You don't need to see it: the auth probe says whether it works.
- Don't add dependencies without a reason (we use native `fetch`, no HTTP client library). State the reason in the commit.
- Don't write comments that say what code does; comment only a non-obvious _why_.
- Don't skip the startup auth probe.
