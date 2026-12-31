# Architecture

Status: current system. Evidence: [manifest](../package.json), source modules, live and replay entry points and representative [units](../src/pipeline.test.ts) and [drills](../test/extension.drill.ts). This is a code trace, not a live-provider or performance audit. [Adoption gaps](conventions.md#adoption-gaps) describe proposed work.

## System and module map

The extension runs inside Pi. Replay is a separate caller, not another implementation of compaction. Arrows show selected imports, calls and injected dependencies, not execution order.

```mermaid
flowchart TD
    Pi -->|loads| Hook[extension.ts]
    Replay[replay.ts] --> Redact[redaction.ts]
    Hook --> Redact
    Hook --> Record[record.ts]
    Record --> Render[render.ts]
    Replay -->|loads points| Points[points.ts]
    Hook -->|scans| Scan[gitleaks.ts]
    Replay -->|scans| Scan
    Scan -->|stdin| CLI[gitleaks]
    Hook -->|calls| Pipeline[pipeline.ts]
    Replay -->|calls| Pipeline
    Pipeline -->|extracts and serializes| Span[span.ts]
    Span --> Excerpt[excerpt.ts]
    Pipeline --> Excerpt
    Pipeline --> Ledger[ledger.ts]
    Pipeline --> Operations[operations.ts]
    Pipeline --> Budget[budget.ts]
    Budget --> Render
    Pipeline --> Render
    Pipeline -->|injected Judge| Judge[judge.ts]
    Judge -->|pi-typesafe| Jev
    Pipeline -->|injected Reason| Model[Pi model runtime]
```

| Module/path | Purpose | Entry point | Dependencies |
| --- | --- | --- | --- |
| [extension.ts](../src/extension.ts) | Pi hook, settings, disclosure, deadlines and reporting | Default export calls `install` | Pi, pi-typesafe, scanner, judge, pipeline, record and redaction |
| [retrieval](../src/retrieval/) | Optional request projection: history.ts checks the branch and scans excerpts; reports.ts quotes them; select.ts ranks items; view.ts composes the request | `history`, `retrieve` | Pi projection, scanner, span, ledger, record, renderer and selection rules |
| [record.ts](../src/record.ts), [render.ts](../src/render.ts) | Persisted format and exact-text check | `readLedger`, `render`, `requestSummary`, `pathRoom`, `showPaths` | Item, ledger and path rules |
| [redaction.ts](../src/redaction.ts), [guards.ts](../src/guards.ts) | Jev text and request scrubbing; primitive checks at input boundaries | `scrubKeys`, `scrubbed`, `isText` | Judge contract, SDK JSON types |
| [pipeline.ts](../src/pipeline.ts), [contract.ts](../src/contract.ts) | One attempt, final checks and injected interfaces | `compactSpan(input, deps, options)`; contract owns `HardFailure` | Span, ledger, operations, fitting, injected `Judge` and `Reason` |
| [span.ts](../src/span.ts), [excerpt.ts](../src/excerpt.ts) | Projection, attribution, transcript and evidence selection | `extractSpan`, `serializeSpan`, `outputExcerpt` | Guards and JSON types |
| [statements.ts](../src/statements.ts), [questions.ts](../src/questions.ts) | Fact selection and calibrated Jev wording | `statements`, `chunks`, `likely`, `HELD` | Span and excerpt |
| [ledger.ts](../src/ledger.ts), [items.ts](../src/items.ts) | Previous memory, item identity and user quotes | `emptyLedger`, `bootstrap`, `oneLine`, `capUser` | Excerpt |
| [operations.ts](../src/operations.ts), [anchors.ts](../src/anchors.ts) | Sources, judgments and mutation | `ruleOps`, `applyOps`, `anchors` | Ledger, item kinds, excerpt and guards |
| [budget.ts](../src/budget.ts), [paths.ts](../src/paths.ts) | Retirement, file tracking and inventory | `fitBudget`, `fileLists`, `seenPaths` | Render, ledger, anchors, Node path and local existence checks |
| [judge.ts](../src/judge.ts) | Request pool, retries, outage detection and refusal | `jevJudge` | pi-typesafe, timers, pipeline contract and error class |
| [gitleaks.ts](../src/gitleaks.ts) | Local secret discovery | `findKeys` | Child process, restricted environment and stdin |
| [replay.ts](../replay/replay.ts) | Evaluate a chain and save files | CLI, `runChain` | [points.ts](../replay/points.ts), Pi, pi-typesafe and the live modules above |
| [truth.ts](../replay/truth.ts), [coverage.ts](../replay/coverage.ts) | Compare reports or saved records | Separate CLIs | [held.ts](../replay/held.ts) asks Jev about chunks; local files and source helpers |

## Representative flows

The live path below assumes an enabled, supported session with UI. The model calls are conceptual stages; durable-statement scoring overlaps triage and later work.

```mermaid
sequenceDiagram
    participant Pi
    participant Hook
    participant Pipeline
    participant Judge
    participant Reason
    Pi->>Hook: session_before_compact with branch and kept boundary
    Hook->>Hook: Compare projection, read prior record, scan for keys
    Hook->>Pipeline: compactSpan with judge, reason and budgets
    Pipeline->>Judge: Score redacted evidence and statements
    Pipeline->>Reason: Reduced transcript and current items
    Reason-->>Pipeline: Proposed operations
    Pipeline->>Judge: Check user authority and retained facts as needed
    Pipeline->>Pipeline: Apply, fit, repair and check record
    alt Valid result
        Pipeline-->>Hook: Ledger, summary and stats
        Hook->>Hook: Check round trip, cancellation and branch
        Hook-->>Pi: Compaction with original boundary and details
        Pi->>Hook: session_compact with saved entry
    else Hard failure after allowed attempts
        Pipeline-->>Hook: HardFailure
        Hook-->>Pi: Cancel, no hybrid commit
    end
```

1. `answer` compares the rebuilt span with Pi's prepared messages. The old memory is a validated ledger, a one-time `bootstrap` of someone else's prose, or empty. Never feed the same history in twice. For a hook entry, `details.hybrid` identifies the record even if its opening changed. The opening alone flags a damaged record, not permission to continue it. Another hook's `ledger` or `format` alone is not identification. A span mismatch or damaged hybrid record stops before model work.
2. `compactSpan` works on a clone. `extractSpan` pairs calls and results. `serializeSpan` keeps a line for routine calls and expands evidence. `parseOps` reads the proposed array; `ruleOps` selects checks against the **prior** state. `applyOps` consumes judgments keyed by operation identity. Budget fitting precedes checking which durable statements still need notes.
3. The final gate checks untouched items, accounted removals, unique IDs, user quotes, changed files and actual size reduction. The hook checks the result again before handing it to Pi. `session_compact` compares the saved summary to the one offered; another handler may have replaced it. Only then is the success report shown. Store counts for rejections and demotions, not the refused proposals.

**Failure example.** A permanent Jev refusal is latched by `jevJudge`. `compactSpan` aborts and drains outstanding judge work and prioritizes the refusal over a bad model reply. The hook cancels and reports the reason. A transient failure can instead leave an unanswered question, counted and handled conservatively. Only an unusable `reply` earns a second pipeline attempt, sharing the judge; provider retries are separate. The live deadline stops waiting but cannot directly stop an in-flight reasoning call using Pi's original signal. A late result must not commit. See the refusal, cancellation and deadline tests.

**Replay difference.** `loadPoints` reconstructs cuts from JSONL. Each chain carries its own ledger and stops on a failed point instead of substituting native prose. Live uses Pi's file count and warns if scanning fails; replay uses span files and requires a successful scan. Saved debug ledgers and replies are sensitive, not Pi session writes.

### Live limits and recovery

Load after other extensions: earlier handlers can cancel before spending, bridges identify the summary by Pi's signal, and the last answer wins. Settings are in memory until reload; project settings can stand down. Pi clamps effort (an unrecognized level takes the lowest); report the actual level. Stand down if **either** model is virtual, lacks a positive window or goes through a truncating bridge. Pi's virtual model (`VIRTUAL_MODEL_API`) can route each request to a different model, so there is no single context window to size against. Antigravity 1.23.3 passed the first 24,000 characters by default (`DEFAULT_ACP_DIGEST_MAX_CHARS`): records of 146,542 and 221,622 would both lose state and next steps, one even its goal after user quotes.

Size the record from the session but the transcript from the reasoning window. Allow three characters/token (densest replay prompt 3.25) after reserving the reply, then subtract prior prose or the rendered ledger without the extra inventory, 10,000 for doubled rules and the live focus. Prior memory can exceed budget. Reject under 20,000 remaining characters before spending. Revisit single-character accounting for Chinese, Japanese or Korean on smaller models if provider limits bite; consider two passes only for actual oversized spans. Use a fresh routing ID, no cache retention and Pi's retry settings. Sum usage counts, AND flags as for a split turn.

The 15-minute deadline includes scanning and both attempts (slowest replay 156 s). User cancellation does not count. No gain is informational on a manual request but counts as a failure on an automatic one. Pi can ask before every response: space threshold retries and reminders by three minutes. Overflow cannot wait before the stop; failure loses its turn. After three failures even overflow waits, but allow a probe every 30 minutes for unattended panes and RPC. Manual retry, a saved compaction or model selection can recover. A failed manual native start must not consume the next manual hybrid. Pi carries forward its own file lists, not an extension's: a native pass on a 211,369-character record named none of its changed files. Hand over only identifiable hybrid lists; skip and report unsafe names, but never strand the exit on damaged data. Warn about pi-goal's pause. Wait 300 ms past redraw to display saved results; revisit a persistent entry if reports disappear.

### Replay evidence

See [paid-check boundaries](../CONTRIBUTING.md#full-validation-sequence) first. Node's loader does not resolve Pi via NODE_PATH. The offline drills invoke Pi's private automatic path. Define the full no-op UI on the object itself: Pi copies its own properties when binding it. Their short tail forces a split turn; a 4,000-token threshold under about 8,000 tokens exercises automatic resumption. At a 100-token threshold, the 80-character budget cannot fit even one quote. At 1,650 tokens, fixed content takes over half of 1,320 characters, leaving no room for either repair note in the drill. Deadline tests allow for the scan and wait out late completion to check that no record lands.

- Replay reads, never edits, the session. A self boundary means nothing kept. Do not skip a broken cut: every later point would inherit the wrong state. Directory recall counts listed descendants. Run model × effort chains in parallel after session start (extension providers need binding). `--reasoning low,medium,high`, `--limit`, `--budget` and `--from N` control runs. Start from Pi's N−1 summary or, with `--seed`, that point's saved ledger. `JEV_POOL` controls concurrency; 130 simultaneous requests across processes ran without a failure, higher loads untested.
- Each row fingerprints source. Reset the raw reply before each attempt and save even truncated replies before checking stop reason. Keep per-attempt failures even after success. Stage timings and request counts describe the successful attempt; point totals include failure. Providers may give thinking tokens, text or neither.
- `bun replay/coverage.ts <chain-dir> [--points 1,4,7] [--pi-facts-only]` compares summaries in both directions, or just Pi facts against hybrid for roughly half the requests. Failed points leave gaps. `bun replay/truth.ts <session.jsonl> <session-dir> [--points 4,8] [--records opus,astra]` compares original durable statements through each cut against Pi and selected chains (partial names). Cache the yardstick with the cut that removed each statement: two judgments yielded 783 then 775. Resume against the same statements. Unlike live repair, compare every chunk, retry unanswered measurements once then stop, not “not held”. Save after each point or record.

## Data and contracts

- The public integration is the manifest's TypeScript entry, [settings and commands](../README.md#use), and Pi's hook result. Pi owns session persistence. The hook returns `summary`, `firstKeptEntryId`, `tokensBefore`, optional usage and `details` with `format`, `ledger` and `hybrid` metadata. A returned candidate is not proof of a saved entry.
- `Ledger.v` (1) and render `FORMAT` (3) are distinct. `readLedger` accepts formats 2 and 3 only, checks fields and requires byte-for-byte rendered text equality. Format 2 quotes file names that look like record lines. Format 3 adds the path inventory. A format-2 record has no inventory; format 1 was replay-only. User messages, source IDs, sequence counters, item IDs and file lists survive independently of the parts shown in the summary.
- User messages are recorded in the order they were said. Each compaction appends its messages after earlier ones, so `readLedger` rejects a decreasing `seq` in the user log. Messages from the same compaction share a number; a missing `seq` counts as zero.
- `Reason` returns text, not a trusted ledger. `Judge` returns one answer slot per request, possibly `undefined`. No answer confers user authority. One live compaction shares a 24-slot pool and 20,000-request cap. The hook owns session-local failure counters, the one-shot native flag and the pending report.

## Critical invariants

| Must remain true | Relevant code | Test or check |
| --- | --- | --- |
| Tool output, edited answers and excluded shell output cannot become user instructions | `extractSpan`, `ruleOps`, `applyOps` | Units for forged output, question tools and `!!` |
| Blank before cutting text for Jev and again on dispatch; don't silently change what the reasoning model reads | `scrubKeys`, `scrubbed`, `compact` | Middle-line secret unit and scanner drill; known [limits](../README.md#what-is-sent-where) |
| Unchanged items stay byte-identical; a rejected replacement must not delete its target | `applyOps`, pipeline final gate | Untouched-item and replacement units |
| Do not drift from Pi's boundary, restart from corrupt hybrid prose or report an unsaved result | `answer`, `readLedger`, `session_compact` | Manual, damaged-ledger, altered-span and replacement drills |

## Where the next change belongs

For another recognizable test-failure line, change selection in `excerpt.ts`'s `outputExcerpt`. Follow its callers in `pipeline.ts` (redacted triage) and `serializeSpan` (transcript). Keep head/tail and length limits, chronology and quoting. Add synthetic middle-hit, no-hit and secret cases in the unit suite. No provider, UI or storage change is needed. If only a warning changes, use the hook and a notification drill instead.

## Evolution and known limits

Keep existing settings optional and preserve default-off behavior. Introduce new record fields with explicit old-record handling. A render change needs a new format, a validated reader for supported old text, and tests for old, new, corrupt and future records **before** writing it. An older extension refuses newer formats: plan a supported handover before downgrade, not an in-place session edit. Deprecate a command or reader only after documenting a migration and testing the exit.

Replace a service behind `Judge` or `Reason`; preserve ordering, refusal, cancellation, redaction and usage semantics. Do not import the adapter into the pipeline. Context sizing estimates can fail on dense text; a reduced span that still won't fit fails explicitly. Measure an actual failing workload before considering multiple passes. See [growth criteria](conventions.md#performance-and-growth).

## Technical decisions

[Why hybrid failure cancels rather than falling back](decisions/cancel-on-failure.md). The [decision index](decisions/README.md) lists the reading conditions.
