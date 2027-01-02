# Mutants that change nothing

The mutation ratchet (`npm run test:mutation -- src/path.ts`, limits in `mutation-baseline.json`) counts these as undetected, and no test can catch them. Before adding one, try to write code that cannot have it. Line numbers move, so each is named by its code. Started with one file; add others under their own heading.

## src/tools/items.ts

- `splitDay`, `at > 0` to `at >= 0`: it differs only for a name that starts with " on ", and names are trimmed.
- `lookUp`, `kind: "counts"` to `kind: ""`: `findItem` handles every other kind before it and takes what is left as this one, and `listing` only asks whether a result is `"unique"`.

## src/tools/write-check.ts

- `!failure` to `true`: a failure of unknown outcome has already invalidated the cache, so applying the ops locally does nothing and the entry is `outOfDate`, which leads to the same read of the trip.
- `!entry.outOfDate` to `true`: after our own ack an entry is out of date only when someone else committed too (the log then holds more than our write) or the connection went (the log cannot be fetched).
- `!sent` to `false`: `ShareDBClient.submit` sets `lastSent` before it can be acknowledged; only a stand-in client leaves it unset.
- `?? []` to `?? ["Stryker was here"]` for `ours`: without a log the call ends at the `!log` check before `ours` can matter.
- `replay`, the `catch` block emptied: the function then returns `undefined` all the same.
- `isOurs`, `logged.seq === sent.seq` to `true`: the log starts at the version the write was made for, which no earlier write of the same connection can be at or past.
- `onNewClient`, `othersChanged = true` to `false`: ops move to a new connection only when all they rely on is unchanged, so each tool's own check passes either way.
- The message "The connection dropped before a retry": its `ws_closed` code is what counts, and the caller is told what became of the write instead.
- `covers`, the `logged.v < to` filter (dropped, always true, or `<=`): the client applies the ops a fetch returns, so the log reaches past the cached version only when the copy is behind, and that ends the call before the log is used.

## src/rich-text.ts

- `parseInline`, `i < src.length` to `<=`: one more round appends the empty `charAt`.
- `matchSpan`, `outer > close` to `>=`: a single star that closes an italic is never in a run of two, which is what `close` starts.
- `matchSpan`, the `<u>` search starting at `i - 3`: a `</u>` cannot start within the three characters before a `<u>`.
- `opensItalicInside`, the `""` replacements to other text: only the stars are counted.
- `findClosing`, `j < src.length` to `<=`: nothing closes on the character past the end.
- `replaceInDelta`, `run.start < at` to `<=` in `runAt`, and `all[first]?.attributes` without `?.`: they differ only for an empty match, and `edit_note` never replaces one.
- `replaceInDelta`, `keep`: `skipped === 0` to `true` and `last.attributes?.` without `?.`. A retain that can be merged into is always the op just written, and it has attributes.

## src/ot/verify.ts

- The two `"unclear"` strings given to `found`, in `compareValue` and for an item moved elsewhere: `verifyOps` reads anything that is neither all `"present"` nor all `"missing"` as `"unclear"`.
- `sameKey`, `index < 0` to `false`, and `reanchorOps`, `found === undefined` to `false`: the path then leads to nothing, and the last step refuses a path that does.
- `lastKey`, `index !== undefined` to `true`: nothing is at an undefined index, so the item is not the same there either.

## src/tools/shared.ts

- `headingLabel`, the `""` default of `type` to other text: neither is a kind of booking section.
- `describeTimes`, `end < start` to `<=`: every caller that gives both times has refused equal ones.

## src/tools/annotate-place.ts

- The codes `"place_ref_not_found"` and `"stale_target"` given to `WanderlogError`: a tool result carries only the message and hint, and nothing here branches on these codes.
- `"startTime" in existingBlock` and `"endTime" in existingBlock` to `true`: `od` is then `undefined`, which is dropped from the op as it is sent.

## src/resolvers/place-ref.ts

- `splitCompound`, `at < 0` to `<= 0`: a reference starts with " on " only if untrimmed, and `findPlaceRefs` reads it trimmed as well.

## src/tools/edit-flight.ts

- The codes `"stale_target"` and `"flight_ref_not_found"` given to `WanderlogError`: a tool result carries only the message and hint, and nothing here branches on these codes.
