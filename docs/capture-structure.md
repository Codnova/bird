# Replay a failed timeline capture offline

Set `BIRD_CAPTURE_SHAPES=1` on the process invoking `--capture-page` to include
`pageDiagnostic.structure` when Bird's timeline parser rejects a page or encounters
a repeated cursor. This adds no upstream calls. The default CLI output stays
unchanged. Bird writes no diagnostic files.

The structure describes the original instructions before tweet normalization.
When the expected instructions are missing, it shows the recognized envelope path
instead. HTTP errors, authentication failures and other responses rejected before
the timeline parser have no such sample.

## Run a replay

From a built Bird checkout, pipe in the numeric array, Bird's capture JSON, or
the JSON from X-Intelligence's `diagnostics show ID` command. This synthetic
example reproduces an empty account timeline instruction array.

```sh
pnpm run build:dist
printf '%s\n' '[1,1,0,0,0,6,1,0,5,0]' | node scripts/replay-capture.mjs
```

The script runs the current parser against synthetic data and prints its
classification and post count. It requires no credentials and never contacts X.
It rejects malformed tokens, unsupported versions and inputs over 2 MiB.

## Interpret an empty search boundary

The optional `pageDiagnostic.searchBoundary` value `replace_stop_v1` is a
diagnostic for a continued search. Bird saw exactly a top cursor replacement,
a bottom cursor replacement and a bottom stop, in order. Both entries had
explicit timeline cursor types. The top, bottom and incoming values were
distinct. No posts or optional errors were present. Bird also returns the
legacy `emptySearchBoundary` hint. An added pair of cursors can carry the
legacy hint alone.

These results remain invalid, with a null continuation and no terminal proof.
Keep measurements for different versions separate. Version 1 structural
samples omit replacement targets and some entry identifiers. Replaying an old
sample cannot prove the original values or retroactively qualify that sample
for a new diagnostic version.

## Privacy and limits

- Version 1 uses up to 2,048 integers in the range 0–2,048. Its first five
  tokens give the version, timeline type, optional-error flag, request-cursor
  presence and truncation flag. The rest encode structure using a fixed
  vocabulary in `src/lib/capture-structure.ts`.
- Only fixed field names, recognized structural labels, anonymous field types,
  and page-local synthetic references survive decoding. Any matching IDs or
  cursors stay related within one sample. No original text, usernames, IDs,
  cursor values, URLs, unknown keys or credentials appear in this field.
  Ordinary capture output can still contain private posts. Keep only the
  structural field for sharing or standalone diagnostics.
- At most 24 levels and three anonymous fields per structural object are
  represented. If a page exceeds the limits, Bird may isolate the first
  malformed entry or instruction. The decoder marks these samples as trimmed.
- Replay is approximate. New unknown labels collapse to placeholders, GraphQL
  errors become a presence flag and supplementary fields can be omitted.
  Always verify a parser change against controlled fixtures. A replay can
  never authorize advancing an archive cursor or removing saved posts.
