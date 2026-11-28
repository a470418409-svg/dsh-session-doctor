# dsh-session-doctor

A plugin for **DeepSeek Harness agents to use on themselves**. When a session has grown too large to open, the agent can diagnose and repair it by talking — no external program required.

```
session_doctor_scan   list sessions and flag the ones big enough to break
session_doctor_fold   fold early history away so the session opens again
```

Folding **deletes nothing** — it appends a declaration at the end of the log. The original events stay in the file forever.

## Why this exists

A DSH session is just a `jsonl.zstd` file that keeps getting appended to. Use it long enough and it grows — mine reached 78 MB, and one morning it stopped opening.

The file wasn't corrupted. It was simply too big: DSH has to decode the whole session into a list of events before it can display anything, and the more events there are, the harder that gets. That leaves two options: throw the session away, or make it smaller.

On the session I measured — 78.6 MB, 1,691,049 tokens — the visible surface dropped from 374 nodes to 59, while all 113,385 original events stayed intact.

**What it is not**: a day-to-day context saver. For that, use the official FOLD — it asks a model for a four-line summary with quotes, so the folded part stays readable. This plugin covers one case only: **a session that can no longer be opened at all.**

---

# For agents

You don't need to understand DSH's storage format. Just follow the order below.

## Case 1: "a session won't open / freezes on open"

```
1. session_doctor_scan({ minMb: 20 })
   → read the level field
   → danger (≥64 MB) first, warn (≥24 MB) worth a mention
   → if the name is ambiguous, ask the user which one; don't guess

2. session_doctor_fold({ session: "<the session name>", keepTurns: 20 })
   → this is a dry run and writes nothing
   → returns preview: how many events get folded, tokens saved, turns kept

3. Read the preview back to the user and ask for confirmation
   → only then: session_doctor_fold({ ..., confirm: true })
```

## Case 2: "how healthy are my sessions?"

```
session_doctor_scan({ limit: 10 })
```

Size and level are enough. No need to inspect every session.

## Case 3: a session errors out, suspect corruption

```
session_doctor_fold({ session: "<that session>" })
```

**Run the dry run first.** If it refuses, `reason` tells you which kind:

| reason | meaning | what to do |
|---|---|---|
| `retention_window` | fewer turns than the keep window | nothing to fold |
| `unbalanced_tools` | no safe tool-call boundary found | try another keepTurns, or give up |
| `no_safe_span` | no safely foldable span | give up |

If it throws saying `verdict` isn't `readable` (torn tail / bad lines / seq gaps), **stop** — folding makes corruption worse. Tell the user the file itself is damaged.

## Choosing keepTurns

```
Default is 20. If unsure, use the default — don't invent a large number.
```

- **smaller** → saves more, folds older conversation away (originals still there, retrievable)
- **larger** → safer, saves less
- user says "keep as much as possible" → 40–100
- user says "save as much as you can" → 10–20

**Do not** pick an aggressive value just to make the numbers look good. This is someone's conversation history.

## Hard rules

1. **Dry run by default.** Nothing is written without `confirm: true`.
2. **Always show the preview before executing.** How many turns, how many tokens — say it out loud.
3. **Don't fold the same session twice.** An already-folded session is refused — that's a guard, not a bug.
4. **Don't make up a summary.** Without `summary` you get an honest generic note; if you do pass one, write what the user actually meant.
5. **After folding, tell the user**: original events are still there, they can reopen the session, and it's reversible (DSH's own features or a backup).

## What the output looks like

```json
{
  "ok": true,
  "data": {
    "folded": false,
    "preview": {
      "title": "Refactor notes",
      "size": "78.3 MB",
      "turns": 6906,
      "keepTurns": 20,
      "foldEvents": 105517,
      "keepEvents": 7510,
      "foldSeqRange": [5, 105516],
      "shadowedTokens": 98274113
    },
    "next": "re-run with confirm: true once this looks right"
  }
}
```

---

# For humans: install

Drop the whole folder into:

```
<DSH_HOME>/packages/local/dsh-session-doctor/
```

Register it in `profiles/<name>/cordis.patch.yml` — **use the full path**, a bare package name won't resolve in that directory:

```yaml
- insert:
    - id: dsh-session-doctor
      name: 'file:///C:/Users/<you>/.dsh/packages/local/dsh-session-doctor/index.js'

- id: dsh-session-doctor
  disabled: false
```

Restart DSH. Two `session_doctor_*` tools appear in the tool list.

## What it does and doesn't do

**Does:**

- Read session files (decodes concatenated zstd frames itself, no dependency on DSH internals)
- Diagnose: frame count, event count, turns, torn tail, bad lines, seq gaps, rough token estimate
- Fold: appends a `surfaceOp: replace` declaration through `ctx.sessionPersistence`

**Doesn't:**

- Delete events or rewrite existing bytes
- Touch `workspace.json` (list-rendering problems are out of scope)
- Fold an already-folded session (nested replacements are out of scope)
- Cut through a half-open tool call

## Why it decodes zstd itself

DSH session files are **multiple concatenated zstd frames**, and Node's built-in zstd API only decodes the first one:

```
file size             43,033 bytes
zstdDecompressSync    331 bytes, 1 line     ← silently truncated, no error
this package          85,309 bytes, 21 lines ← what DSH actually sees
```

So `lib/zstd-frames.mjs` walks frame boundaries itself, using only `node:zlib`.

## Dependencies

- `@deepseek-ai/dsh-tools` — the plugin SDK. If the bare name fails to resolve, the bundled `lib/dsh-tools-bridge.mjs` finds DSH's own copy and re-exports it
- `sessionPersistence` service — standard DSH service. Without it you can diagnose but not fold

**No** npm downloads, no extra Node, no external exe.

## Self-test

Runs without DSH installed (pure-logic layer only):

```
node --test
```

13 self-contained tests: fake DSH directories, synthetic multi-frame zstd, corruption-detection cases.

## License

MIT

---

[中文说明](README.md)
