# Findings

Known bugs, gaps and observed Wanderlog behaviour. Read this before fixing a bug or closing a gap; add what you learn in the same change, and delete an entry once its fix has landed. Correct an entry in place when you learn better. `#n` numbers refer to the maintainer's private gaps log, not GitHub issues. Line numbers date from 2026-12-22 and drift.

## Order of work

1. Strictest lint set (typescript-eslint `strictTypeChecked` + `stylisticTypeChecked`) and extra compiler checks: done for all TypeScript and JavaScript files.
2. `src/tools` to 100% coverage, lowering the mutation baseline: done, bar a few unreached fallbacks.
3. Fixes: duplicate and conflicting ops, `{ops}` rich text and write verification are done; the rest is next.
4. Remaining gaps (#2).
5. MCP: `structuredContent`, then SDK v2 last.

## Release notes

release-please leaves a commit without a conventional prefix out of the notes. 18 non-merge commits from v0.3.1 to f7f783d had none. Seven of them changed something users notice (the rest are CI, lint, formatting and small internal changes), and the commit that added this section names those in its message, one `feat:` or `fix:` entry each, with the original hash.

Commits made before the previous release commit but merged after it were left out of 0.5.1's notes (seen; the cause is inferred), so compare the notes with `git log --no-merges <last tag>..main` before merging a release request.

## Live diagnosis, 2026-12-22, baseline 2e7fb99

Observed on a throwaway trip; causes are inferred. Paths are under src/.

Fixed on baseline: #6 (add/edit flight; shows "? (KBV)"), #7, #16, #19, #20. Not reproduced: #10 (10/10 cold reads, 1.0-1.9 s; one cold annotate took 10 s), #18.

- #10: an unanswered handshake or subscribe is tried once more on a new connection (`TripCache`), before anything of a write is sent. A refresh after a send is not (`write-check.ts` already tries it twice). Never reproduced live. No time limit covers a whole call: two silent tries take 20 to 40 s.

Still open:

- #8: the gaps log says the website can pin a custom place, its bundles show none (see "From the website's code"). Unsettled: look on the site.
- #6: a flight gets airline and airport names only where the trip already uses those codes
- #11: nothing in `src` writes "[Omitted long context line]", so it is probably the MCP client's. The concise view cuts long notes and says so
- #14-16: how the website shows links and edits made here is not seen, nor what its own edits send; no tool returns or takes item ids
- #2 nothing known marks which list was the default once it is renamed, so adds that name no list take an unnamed one only if it is the trip's one list, and are refused otherwise (`findPlacesToVisitSection`). Look in a live trip for a field that tells it apart. Two lists sharing a heading cannot be told apart by any tool
- edit_note cannot remove formatting or a link: plain new_text keeps what is there. A note or a place annotation can be rewritten whole (remove_note + add_note; annotate_place); a checklist item cannot, by any tool
- edit_note line breaks all end like the first changed line, so replacing across a list of mixed kinds (bulleted, then numbered) gives later new lines the first kind (rich-text.ts `replaceInDelta`)
- edit_note around a bare URL, not chased (rich-text.ts `replaceInDelta`): text typed against the front of a URL leaves it linked unless `old_text` includes the URL; text outside `old_text` glued to the end of an edited URL does not join its link; text added right after a URL that `old_text` does not include stays plain even where it extends the address, while text that `new_text` glues onto a quoted URL joins its link; only `http(s)` text linked to itself (or to itself plus "/") follows an edit, any other link is treated as a label; a URL typed against the text before it (`📍https://…`) loses its link if `old_text` includes it and changes reach past both sides of it (or `old_text` also ends partway through a later URL), because one span is retyped

Serious:

1. The live service itself can lose acked writes, or store a rejected one, on simultaneous commits. Every write is now checked (see "Write verification"), within the limits listed there. (A note seen twice and every later write then failing was our own cache; fixed.)

Not tested: website UI edits, rate limiting, socket drop mid-write.

## From the website's code, 2026-12-25 (not yet observed live)

- A list's or day's own note is `section.text`, a Quill delta `{ops}` (path `["itinerary","sections",i,"text"]`), in Notes sections too. The site sends a rich-text op to an existing field and sets a missing one.
- Within a section the site moves a block with one `lm`. Across sections it sends `ld` of the old block and `li` of a copy with a new id and `previousIds: [old, ...]` (5 at most), and repoints the budget expenses that have that `blockId`. `move_block` keeps the id, so those links stay right.
- The site has no custom place. Maps and routes read `place.geometry.location` and `place.name` unguarded, so never write a place without them.

## Own notes and display names (seen live 2026-12-25)

- `update_section` and `rename_day` write a list's or day's own note (`note`). Seen live 2026-12-25 (run 51829341452): a list's and a day's own note were set and then edited, and both read back. How the website displays them has not been seen.
- `add_place` takes `display_name`, which replaces only `place.name` of a real place. Seen live 2026-12-25 (run 51829341452): it was kept on re-read. How the website displays it has not been seen. In the website's code the itinerary, maps and journal read `place.name`; picking another location there replaces the whole `place`, name included, and its place card prefers the name it has for the `place_id`, so that card may show Google's. Nothing found rewrites a stored name by itself.

## Moving items

- json0 has no move between lists, so it is `ld` plus `li` of the block as read. If someone edits that very item at the same moment their change is lost, and if two clients move it at once it ends up in both places. Edits to everything else are safe (`tests/unit/e2e/random-moves.test.ts`).
- Assumed, confirm live: a booking cannot leave the Flights, Transit, Rental cars or Hotels list, and only notes and checklists go into Notes. `move_block` and `move_place` refuse both (a note or checklist among bookings may leave).
- `move_block` and `move_place` look for a second copy even when `othersChanged` is set, so an item two clients moved at once is never reported as moved while it stands twice; the website's copy is found by its `previousIds`.

## Part of a name counts from the start of a word (2026-12-26)

A reference that is part of a name matches only where a word starts: "mile" finds Milestone Cafe, "one" does not (`startingAWord`). "the last one on day 2" took that cafe, and removed it. A word also starts at a capital after a small letter (CentralWorld, IconSiam), between letters and digits (Pier39), between Latin and another script, and at any character of Han, kana, Thai, Lao, Khmer, Myanmar or Hangul. Notes and checklists named by their words follow the same rule; `edit_note`, `remove_note` and checklist items still match any substring.

When no name matches from a word start but a place's name holds the whole phrase inside a word ("market" for Supermarket Pingo), tools that take a place reference change nothing and list the place, also when a note says "market". Its full name, or "note: market", goes on. "first aid" still reaches a note that says it, though "aid" is inside Adelaide. Kind words ("bus", "car") are left out of this rule, as are `edit_flight` and `add_journal`, whose `place` still matches any substring.

Only when nothing matches as written, place names are compared without the accents of Latin and Greek letters, apostrophes, dashes and periods ("pho" for Phở, "7eleven" for 7-Eleven), and more than one fit is ambiguous. Marks of other scripts are kept. Carriers and airports of bookings are still compared as written.

"one", "item", "place", "thing", "stop" and "entry" name nothing by themselves, with or without an order or a day, unless a place is called just that, with or without "the" ("the last stop" finds Last Stop).

Assumption to confirm: the not-found reply for an unknown place advises reading the trip's names, on the guess that the usual cause is another spelling and not a place that was never added.

## ShareDB versions (sharedb 9.0.0 client, `lib/client/doc.js`)

The client now follows it for remote ops: below our version is a redelivery (ignored), above it is a gap. Upstream fetches the missed ops; we have never seen Wanderlog answer a fetch, so we drop the trip and subscribe afresh on a new socket, on the next use and never during a `submitOp` call (no op is pending during a rate-limit wait, so the hold is on the whole call). An op frame with an empty `op` still takes a version; one with no `op` at all (create, delete) marks the copy stale.

The snapshot and version are taken from the `s` frame as it is read, not after `await subscribe()`: an edit in the same packet would otherwise be checked against the old version and lost for good. Tests that deliver an op only once `subscribe()` has resolved cannot see this; the fake's `editBehindNextSubscribe` and `editBeforeNextAck` send frames in one packet, and `tests/unit/e2e/random.test.ts` mixes them with other faults.

A write that needs a new snapshot tries twice to read it; if both fail, the error says that later steps of the same call may not have been made.

Our own op is applied to the cache as sent only if the ack's `v` is the version it was written for and nothing else had arrived; otherwise the trip is fetched afresh (upstream transforms its in-flight op instead; a new snapshot needs no json0 transform in `src` and no assumption that Wanderlog transforms as we would). A rate-limited op is resent at the version it was written for, so that the server moves it past edits made during the backoff.

Not confirmed live: that Wanderlog's ack `v` for a transformed op is the version it was applied at (the protocol test checks one case), and that missed ops always precede the ack (if not, we see a gap and refetch).

## Lagging reads (live runs on 3a302c5, 2026-12-23)

Run 51416324310 failed and runs 51417007490, 51417659301 and 51418299806 of the same commit passed: 1 run in 4. The two failures, in a suite that had also passed earlier that day: a REST read straight after an acked `add_expense` did not show the expense (it was there later), and an `add_place` op was refused with `ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT` for a version Wanderlog's own frames had given us. Inferred, not proven: Wanderlog sometimes reads the document from a copy that is behind what it has acked. A second possible cause for the refusal: an earlier write that Wanderlog acked and then lost (seen before, see above), which would leave our version ahead of the server's for good. Then the retry is refused too, the cached trip is dropped, and the next read starts from the server's version. The client cannot run ahead on its own: the version comes only from the `s` frame, our own ack and a remote op at exactly our version.

So a read, REST or snapshot, may be behind an ack. The client remembers the highest version it has heard of for each trip, asks again (after 250 and 750 ms) for an older snapshot, and uses it with a line on stderr if nothing newer comes.

A refusal as "newer" is retried once after 750 ms at the same version and under the same `src` and `seq`, as is a rate-limited send. Stock ShareDB (`lib/submit-request.js`) refuses this way before applying anything, and acks a repeated `(src, seq)` for the version it first took without applying it again. Neither is proven of Wanderlog, which has reported a conflict for an op it had applied.

The live tests' REST checks read again for a few seconds (`tests/support/read-back.ts`) and print `read-back ok: N tries` or `read-back never matched` for each, so the lag can be counted from the run logs. A write that never lands still fails.

## Write verification (`src/tools/write-check.ts`, built 2026-12-23)

Decided 2026-12-22: check after each write; retry only what is confirmed missing, with the same block ids, a bounded number of times; say plainly when nothing can be confirmed; never "repair" content we did not write.

What proves what:

- **The op log** (`{a:"f", c, d, v}` on the open socket), after every acked write: it says who wrote each version. Exactly one entry, ours, means nobody else wrote and we are done: one `op` frame and one `f` frame, and no new snapshot. It does not show that the stored snapshot has the change.
- **The snapshot** (a new subscription), when the log is unreadable or shows anything else, and after any sign of trouble: an ack at another version than written for, a rejection, a timeout or a closed socket. `src/ot/verify.ts` judges only what our ops meant to change, matching items by id, so other editors' changes are not failures. The ops a fetch returns are applied like any others, so they bring an old snapshot up to date.
- **A log** is readable when every entry has `src` and `seq` and no version is missing up to the snapshot's. One with a gap cannot say that something did not happen, such as a later removal.
- **A copy older than the trip is known to be** (by the ack, the log or anything heard before) settles nothing, either way: an old copy lacks what was added and also what was removed from it. It is asked for again, and if it stays old the answer is "could not confirm". Without an ack, a change that is not there is looked for twice, 750 ms apart.
- A missing write is sent once more only on the word of a readable log, and only if what it relies on is unchanged (`reanchorOps`). Without a log, a copy behind its own writes looks like a lost write, so the answer is "could not confirm". The resend keeps the first `src` and `seq`, so the server drops it if the edit is there after all; once the log shows the edit was taken and the trip lacks it, it goes as a new one, or it would only be acked again.
- A socket found closing when a first send is about to go out is replaced, once, as nothing went out on it. A throttled read of the trip is tried again after 2 s.
- A connection lost while waiting to retry counts as an unknown outcome. One lost between the steps of a call is replaced, and the next step, not yet sent, is written for the trip as it then reads.
- "Wanderlog did not save this change" is said only when nothing went out, or after an ack whose version the copy without it has reached. A send never acked ends as done or "could not confirm". A rejection is Wanderlog's own word and is passed on, always with advice to look before trying again.
- **A throttled fetch** (code 4001) is asked again after 2 and 4 s. If it is still throttled after a clean ack, the ack is trusted: throttling never fails a write or sends it twice.
- **One fetch unanswered on an open socket** (a timeout, a refusal, an answer of another kind) stops the asking for 5 minutes, for the whole process; each write in between reads a new snapshot instead. After a timeout, or a frame that fails everything while a fetch waits, the socket is dropped, so that a late answer cannot pass for a later fetch's. A closed socket counts for nothing: should a server ever close on every `f`, each write would ask twice and use two sockets.

**What the check does not say** (`src/tools/added.ts`, 2026-12-25): that a change which is "unclear" is in the trip. A day or list removed just as something is added to it leaves nothing to compare, so the check passed and the tool said "Added". Every add tool now sends its inserts through `Added`, which looks for them in the trip as it then is, at no extra request, and names the day or list that went. A new item moved elsewhere counts as added (`verifyOps` calls it "unclear", never "missing", so it is not sent again) and the reply says where it is. A new item removed by itself stays "could not confirm", as the service also loses writes, unless it is inside something that passed the check (a new booking section, or a checklist that moved), where the reply says it is not there. New checklist items and a new booking's block are followed by their own ids, and `add_place` compares the finished block's note and times with what it wrote, naming what was not saved. Confirmed live (run 51842957743): an add to a day or list removed just before it arrives is acknowledged and dropped, as the fake does from json0's transform, and the tool says "not added".

Two costs of this, accepted on 2026-12-25:

- An acked write whose log is unreadable can come back as "could not confirm", when the snapshot read in its place is behind.
- A fetch still throttled after the retries: following a clean ack the ack is trusted, so a write lost from the trip among other editors' changes would go unnoticed that once; after a lost ack, a change that is not there gets "could not confirm" and is not sent again.

### What Wanderlog does (live probe, 2026-12-25, run 51765046563, main 21e251e, all passed)

`tests/integration/probe.test.ts`, run with the `probe` input of the Live tests workflow.

- (a) `f` was answered after 91 ms and the socket kept working.
- (b) Log entries carry `src`, `seq` and `v`, starting at the version asked for.
- (c) A repeat of one `(src, seq)` at the same version was acked at that version and stored once (one sample).
- (d) The ack's `v` is the version the op was applied at, and the log agrees.
- (e) Missed ops arrive before the ack, also on a socket that never subscribed; none came after it.
- (f) 20 writes. The log on the writer's own socket right after the ack answered 20 of 20 times (median 81 ms, at most 444), with our entry there and the only one 20 of 20 times. REST reads, new subscribes and the log were behind 0 of 16 times each. At the end 20 notes were there once, 0 missing, 0 doubled. No fetch was refused or unanswered.
- There were 3 rate limits (code 4001) in the whole probe.

So on these points it behaves like standard ShareDB (read in sharedb 9.0.0, `lib/agent.js`), and the op log is good evidence. The lag seen once on 2026-12-23 (above) stays possible, but rare.

Not caught:

- A write lost from, or doubled in, the stored snapshot while the log looks right and nobody else is writing (an `it.fails` test). Only reading the whole trip after every write would catch it.
- A snapshot and log that are both behind by more than the retries, after a lost ack, should the server ever not drop a repeated `(src, seq)`: the edit would be sent again and stored twice.
- A rejected edit that did apply, while the copy stays behind without anything showing it: reported as rejected, with advice to look first.

Cost: a clean write sends two frames (`op`, `f`), up to four if the fetch is throttled. When the trip has to be read, each look adds a new socket (`hs`, `s`) and one more `f`. The probe met rate limits, so the second frame may make them come sooner.

## Bugs exposed by the offline e2e tests (marked `it.fails`)

4. tools/add-place.ts:199-241 a refusal or a lost write between ops leaves a half-written place; the error says only part was saved
5. add-expense.ts, add-journal.ts, edit-journal.ts: a trip with no budget or journal is refused until one is seen live (may not occur)
   Still unknown live: the rate-limit frame.

## Where the code breaks its own invariants (found while writing AGENTS.md)

- ot/apply.ts:28 errors expose internal ShareDB paths.
- rest.ts has no `payload` key, unlike the documented envelope: decide which is right from live responses.
- Cosmetic: "1 days" (tools/create-trip.ts).
- Raw IDs/paths reach the LLM: ShareDB paths (ot/apply.ts pathInvalid), place_id in "Place '…' not found" (rest.ts getPlaceDetails).
- Bare `{code}` frames fail all pending ops without checking seq (invariant 10).
- probe.mjs sends WANDERLOG_COOKIE unnormalized (no connect.sid= prefix for the .env.example form).

## Bugs found while covering core logic (marked `it.fails`)

- rich-text.ts `markdownToDelta`: a typed `_…_` around a bare URL containing `_(` closes inside the URL (our own output uses `*` there)

## Bookings no reference can reach

- Two bookings that differ only in what a reference cannot say (confirmation number, travellers, notes, a time a `... on <date>` cannot carry), with the same name or route and no date or time to order them. The tools change nothing and say to use wanderlog.com. Entries identical but for their id are not affected: an ordinal picks one as filed. If an expense is linked to one of them, the candidate list says which, so the user chooses.
- Removing a booking does not touch a budget expense linked to it. `wanderlog_remove_place` deletes only the block, so the expense stays with a `blockId` that points to nothing, and the reply does not say so. Whether wanderlog.com would have removed it too has not been checked.

## HTTP mode

Single-user mode (`WANDERLOG_ACCESS_KEY` set; `src/access-key.ts`) is the one meant to be hosted:

- The key is checked in front of Express, so a refused request has its body unread and reaches neither Wanderlog nor MCP. With OAuth off there is no `WWW-Authenticate`: Claude starts OAuth from a 401 with one, and without one probes `/.well-known/`, which is 404 ([Claude's docs](https://claude.com/docs/connectors/building/authentication)).
- Over 20 wrong keys a minute get 429 whoever sends them: Claude's requests share addresses, and the right key is never limited.
- `GET /mcp` with the key is 405, as the server never writes to such a stream.
- One context for the whole process, as under stdio. Measured 2026-12-29, before idle trips were let go (fake Wanderlog; 30 trips of 134 places, 600 calls, 8 at once): the image on Node 24 capped at 256 MB peaked at 162 MB RSS (idle 87 MB); Node 22 with no cap, 245 MB. `fly.toml` has 512 MB, for room to spare.
- A WebSocket is pinged every 30 s and terminated if nothing arrived since the ping before; until a pong has ever been seen, only after 20 silent pings (10 minutes). A trip unused for 10 minutes is dropped. Not confirmed live: whether Wanderlog answers pings (probe (j) in `probe.test.ts` prints it).
- Not confirmed live: whether claude.ai sends an `Origin` (`fly.toml` allows `https://claude.ai` and `https://claude.com`), and whether Wanderlog treats requests from Fly's addresses like those from home.

OAuth (`src/oauth.ts`, for ChatGPT, which takes no static key; built 2026-12-31, **not yet tried with ChatGPT or claude.ai**). On when `WANDERLOG_PUBLIC_URL` or Fly's `FLY_APP_NAME` gives the address, never the `Host` header. Own code: the SDK's `mcpAuthRouter` is frozen as legacy in SDK v2, and this needs no database or dependency.

- Everything issued is HMAC-signed with a key derived (HKDF, one per kind) from the access key. Trade-offs of keeping no state: no single token can be revoked (only all, by changing the access key); a used refresh token stays valid until it expires, so refreshes may overlap and survive a deploy; used codes are remembered in memory only, so one could be used again within its 2 minutes after a restart (it still needs the PKCE verifier). One machine is assumed.
- Redirects: only ChatGPT's and Claude's callbacks and loopback (`http://localhost` or `127.0.0.1`), matched exactly, port included. A client that keeps its client id but changes its loopback port has to register again.
- The sign-in page sets no CSP `form-action`, which browsers also apply to the redirect after the form.
- Consent phishing is the remaining risk: someone could send the owner a sign-in link started from their own ChatGPT. It leads only to ChatGPT or Claude, whose own `state` check has to refuse it.
- A missing token or an old access token is not counted as a wrong key, so discovery and refresh never meet 429.
- `fly.toml` allows the `Origin` `https://chatgpt.com`; whether ChatGPT sends one is not known.

Releases deploy themselves (`deploy` in `release.yml`, `scripts/fly-deploy.mjs`; built 2026-12-30; the workflow has not yet run on GitHub):

- Tested against a fake flyctl. Tried on the live app: the `image_ref` fields of `machine list --json`; `deploy --ha=false --remote-only --image registry/repository@sha256:... --config fly.json` with the saved `config show` output (machine healthy, secrets kept); and the smoke test by `machine exec ... --json` (9,984 characters, 20 s; all checks but `get-guide` passed, which hit the null guide header then).
- Of the smoke checks, only the wrong key, the version and the tool list can roll back (the OAuth sign-in cannot). A tool that crashes only fails the job: malformed Wanderlog data gives the same `Unexpected error:`.
- A rollback puts back the image and the config, not secrets changed since.
- Cancelling the run by hand, or a lost runner, stops a deploy with no rollback.
- GitHub keeps one job waiting per concurrency group: a third deploy queued at once cancels the waiting one.

Without the key (one login per request), still open before that mode is hosted:

- It binds every interface unless `HOST` says otherwise, and takes any `Host` unless `WANDERLOG_ALLOWED_HOSTS` names them.
- A cookie is accepted as `?token=`, which proxies and access logs record, and which the MCP spec and Claude's docs forbid. Removing it would break 0.4.0's clients. Single-user mode never reads it.
- No limit on failed logins per client: each new cookie costs one request to Wanderlog. A limit needs to know which proxy header to trust.
- No limit on requests or open GET streams per session. The server never writes to such a stream, so it could answer 405.
- Sessions: 3 per user and 100 in all, both guesses. A client that sends a fourth cookie value while three of the same user are mid-call gets 503 with `Retry-After: 5`.
- Only a POST holds its session: a GET stream may stay open for ever and the server never writes to it.

## Refusals, 2026-12-23

- Not confirmed live: which of these replies carry `success`: `POST /api/tripPlans`, `DELETE /api/tripPlans/{key}`, `POST /api/sessionStore`, `POST /api/placePhotos/{id}`, `POST /api/lodging/searchLodgings`, and the autocomplete, place details, geo and guides `GET`s. One without the field is taken as accepted.
- Not confirmed live: how any endpoint but the trip list and trip read refuses.
- Not confirmed live: whether Wanderlog's REST API ever answers 429 or 503, with or without `Retry-After`, and whether a write turned away with 429 took effect.

## First live run on GitHub, 2026-12-22 (run 51191414822): 62 passed, 6 failed. Cookie and account guard work.

- CONFIRMED LIVE: a transformed rich-text op reaches the other client as {ops:[...]}. Read every rich-text value or payload through `deltaOps` (src/rich-text.ts).
- Unknown, confirm live: whether a trip can lack `itinerary.budget` or `journal` (allowed by `types.ts`, never seen) and what Wanderlog then creates. Until seen, add_expense, add_journal and edit_journal's summary refuse such a trip rather than write a guessed object (`appendOp`).
- ASSUMED, confirm live: a stored field can also be a bare array of ops (not seen by us). A rich-text op on one leaves `{ops}` behind (the reference type does), so our writes replace such a field whole (`od`/`oi`), keeping it an array; that write does not merge with a concurrent one.
- Live differs from the fake: bad cookie -> 200 (not 401); unknown trip -> 200 (not 404); new trip has TWO default lists (second heading ""); placeCount changes after add_place (server-side).
- Suspected: the second default list is treated as a deletable custom list.

## Second live run, 2026-12-22 (run 51193804494): 69 passed, 2 failed.

- CONFIRMED: a refused session or unknown trip is HTTP 200 {success:false, error}. GET /api/user with a bad cookie is 200 {success:true, user:null}. `RestClient` checks for this (2026-12-23); no refused delete has been observed.
- CONFIRMED: placeCount goes stale in our cache after add_place (server 1, cache 0).
- The WebSocket ACCEPTS a made-up cookie at upgrade (no 401). A subscribe to our own throwaway trip then returned the whole document, so for that trip the key alone was enough to read it. Treat trip keys as secrets.
- `hs` sent before `init`: answered in run 1, no answer in 10 s in run 2. Racy: treat as undefined, don't assert.
- move_place failure was test data ("Time Out Market"). New trip sections: Notes (textOnly), "Places to visit", "" (second default list), then days.
- Notes for the fixes: the wording of Wanderlog's refusal messages is unknown (masked in logs), so never match on it; recheck /api/user to tell an expired login from an unknown trip. A refused DELETE is assumed, not observed. Fixing placeCount means updating four e2e replies in tools.test.ts and editing.test.ts.

## Third live run, 2026-12-22 (run 51198557546): 69 passed, 1 failed, 1 expected failure

- "remove_journal deletes the stop" failed: the stop was still there when read back. It passed in the first two runs. Cause unknown; a lost write by the service or a stale read are candidates. Investigate with the write-verification work.

## Trip membership and leaving, 2026-12-23

- Observed live: `ownTripPlans` in `GET /api/tripPlans/home` includes trips the account only edits, so being listed there does not mean owning the trip. Compare the entry's `user.id`, or the trip's `userId`, with the signed-in user.
- Observed live: "Leave trip" sends the same `DELETE /api/tripPlans/{key}` as deleting a trip (from the site's code). Sent by a member who does not own the trip, it only removes them (seen twice): the trip and its other members stay intact. The one-off script that did this is in git history (`scripts/account-cleanup.mjs`).
- Strongly suggested by two runs: a signed-in `GET /api/tripPlans/{editKey}` by a non-member adds them back as an editor, as if they had opened an edit link, and its response still shows them absent. An account was gone right after leaving, then a member again seconds after one such read; leaving again without that read worked. We found no explicit join request in the site's code. So never read a trip to check that someone left it: check the account's trip lists.
- Likely consequence for this server: `wanderlog_get_trip` (and any tool that loads a trip) on someone else's edit key would join the user to their trip. Whether the ShareDB subscribe does the same as the REST read is untested. `get_trip` and the other tools that only load a trip still declare `readOnlyHint`, as they edit nothing.
- From the site's code, not yet observed live: a deleted trip stays recoverable for a limited time, so `delete_trip` promises neither permanence nor recovery.
- Observed live: a trip can be read with its key alone, without signing in, and each such read raises `viewCount`.

## Found while applying the strictest lint set (behaviour left as it was)

- `types.ts` says every section has `blocks` and `heading`. The trip formatter and `update_trip_dates` tolerate their absence; section and block lookups (tools/shared.ts, resolvers/) would throw a TypeError. Unknown whether Wanderlog ever omits them.

## Bugs found while covering shared code, places and notes tools (marked `it.fails`)

- Test follow-up: move the hand-made `AppContext`s in tests/unit onto tests/support/tool-context.ts, add-checklist.test.ts first (its `applyLocalOp` does nothing)

## Bugs found while covering bookings, budget and journal tools (marked `it.fails`)

## Bugs found while covering search, section and ordering tools (marked `it.fails`)

## Tool results stay text, without structuredContent (decided 2026-12-25)

No tool declares an `outputSchema`; search_hotels and search_guides answer in plain text. Why:

- With an `outputSchema`, every successful result must carry matching `structuredContent`, which server and client validate. Wanderlog's replies are unchecked, so a strict schema could turn a read that works today into an error.
- The spec (2025-11-25) says the same JSON should also be returned as text, and the schemas join the tool list, so this costs size twice over.
- User reports say Claude Code sends the model the `structuredContent` instead of the text (anthropics/claude-code#103809, closed without a maintainer's answer). A third-party report (blockscout/mcp-server#324) says Claude Desktop chat reads only `content`. We found no official statement either way.
- Nothing consumes the results as data today.

Revisit if a program or an MCP Apps view needs them: search_hotels and search_guides first (`findHotels` and `findGuides` already return the data), then list_trips, search_places, list_expenses and list_journal. Write tools and get_trip would gain little.

## Read-only replies, 2026-12-31

Seen in replies of the hosted server: guides without dates headed `null → null`; both price sorts in one unsorted order; any `price_range` giving nothing; `property_name` ignored yet called applied; 4.3 and 8.7 both "rated"; relative `/hotels/details/...` links; concise hotel replies of 41,000 to 55,000 characters; "South Lake Tahoe" resolved to "Lake Tahoe (California)"; generic words finding no places.

From the website's public bundles (build 7795a520), before the probes below ran:

- Lodging search body: `priceRange` is `{minPrice, maxPrice}` (we sent `[min, max]`), the sorts are `lowestToHighest`, `ratings`, `numOfRatings` (no descending and no deals), `hotelOrVacationRental` is `hotel`, `vacationRental` or `both`, amenity values are `airportShuttle`, `airConditioning`, `freeWifi`, `freeParking`, `freeBreakfast`, `kidFriendly`, `petFriendly`, `pool`, `bar`, `fitnessCenter`, `wheelchairAccess`, accommodation types `entirePlace`, `privateRoom`, `sharedRoom`.
- Score scales by `rating.source`: google, tripadvisor, yelp, expedia, hotelsCom, vrbo, airbnb out of 5; kayak and wanderlog out of 10. `lodging.wanderlogRating` (out of 10) is shown in preference, and the guest-rating filter is out of 10.
- Prices: `priceRate.amount` is per `frequency` (`nightly` or `monthly`); `total` is `{amount, currencyCode}` for the stay, with `isTotalBeforeTaxes`. A rate without `frequency` is printed with no basis; `amount` is then probably nightly, as the site's price band and derived rates are.
- Text place search: `GET /api/placesAPI/searchPlaces?request={query, latitude, longitude, radiusMeters}`, results with `placeId`, `name`, `latitude`, `longitude`.

Settled by live probe (h), 2026-12-31: with the account set to THB, a band of 1238 to 4321 returned 360 offers, 335 (93%) inside it. So Wanderlog reads `priceRange` in the account's currency and still lets about 7% stray (why is not known; this server filters them out). The guard fired above 5% outside, so nearly every banded search was made twice (35 s in the live test). It now needs more than half outside, or an empty or unpriced reply: a band read in a far-off currency would have nearly all outside. One read in a near-equal currency would pass, but the probe rules that out for THB.

`ratings` sorts by score out of 10, then review count, with offers of fewer than 20 reviews (the site's "Few reviews", module 44657 of bundle `3820.main`), an unknown number or no score after the others. A later poll that fails (network, 429, 5xx, unreadable reply) keeps the offers already found, as an unfinished search; the search that tells the account's currency does not.

Observed live by probes (h) and (i), 2026-12-31, one destination and one test account:

- 577 offers; `frequency` always `nightly`; `total` = `amount` x nights. Kayak scores out of 10, Google and Expedia out of 5; no `wanderlogRating` above 0.
- `lowestToHighest`: 391 prices, none out of order. `{minPrice, maxPrice}` is honoured (555 offers). `propertyName` is ignored.
- **The search is capped**: class 2 alone gave 358 offers, 57 of them not among the 577; class 5 gave 200, 25 not among them.
- With 2 rooms the nightly `amount` halves (median 0.47) and the `total` stays (0.91): `amount` is per room per night, `total` is for all rooms.
- `searchPlaces`: 20 places with `placeId`, name, latitude and longitude, categories, `numRatings`, rating, address.

So `search_hotels` sends the price band, hotel class and low-to-high price sort to Wanderlog, and still filters (price band, guest rating, property name, hotel class) and sorts itself. High-to-low asks in `ratings` order, so that a cap does not leave only the cheapest. The band is left out of the search that tells the account's currency, and sent in one after. Wanderlog reads the band in the account's currency (below), but a banded reply is still checked in its own: if no priced offer is inside the band, or more than half are outside, the search is made again without it. Offers of an unbanded search already in hand in that currency are merged in by lodging id, and where the second search fails, what the first found is given as unfinished. Counts are given as offers Wanderlog sent. The other filters are passed on, and the reply says they were not checked. A monthly rate is compared as total / nights / rooms, and not at all without a total. A total not flagged `isTotalBeforeTaxes` is not claimed either way: one line per reply says taxes are not stated.

Open:

- Why a banded reply holds offers outside the band. Whether an empty one could be told from an empty band more cheaply: not without the unbanded search, which the price buckets of a reply with no match come from.
- How large the cap is, and how Wanderlog chooses what it sends.
- Whether Wanderlog applies the filters passed on, and whether the offers' amenity names (the reply's filter list) are the values the amenity filter takes.
- `search_places` puts a query to the text search first when the words before "near", "in" or "around" are kind words (`KINDS`) and "best", "cheap" or the like; "near the hotel" is not resolved to the trip's hotel.

## Names and references (2026-12-31)

- `add_place` takes completion's first result, but asks when a name typed without accents fits it and also one spelled with them ("Pho 24", "Phở Thìn"). Where completion finds nothing it tries the text search, and adds only the one result called just what was asked (accents, case and a leading article aside); otherwise it lists up to eight and changes nothing.
- A leading "the" is passed over when no name has it, except before a kind word ("the car" is not the Car Museum).
- "only inside" advice offers "note: …" or "checklist: …" where one says the word and the tool takes it.
- In `add_checklist`'s `existing`, a leading space means the start of a word, as in `remove_note`. The move tools already match from a word start.
- `edit_flight`'s `flight` takes a route by city ("Newark to Lisbon"), as other tools do. `add_flight` and `edit_flight` take airports as IATA codes only.

## Writes queued on a silent trip (2026-12-31)

Writes to one trip run in turn, so their waits add up: on a trip that does not answer, four parallel writes failed at 20, 40, 60 and 80 s, and one was still sent after a client that waits 60 s had given up (reproduced with stubs). Each call's REST pre-check comes on top of the subscribe's waits. Now a call that was already queued when the connection timed out (handshake, subscribe or REST time limit) gets that failure at once; after a quick failure each queued call tries for itself, and nothing is sent for a request cancelled before its first send. A sent op is never resent for either reason.

## search_hotels and the currency preference (2026-12-25)

A hotel search's prices come in the account's saved currency preference, which `POST /api/sessionStore {key: "currencyPreference"}` sets and no known request reads. Confirmed live by probe (g), run 51866768981. So when `currency` is passed, `search_hotels` first searches without setting anything, reading to the end of the search (no price band is sent in it, see above):

- No offers at all: that is the result, and nothing is changed.
- At least two offers show prices, all in the wanted currency: nothing is changed, and that search is the result.
- At least two, all in one other currency: the preference is switched, the search made, and the old one set back, also after a failure or a cancelled call. The way back is tried three times (3 s each, 0.5 s and 1 s apart).
- Otherwise (fewer than two priced offers, several currencies, or a search that never finished): the old one can't be told, so it stays changed, and the reply says so, naming the currency an unfinished search showed. Filters that match one offer end up here.

The reply also says when the switch went unanswered (it may still take effect, even after the old one was set back), when setting back failed ("is now" only if every try was refused, else "may still be"), and when the final prices are not all in the wanted currency.

Time: MCP clients give up after 60 s by default (the SDK's `DEFAULT_REQUEST_TIMEOUT_MSEC`). The whole call stops searching at 40 s (a result's search returns the pages it has, as unfinished; the search for the old currency fails, with nothing changed); a switch sent just before may take 5 s more and setting back 10.5 s, 55.5 s at most. The one thing outside this is the sign-in check after a refused preference call. Searches that may switch take turns within a process, and the wait counts towards the 40 s; searches without `currency` run together.

What is left open:

- Another program or the website using the account during a switch sees the temporary currency. With two processes (two MCP clients, say) the wrong currency can stay for good: the second reads the first one's temporary value as the old one and sets it back last.
- A server killed during a switch leaves it (shutdown waits 10 s for the call).
- An account that never chose a currency may have one saved after the way back.
- Not confirmed live: whether the website shows the preference. The switch and the way back are checked live by `tests/integration/search-hotels.integration.test.ts`, only with the probe input; not yet run.

A lodging search can fail for a moment: run 51842957743 got one 502 from `POST /api/lodging/searchLodgings`, and a rerun passed. The POST only reads, so it is sent once more after a 502, 503 or 504 (after 1 s, or a `Retry-After` of up to 10 s), both sends and the wait within its 45 s. `RestClient` never resends the currency POST itself; only `search_hotels` repeats it, to set the old value back.

## View keys, confirmed live (run 51866768981)

A new trip's view key is view-only for a signed-out stranger: the trip could be read by it over REST, a write sent with it over the socket was not acknowledged, and the same write sent with the edit key was. The view-key socket was given no trip at all, so its write came from a socket that never subscribed; what a subscribed one could write was therefore not tried. Not covered: what the view key allows someone signed in to another account.

## What a delete can say it took (2026-12-26)

`delete_section` and `update_trip_dates` report what someone else put into the list or day just before the delete landed, from the op log read after it (tested offline only). They cannot report an edit that arrives after the delete: ShareDB transforms it to nothing, so the log does not say where it was going. Nor anything when the log cannot be read, or lacks versions.

## `npm audit signatures` on npm 10 (2026-12-26)

The Node 22 job of the v0.4.0 release checks (npm 10.9.9) failed three times out of three, from 11:01 UTC, with `EMISSINGSIGNATUREKEY @oxc-resolver/binding-linux-x64-gnu@11.25.0 has attestations but no corresponding public key(s) can be found`. The same job had passed at 10:46, and Node 24 and 26 (npm 11.21.3) verified the same 477 packages from the same lock file meanwhile. npm/cli issue 10300 (open) reports this error; users there suspect incomplete attestation responses cached by the registry's CDN, which is not confirmed. So CI runs the check on npm 11 and newer only. npm 11 passes a response that lacks npm's publish attestation, which npm 10 refuses; it still verifies the registry signature and every attestation it does receive.
