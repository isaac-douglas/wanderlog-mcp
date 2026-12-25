# Findings

Known bugs, gaps and observed Wanderlog behaviour. Read this before fixing a bug or closing a gap; add what you learn in the same change, and delete an entry once its fix has landed. Correct an entry in place when you learn better. `#n` numbers refer to the maintainer's private gaps log, not GitHub issues. Line numbers date from 2026-12-22 and drift.

## Order of work

1. Strictest lint set (typescript-eslint `strictTypeChecked` + `stylisticTypeChecked`) and extra compiler checks: done for all TypeScript and JavaScript files.
2. `src/tools` to 100% coverage, lowering the mutation baseline: done, bar a few unreached fallbacks.
3. Fixes, in this order: duplicate and conflicting ops; write verification; the rest.
4. Remaining gaps (#2, #11).
5. MCP: `structuredContent`, then SDK v2 last.

## Live diagnosis, 2026-12-22, baseline 2e7fb99

Observed on a throwaway trip; causes are inferred. Paths are under src/.

Fixed on baseline: #6 (add/edit flight; shows "? (KBV)"), #7, #16, #19, #20. Not reproduced: #10 (10/10 cold reads, 1.0-1.9 s; one cold annotate took 10 s), #18.

Still open:

- #2 a trip whose default list was renamed has no "Places to visit": adds go to its untitled list, and the reply says "the (untitled) list". Two lists sharing a heading cannot be told apart by any tool
- search_hotels: a vendor deal whose amount is null counts as the cheapest (`pickPrimaryDeal`), and its null is what the offer shows
- edit_note cannot remove formatting or a link: plain new_text keeps what is there. A note or a place annotation can be rewritten whole (remove_note + add_note; annotate_place); a checklist item cannot, by any tool
- edit_note line breaks all end like the first changed line, so replacing across a list of mixed kinds (bulleted, then numbered) gives later new lines the first kind (rich-text.ts `replaceInDelta`)
- edit_note around a bare URL, not chased (rich-text.ts `replaceInDelta`): text typed against the front of a URL leaves it linked unless `old_text` includes the URL; text outside `old_text` glued to the end of an edited URL does not join its link; text added right after a URL that `old_text` does not include stays plain even where it extends the address, while text that `new_text` glues onto a quoted URL joins its link; only `http(s)` text linked to itself (or to itself plus "/") follows an edit, any other link is treated as a label; a URL typed against the text before it (`📍https://…`) loses its link if `old_text` includes it and changes reach past both sides of it (or `old_text` also ends partway through a later URL), because one span is retyped
- #11 concise cuts notes and shows 5 checklist items (formatters/trip-summary.ts:199,223,250); detailed is complete

Serious:

1. The live service itself can lose acked writes, or store a rejected one, on simultaneous commits. Verify after conflicts. (A note seen twice and every later write then failing was our own cache; fixed.)

Not tested: website UI edits, rate limiting, socket drop mid-write.

## From the website's code, 2026-12-25 (not yet observed live)

- A list's or day's own note is `section.text`, a Quill delta `{ops}` (path `["itinerary","sections",i,"text"]`), in Notes sections too. The site sends a rich-text op to an existing field and sets a missing one.
- Within a section the site moves a block with one `lm`. Across sections it sends `ld` of the old block and `li` of a copy with a new id and `previousIds: [old, ...]` (5 at most), and repoints the budget expenses that have that `blockId`. `move_block` keeps the id, so those links stay right.
- The site has no custom place. Maps and routes read `place.geometry.location` and `place.name` unguarded, so never write a place without them.

- `update_section` and `rename_day` write it (`note`). Confirm live: that a list and a day take both the set and the rich-text edit, and the website shows them.

- `add_place` takes `display_name`, which replaces only `place.name` of a real place. To confirm on a throwaway trip that it stays. In the website's code the itinerary, maps and journal read `place.name`; picking another location there replaces the whole `place`, name included, and its place card prefers the name it has for the `place_id`, so that card may show Google's. Nothing found rewrites a stored name by itself.

## Moving items

- json0 has no move between lists, so it is `ld` plus `li` of the block as read. If someone edits that very item at the same moment their change is lost, and if two clients move it at once it ends up in both places. Edits to everything else are safe (`tests/unit/e2e/random-moves.test.ts`).
- Assumed, confirm live: a booking cannot leave the Flights, Transit, Rental cars or Hotels list, and only notes and checklists go into Notes. `move_block` and `move_place` refuse both (a note or checklist among bookings may leave).
- When merged with fix/write-verify: the check for a second copy elsewhere must run even when `othersChanged` is set, or an item moved by two clients at once is reported as moved while it stands twice.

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

## Decided 2026-12-22: guard against Wanderlog's own flakiness (build in the fix phase)

- After each write, check it against a fresh read from Wanderlog, not our cache.
- After a conflict or rejection, drop the cache and refetch BEFORE deciding to retry: a rejected op may have been applied.
- Retry only if the edit is confirmed missing; match inserts by block id so a retry can't duplicate. Bounded attempts.
- If it can't be confirmed, say so plainly in the tool result; never report success.
- Never auto-revert or "repair" content we didn't write (could be another editor's change).
- Measure added latency before deciding whether to check every write or only after signs of concurrency.
- move_place, sort_day, reorder_places, reorder_sections, delete_section, update_trip_dates, add_place, annotate_place, remove_place, remove_note, remove_expense, remove_journal and edit_flight check only our local copy after a write, and a failed check keeps the cached trip (`submitOp` invalidates on a failed submit, not when the callback throws later). Cover both here. Suggested fix: `submitOp` invalidates whenever the callback throws after a successful submit.
- Test with the fake server's opt-in lost-ack / applied-but-rejected / stored-twice controls, then live.

