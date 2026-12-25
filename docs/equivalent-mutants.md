# Mutants that change nothing

The mutation ratchet (`npm run test:mutation -- src/path.ts`, limits in `mutation-baseline.json`) counts these as undetected, and no test can catch them. Before adding one, try to write code that cannot have it. Line numbers move, so each is named by its code. Started with one file; add others under their own heading.

## src/tools/items.ts

- `splitDay`, `at > 0` to `at >= 0`: it differs only for a name that starts with " on ", and names are trimmed.
- `lookUp`, `kind: "counts"` to `kind: ""`: `findItem` handles every other kind before it and takes what is left as this one, and `listing` only asks whether a result is `"unique"`.
