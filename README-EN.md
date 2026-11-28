# dsh-session-doctor

English · [中文](README.md)

A plugin for **DeepSeek Harness agents to use on themselves**. When a session has grown too large to open, the agent can diagnose and repair it by talking — no external program required.

```
session_doctor_scan   list sessions and flag the ones big enough to break
session_doctor_fold   fold early history away so the session opens again
```

Folding **deletes no original events** — it appends a declaration that marks a range as "no longer displayed". The events stay in the file and remain readable by seq.

---

## What it solves

A DSH session log is a `jsonl.zstd` file that keeps getting appended to. Opening a session means decoding the whole log into a list of events; the more events, the more memory that takes, and past a point it stops opening at all.

This plugin covers exactly that case:

- the session is large enough that opening it stalls or fails
- you want to fold early history to get a usable session back
- you have many sessions and want to know which ones are close to the edge

### What it does not solve

| Symptom | Use instead |
|---|---|
| Model context limit reached | official FOLD / compaction |
| Projection too big but file small | not this |
| Log actually damaged (torn tail, bad lines, seq gaps) | folding makes it worse — back up and investigate first |
| Missing projection plugin (e.g. image offload) | reinstall that plugin; this one refuses to write |
| Session running, turn not finished | wait; this one refuses to write |

**In one sentence**: it is a rescue tool, not a day-to-day context saver. For everyday compaction use the official FOLD — it asks a model for a summary with quotes, so the folded part stays readable.

---

## A real rescue, before and after

One session of 78.6 MB, roughly 1.69M tokens:

| | Before | After |
|---|---|---|
| Visible surface nodes | 374 | 59 |
| Estimated tokens | 1,691,049 | ~200 |
| Original events | 113,385 | **113,385 (none lost)** |
| File size | 78.6 MB | **78.6 MB (unchanged)** |

⚠️ **Folding shrinks the visible surface, not the log file.** Reclaiming disk space is a separate job.

---

## Install (for humans)

1. Drop the folder into:

```
<DSH_HOME>/packages/local/dsh-session-doctor/
```

2. Register it in `profiles/<name>/cordis.patch.yml` — **use the full path**, a bare package name does not resolve there:

```yaml
- insert:
    - id: dsh-session-doctor
      name: 'file:///C:/Users/<you>/.dsh/packages/local/dsh-session-doctor/index.js'

- id: dsh-session-doctor
  disabled: false
```

3. Restart DSH. Two `session_doctor_*` tools appear.

**Dependencies**:

| Dependency | Purpose | If missing |
|---|---|---|
| `@deepseek-ai/dsh-tools` | plugin SDK | bundled `lib/dsh-tools-bridge.mjs` looks for DSH's copy |
| `sessionPersistence` service | read/write session logs | diagnose only, cannot fold |
| `sessions` service | official surface projection | diagnose only (surface is never self-computed) |

---

## For agents

You don't need to understand DSH's storage format. Just follow the order.

### Case 1: "a session won't open / freezes on open"

```
1. session_doctor_scan({ minMb: 20 })
   → read level: danger first, warn worth a mention
   → if the name is ambiguous, ask the user; don't guess

2. session_doctor_fold({ session: "<name>" })
   → dry run, writes nothing
   → returns preview plus preview.fingerprint.token

3. Read the preview back and ask for confirmation

4. session_doctor_fold({
     session: "<name>",
     confirm: true,
     fingerprint: "<copy preview.fingerprint.token verbatim>"
   })
   → verifies the session hasn't changed, writes a backup, then appends
```

### Case 2: "how healthy are my sessions?"

```
session_doctor_scan({ limit: 10 })
```

### Case 3: a session errors out, suspect damage

```
session_doctor_fold({ session: "<name>" })
```

Read `diagnosis`:

| diagnosis | Meaning | What to do |
|---|---|---|
| `too_large_to_inspect` | over the diagnostic budget | raise `config.maxDiagBytes`, or confirm it really is broken |
| `log_damaged` | torn tail / bad lines / seq gaps | **don't fold**; back up and investigate |
| `turn_in_progress` | a turn is still open | wait, or close that session |
| `compaction_in_progress` | a fold is in progress | wait |
| `missing_projection` | projection plugin missing | reinstall it |
| `summary_required` | would replace a checkpoint without a summary | supply `summary` |
| `nothing_to_fold` | turns ≤ retention window | nothing to do |
| `no_retention_anchor` | retention boundary not found | refused (protects recent history) |
| `no_safe_span` | no safely foldable span | give up or change `keepTurns` |
| `session_changed` | changed since the dry run | dry-run again |
| `fingerprint_required` | confirm without fingerprint | pass the one from the dry run |