Where this stands (2026-12-23): not built. In place beneath it: versions are tracked, a race around a write fetches a new snapshot, and a rejection drops the cache. Still open:

- A lost ack or timeout is reported as a plain failure ("WebSocket closed", "Submit op timeout") although the op may have landed, so a second attempt can duplicate it.
- After a race, the tools that check their write (move, sort, reorder, remove) now check the server's document, so another editor's change to the same list can make them report failure for a write that landed.
- Retrying needs the tool's ids to be chosen once: callbacks call `generateBlockId` on each run.
- Measured against the fake on one machine (200 runs, median / p95): write 0.2 / 0.4 ms, fresh ShareDB snapshot on a new socket 1.0 / 4.4 ms, REST read 0.6 / 2.0 ms. Localhost shows no network cost: live, a new socket is several round trips, and cold loads (REST plus subscribe) took 1.0-1.9 s.

## Bugs exposed by the offline e2e tests (marked `it.fails`)

4. tools/add-place.ts:199-241 failure between ops leaves a half-written place
5. add-expense.ts, add-journal.ts, edit-journal.ts: a trip with no budget or journal is refused until one is seen live (may not occur)
   Still unknown live: the rate-limit frame.

## Where the code breaks its own invariants (found while writing AGENTS.md)

- ot/apply.ts:28 errors expose internal ShareDB paths.
- rest.ts has no `payload` key, unlike the documented envelope: decide which is right from live responses.
- Cosmetic: "1 items", "1 days".
- Raw IDs/paths reach the LLM: ShareDB paths (ot/apply.ts pathInvalid), place_id in "Place '…' not found" (rest.ts getPlaceDetails).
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
- formatters/trip-summary.ts: a hotel with no check-out prints "null" (the "out null" bug above).

## Bugs found while covering shared code, places and notes tools (marked `it.fails`)

- Test follow-up: move the hand-made `AppContext`s in tests/unit onto tests/support/tool-context.ts, add-checklist.test.ts first (its `applyLocalOp` does nothing)

## Bugs found while covering bookings, budget and journal tools (marked `it.fails`)

## Bugs found while covering search, section and ordering tools (marked `it.fails`)
