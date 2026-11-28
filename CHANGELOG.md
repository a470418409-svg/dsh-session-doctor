# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning is [SemVer](https://semver.org/).

## [0.1.1] — 2026-11-28

A safety and correctness release. No new features; the agent-facing tool surface is unchanged except that `fold` now requires a fingerprint to write.

### Fixed — memory and performance

- `lib/diagnose.mjs` no longer reads the whole log into a decoded string, keeps an array of parsed events **and** re-serializes every event for a token estimate. It now decodes frame by frame, accumulates counters, and drops each frame's text as soon as it has been scanned. Peak memory is on the order of the file instead of several times it.
- The diagnostic decompression budget is now explicit: `DEFAULT_MAX_BYTES = 256 MB`, overridable with `config.maxDiagBytes`. Exceeding it returns `too_large_to_inspect` (frame-level checks only) instead of relying on `try/catch` around a fatal OOM.

### Fixed — dry run vs. execution

- `session_doctor_fold` now computes a fingerprint (size, mtime, event count, last seq) during the dry run and returns it as `preview.fingerprint.token`.
- Executing requires `confirm: true` **and** that fingerprint. The value is re-checked against the file; any drift returns `session_changed` with the changed fields and refuses to write.

### Fixed — backup, verification, rollback

- Before appending, the session log is copied to `session.v4.jsonl.zstd.bak-before-fold-<stamp>` and the byte count is verified.
- After appending, the log is re-read and the result is checked: the event count must be exactly `before + 4` and the four trailing events must be `compaction/start`, `compaction/summary`, `user/message`, `compaction/end`. The outcome is returned as `verify`, and a rollback recipe is always included.

### Fixed — folding safety

- `getSummary()` was defined but never called, so the guard "replacing an existing checkpoint requires a summary" never ran. The entry point now calls it: folding that would overwrite older checkpoints refuses with `summary_required` unless `summary` is supplied.
- `planSession` no longer degrades to "fold everything" when the retention-window anchor cannot be found. It returns `no_retention_anchor` and refuses — previously `keepIndex` fell back to `surface.length`, which made every node look pre-retention and could fold the recent history too.
- Surface op detection accepts both the `'append'` string and a missing `surfaceOp` (older logs), while still treating `{ op: 'replace' }` as a replacement node. Both `inspectLog` and the retention-anchor search use the same rule.

### Fixed — version assumptions

- Node 24's `zstdDecompressSync` decodes **all** concatenated frames, while Node 22.x decodes only the first and silently drops the rest. The test suite asserted the 22.x behaviour as if it were universal, so the CI job on Node 24 failed with `3 !== 1`. The test now records the built-in behaviour instead of asserting it, and both READMEs state the version dependency explicitly ("Why it decodes zstd itself").

### Fixed — documentation

- Default `keepTurns` is documented as 100 (was 20); it has always been 100 in code.
- Re-folding an already-folded session is documented as supported (it was documented as unsupported).
- Test count corrected to 23 (was 13).
- `package.json` no longer describes the plugin as read-only.
- `sessionPersistence` and `sessions` service requirements stated explicitly, with what degrades if either is missing.
- Node requirement corrected to `>=22.15.0` (the `node:zlib` zstd API version).
- Removed the `test:gui` script that pointed at a directory which does not exist.
- `README-EN.md` and `CHANGELOG.md` added to the published `files` list.
- DSH compatibility stated honestly: tested on `0.2.1-rc.5` only.

### Changed — wording

- No claim of permanent preservation; the plugin promises only that **it** does not delete or rewrite original events.
- No claim that every oversized session can be rescued.
- 24 MB / 64 MB described as field-experience thresholds, not official limits.
- Token figures described as estimates, not model-reported counts.
- Folding described as shrinking the visible surface **without** shrinking the log file.

### Added

- `diagnosis` field on `fold` results (`log_damaged`, `turn_in_progress`, `compaction_in_progress`, `missing_projection`, `too_large_to_inspect`, `summary_required`, `nothing_to_fold`, `no_retention_anchor`, `no_safe_span`, `session_changed`, `fingerprint_required`, `fingerprint_invalid`).
- `warnings` array in the dry-run preview: how many `system`/`developer` injections would be folded, whether existing checkpoints would be replaced, and the estimation caveats.
- Four regression tests (23 total).

### Known gaps

- Folding the same session twice inside a real DSH process is untested (the underlying `prepare` on the same id is a known rough edge).
- Interrupted writes, disk-full, and concurrent writers are not covered by automated tests.
- The DSH 0.2.2 series is untested.

## [0.1.0] — 2026-11-27

First public release: `session_doctor_scan` and `session_doctor_fold`, multi-frame zstd decoding, dry-run-first folding, MIT license.