### Choosing keepTurns

```
Default 100, max 100000. If unsure, use the default.
```

- **smaller** → saves more, folds older conversation away (originals retrievable)
- **larger** → safer, saves less
- "keep as much as possible" → 200+
- "save as much as you can" → 20–50

**Do not** pick an aggressive value to make the numbers look good. This is someone's conversation history.

### Hard rules

1. **Dry run by default.** Nothing is written without `confirm: true`.
2. **Always show the preview first.**
3. **Always pass fingerprint.** Without it the write is refused — that is how "you previewed A and confirmed B" is prevented.
4. **Don't invent a summary.** Without `summary` you get an honest generic note.
5. **Replacing an old checkpoint requires a summary**, otherwise refused — an existing summary is never silently overwritten.
6. **After folding, tell the user** where the backup is and that originals remain.

---

## Safety

Before writing, all of these must pass:

1. **Diagnose** — torn tail / bad lines / seq gaps → refuse; over budget → refuse.
2. **Fingerprint** — size, mtime, event count, last seq. Re-computed at write time; mismatch → refuse and ask for a new dry run.
3. **Backup** — `copyFileSync` to `session.v4.jsonl.zstd.bak-before-fold-<stamp>`, byte count verified.
4. **Write** — through `sessionPersistence`, four appended events only, no existing bytes touched.
5. **Verify** — re-read the log and confirm exactly those four events were added; otherwise return failure plus a rollback path.

**Rollback**:

```
1. Quit DSH completely
2. Copy session.v4.jsonl.zstd.bak-before-fold-<stamp> back over session.v4.jsonl.zstd
3. Reopen DSH
```

### Known trade-offs

- **system/developer injections get folded too.** In rescue mode, mid-conversation injections (hot memory, runtime context) are folded together. DSH has no marker separating "regenerable" from "identity / long-term constraints", so the preview reports the exact count and a human decides.
- **token counts are estimates** (bytes ÷ 2.2), not the model's real count.
- **24 MB / 64 MB are rules of thumb**, not documented DSH limits.
- **The plugin does not delete or rewrite original events**, but it does not promise they are preserved forever — disks, backups and DSH upgrades are outside its control.
- **Not every oversized session can be rescued.** Damaged or structurally odd ones cannot.

---

## Compatibility and tests

| Item | Value |
|---|---|
| DSH | **tested on 0.2.1-rc.5 only**; 0.2.2 series untested |
| Node | ≥ 22.15 (`node:zlib` zstd API; developed on v24.21) |
| Platform | tested on Windows; path logic is platform-neutral, macOS/Linux untested |

**Tests**: `node --test test/smoke.test.mjs` — **23 tests**, all self-contained (fake DSH directory, synthetic multi-frame zstd, corruption cases). DSH is not required.

**Not tested**: folding the same session twice inside real DSH, interrupted writes (power loss), disk full, concurrent writers, the 0.2.2 series.

---

## Why it decodes zstd itself

DSH logs are **multiple concatenated zstd frames**, and Node's built-in `zstdDecompressSync` behaves differently across versions on such a file:

- **Node 22.x**: decodes only the first frame and silently drops the rest — no error, nothing looks wrong
- **Node 24.x**: decodes all frames

So this package walks frame boundaries itself and gives the same result on both.

(Measured on 22.x)

```
file size             43,033 bytes
zstdDecompressSync    331 bytes, 1 line     ← first frame only, silently truncated
this package          85,309 bytes, 21 lines ← what DSH actually sees
```

Diagnosis decodes **frame by frame and accumulates counters** — no whole-file text retained, no re-serialization of every event. Memory is on the same order as the file, not several times it. Default decode budget is 256 MB (`config.maxDiagBytes`); beyond that it does frame-level checks only instead of trying to decompress.

---

## FAQ

**Folded it, still won't open?** Check `diagnosis` — if it says `log_damaged`, folding does not repair damage.

**Why didn't the file shrink?** Folding changes the visible surface only. An unchanged file size is expected.

**Can I fold a second time?** Yes. It judges by surface position, not source age; existing checkpoints are replaced, which requires providing a summary.

**Power loss mid-write?** The backup sits next to the session; follow the rollback steps. Post-write verification returns `verified.ok: false`.

**I only want diagnostics?** `session_doctor_scan` reads directory metadata only and needs no DSH service.

---

## License

MIT
