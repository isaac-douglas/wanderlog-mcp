# Findings

Known bugs, gaps and observed Wanderlog behaviour. Read this before fixing a bug or closing a gap; add what you learn in the same change, and delete an entry once its fix has landed. Correct an entry in place when you learn better. `#n` numbers refer to the maintainer's private gaps log, not GitHub issues. Line numbers date from 2026-12-22 and drift.

## Order of work

1. Strictest lint set (typescript-eslint `strictTypeChecked` + `stylisticTypeChecked`) and extra compiler checks: done for all TypeScript and JavaScript files.
2. `src/tools` to 100% coverage, lowering the mutation baseline: done, bar a few unreached fallbacks.
3. Fixes: duplicate and conflicting ops, `{ops}` rich text and write verification are done; the rest is next, after the live fetch test (see "Write verification").
4. Remaining gaps (#2-#4, #8, #9, #11, #12, #14).
5. MCP: `structuredContent`, then SDK v2 last.

## Live diagnosis, 2026-12-22, baseline 2e7fb99

Observed on a throwaway trip; causes are inferred. Paths are under src/.

Fixed on baseline: #6 (add/edit flight; shows "? (KBV)"), #7, #16, #19, #20. Not reproduced: #10 (10/10 cold reads, 1.0-1.9 s; one cold annotate took 10 s), #18.

Still open:

- #2 exact renamed heading works; hyphen for en dash "not found"; default/"Places to visit" adds silently go to the other, untitled list (tools/shared.ts:176,306)
- #3 notes and checklists can't move: "No itinerary block matching" (resolvers/place-ref.ts:202)
- #4 no position parameter on add_note/add_place
- edit_note cannot remove formatting or a link: plain new_text keeps what is there. A note or a place annotation can be rewritten whole (remove_note + add_note; annotate_place); a checklist item cannot, by any tool
- edit_note line breaks all end like the first changed line, so replacing across a list of mixed kinds (bulleted, then numbered) gives later new lines the first kind (rich-text.ts `replaceInDelta`)
- edit_note around a bare URL, not chased (rich-text.ts `replaceInDelta`): text typed against the front of a URL leaves it linked unless `old_text` includes the URL; text outside `old_text` glued to the end of an edited URL does not join its link; text added right after a URL that `old_text` does not include stays plain even where it extends the address, while text that `new_text` glues onto a quoted URL joins its link; only `http(s)` text linked to itself (or to itself plus "/") follows an edit, any other link is treated as a label; a URL typed against the text before it (`📍https://…`) loses its link if `old_text` includes it and changes reach past both sides of it (or `old_text` also ends partway through a later URL), because one span is retyped
- #8 no custom places
- #9 lists OK; no way to write a section's own note
- #11 concise cuts notes and shows 5 checklist items (formatters/trip-summary.ts:199,223,250); detailed is complete
- #12 tick/edit OK; no add/remove item
- #14 add_place notes stored "n\n\n" (tools/add-place.ts:217)

Serious:

1. The live service itself can lose acked writes, or store a rejected one, on simultaneous commits. Every write is now checked (see "Write verification"), within the limits listed there. (A note seen twice and every later write then failing was our own cache; fixed.)

Minor: renaming "Places to visit" fails as a "system section" (update-section.ts:67); "Notes" counts as a custom list when reordering.
Not tested: website UI edits, rate limiting, socket drop mid-write.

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

- **The op log** (`{a:"f", c, d, v}` on the open socket), after every acked write: it says who wrote each version. Exactly one entry, ours, means nobody else wrote and we are done. It does not show that the stored snapshot has the change.
- **The snapshot** (a new subscription), after any sign of trouble: an ack at another version than written for, more than our entry in the log, a rejection, a timeout or a closed socket. `src/ot/verify.ts` judges only what our ops meant to change, matching items by id, so other editors' changes are not failures. The ops a fetch returns are applied like any others, so they bring an old snapshot up to date.
- **A copy older than the trip is known to be** (by the ack, the log or anything heard before) settles nothing, either way: an old copy lacks what was added and also what was removed from it. It is asked for again, and if it stays old the answer is "could not confirm". Without an ack, a change that is not there is looked for twice, 750 ms apart.
- A missing write is sent once more only on the word of a readable log, and only if what it relies on is unchanged (`reanchorOps`). Without a log, a copy behind its own writes looks like a lost write, so the answer is "could not confirm". The resend keeps the first `src` and `seq`, so a ShareDB server drops it if the edit is there after all; once the log shows the edit was taken and the trip lacks it, it goes as a new one, or it would only be acked again.
- A connection lost while waiting to retry counts as an unknown outcome.
- "Wanderlog did not save this change" is said only after an ack, whose version the copy without it has reached. A send never acked ends as done or "could not confirm". A rejection is Wanderlog's own word and is passed on, with advice to look first when the log cannot be read or others' changes stand in the way of a retry.

In sharedb 9.0.0 (`lib/agent.js`, read, not observed live) a fetch with `v` is answered by one `op` frame for each op since `v` (ours included) and then `{a:"f", c, d}`; without `v` by `{a:"f", c, d, data:{v, data}}`; a failure by the request echoed with `error`.

**Whether Wanderlog answers it is unknown.** `tests/integration/protocol.test.ts` records it, with timings, when the Live tests workflow runs. Until it does answer, writes are checked against the snapshot only after signs of trouble: the client waits 3 s for an answer on each of the first three writes and then stops asking, and an unanswered fetch never fails a write. Also unknown live: whether the server drops a resent `(src, seq)`, and whether every log entry carries them.

Not caught:

- A write lost from, or doubled in, the stored snapshot while the log looks right and nobody else is writing (an `it.fails` test). Fetching without `v` after every write would catch it and costs the whole trip each time: decide once the live test shows the price.
- A snapshot and log that are both behind by more than the retries, after a lost ack, on a server that does not drop a repeated `(src, seq)`: the edit would be sent again and stored twice.
- A rejected edit that did apply, while the copy stays behind without anything showing it: reported as rejected (with advice to look first where the log cannot be read).

Cost, measured against the fake on one machine: one more round trip for each write. Each write now sends two frames, so live rate limiting (never measured) may come sooner.

## Bugs exposed by the offline e2e tests (marked `it.fails`)

4. tools/add-place.ts:199-241 a refusal between ops leaves a half-written place (a cut connection is now recovered; the error says only part was saved)
5. tools/add-place.ts:206 extra newline in note
6. add-expense.ts:140, add-journal.ts:168, edit-journal.ts:90,175 fail if budget/journal absent (may not occur live)
7. add-hotel.ts:51 accepts 2026-02-30
8. add-expense.ts:99, annotate-place.ts:100 ambiguous reply lacks isError
   Still unknown live: the rate-limit frame.

## Where the code breaks its own invariants (found while writing AGENTS.md)

- ot/apply.ts:28 errors expose internal ShareDB paths.
- rest.ts has no `payload` key, unlike the documented envelope: decide which is right from live responses.
- Cosmetic: "1 items", "1 days".
- Raw IDs/paths reach the LLM: `block #<id>` (annotate-place.ts:89,103), ShareDB paths (ot/apply.ts pathInvalid), place_id in "Place '…' not found" (rest.ts getPlaceDetails).
- Bare `{code}` frames fail all pending ops without checking seq (invariant 10).
- probe.mjs sends WANDERLOG_COOKIE unnormalized (no connect.sid= prefix for the .env.example form).

## Bugs found while covering core logic (marked `it.fails`)

- resolvers/day.ts:85 "Jan 1" on a Dec-Jan trip -> out of range
- resolvers/flight-ref.ts:83 undated flights sort first; :109 "0042" misses stored "0042"
- resolvers/place-ref.ts:256 "cafe on 2026-05-03" -> none; :112 "Stratford on Avon" -> none; :56 "Second Cup" -> none; :144 "last hotel" -> returns the first
- formatters/trip-summary.ts:196 "out null"; :145 blank-notes day shows bare header
- rich-text.ts:158 struck "~" becomes literal; :130 bold + bold-italic loses formatting; :138 italic "*" before "a" reads "***a"
- rich-text: `***a** b*` should be italic containing bold "a". Debatable: flight-ref "0042" (our tools store integers). Truncation may split an emoji.

## Bugs found while covering entry points (marked `it.fails`)

- stored note containing `retain` renders {insert: undefined}

## HTTP mode: decisions before it is hosted

- It binds every interface unless `HOST` says otherwise, and takes any `Host` unless `WANDERLOG_ALLOWED_HOSTS` names them.
- A cookie is accepted as `?token=`, which proxies and access logs record.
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
- tools/create-trip.ts: a geo with a state but no country is labelled "Town, State, null" (or "undefined").
- formatters/trip-summary.ts: a hotel with no check-out prints "null" (the "out null" bug above).

## Bugs found while covering shared code, places and notes tools (marked `it.fails`)

- tools/remove-place.ts:67 an ambiguous reply counts the candidates `resolvePlaceRef` kept (10 at most), not the matches
- tools/remove-place.ts:106 a place removed from the untitled list is reported as from "normal" (the section type), a name no tool accepts
- tools/shared.ts `findBlockTargetSection` and tools/add-place.ts: a section heading two lists share is reported as "not found" (add_note, add_place; add_checklist shares the code)
- tools/annotate-place.ts given only end_time or only start_time checks it against nothing, so it can save a backwards time range and report success
- Already listed under invariant 2, now with a test: annotate_place names a block that is not a place "block #<id>"
- Open question, no test: add_place and annotate_place save an end_time given alone but leave it out of the reply, and add_place's schema says end_time is "Only used with start_time"
- Test follow-up: move the hand-made `AppContext`s in tests/unit onto tests/support/tool-context.ts, add-checklist.test.ts first (its `applyLocalOp` does nothing)

## Bugs found while covering bookings, budget and journal tools (marked `it.fails`)

- tools/journal-shared.ts `findTripPlaces` matches by substring only: with "Castle" and "Castle Cafe" in a trip, `add_journal` can never pick "Castle" (it has no other filter)
- tools/edit-expense.ts `new_amount` / `new_currency` on an expense with no `amount` object fails: the op reaches into the missing object (hypothetical data, `types.ts` says it is optional)
- tools/edit-flight.ts a stored `depart` / `arrive` that is a string is spread into `{"0": …}` and written back, both by an edit that leaves it alone and by one that changes that endpoint (hypothetical data)
- tools/add-journal.ts, edit-journal.ts, add-expense.ts, edit-expense.ts accept impossible dates (2026-02-30), and the journal tools impossible times (99:99, 25:61); each reports success

## Bugs found while covering search, section and ordering tools (marked `it.fails`)

- tools/search-guides.ts `response_format` says `detailed` adds blurb, like_count and edited_at; concise replies already carry them (and url).
- Already listed above, now with a test: create_trip's "Town, State, null", and update_section calling an unheaded default list a "system section".
- tools/create-trip.ts: a create that returns no key is reported as success, "(0 days). Key: ".
- tools/search-hotels.ts `aggregateFacets`: an offer whose amount arrives as null is counted in all four price buckets, each with null bounds.
- A list with no heading is named by its type, "normal" (move_block replies, delete_section and update_section refusals), not "(untitled)".
- Already listed above, now with a test: "Notes" counts as a custom list in reorder_sections.
