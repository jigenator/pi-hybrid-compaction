# Architecture

Status: current system at `baffeb1`. Evidence: [manifest](../package.json), the six source modules, live and replay entry points and representative [units](../test/pipeline.test.ts) and [drills](../test/extension.drill.ts). This is a code trace, not a live-provider or performance audit. [Adoption gaps](conventions.md#adoption-gaps) describe proposed work.

## System and module map

The extension runs inside Pi. Replay is a separate caller, not another implementation of compaction. Arrows show selected imports, calls and injected dependencies, not execution order.

```mermaid
flowchart TD
    Pi -->|loads| Hook[extension.ts]
    Replay[replay.ts] -->|imports redaction and model default| Hook
    Replay -->|loads points| Points[points.ts]
    Hook -->|scans| Scan[gitleaks.ts]
    Replay -->|scans| Scan
    Scan -->|stdin| CLI[gitleaks]
    Hook -->|calls| Pipeline[pipeline.ts]
    Replay -->|calls| Pipeline
    Pipeline -->|extracts and serializes| Span[span.ts]
    Pipeline -->|validates and renders| Ledger[ledger.ts]
    Ledger -->|uses text helpers| Span
    Pipeline -->|injected Judge| Judge[judge.ts]
    Judge -->|pi-typesafe| Jev
    Pipeline -->|injected Reason| Model[Pi model runtime]
```

| Module/path | Purpose | Entry point | Dependencies |
| --- | --- | --- | --- |
| [extension.ts](../src/extension.ts) | Pi hook, settings, disclosure, redaction, deadlines and reporting | Default export calls `install`; `readLedger` guards continuation | Pi, pi-typesafe, scanner, judge, pipeline, ledger |
| [pipeline.ts](../src/pipeline.ts) | One attempt and its final checks | `compactSpan(input, deps, options)` | Span, ledger, injected `Judge` and `Reason`; owns `HardFailure` |
| [span.ts](../src/span.ts) | Projected messages, excerpts, attribution, question wording and transcript | `extractSpan`, `outputExcerpt`, `serializeSpan` | Node path operations |
| [ledger.ts](../src/ledger.ts) | Item identity, sources, changes, retirement and record text | `ruleOps`, `applyOps`, `fitBudget`, `render` | Span helpers and types; `seenPaths` defaults to local filesystem checks |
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

1. `answer` compares the rebuilt span with Pi's prepared messages. The old memory is a validated ledger, a one-time `bootstrap` of someone else's prose, or empty. Never feed the same history in twice. A span mismatch or damaged hybrid record stops before model work.
2. `compactSpan` works on a clone. `extractSpan` pairs calls and results. `serializeSpan` keeps a line for routine calls and expands evidence. `parseOps` reads the proposed array; `ruleOps` selects checks against the **prior** state. `applyOps` consumes judgments keyed by operation identity. Budget fitting precedes checking which durable statements still need notes.
3. The final gate checks untouched items, accounted removals, unique IDs, user quotes, changed files and actual size reduction. The hook checks the result again before handing it to Pi. `session_compact` compares the saved summary to the one offered; another handler may have replaced it. Only then is the success report shown.

**Failure example.** A permanent Jev refusal is latched by `jevJudge`. `compactSpan` aborts and drains outstanding judge work and prioritizes the refusal over a bad model reply. The hook cancels and reports the reason. A transient failure can instead leave an unanswered question, counted and handled conservatively. Only an unusable `reply` earns a second pipeline attempt, sharing the judge; provider retries are separate. The live deadline stops waiting but cannot directly stop an in-flight reasoning call using Pi's original signal. A late result must not commit. See the refusal, cancellation and deadline tests.

**Replay difference.** `loadPoints` reconstructs cuts from JSONL. Each chain carries its own ledger and stops on a failed point instead of substituting native prose. Live uses Pi's file count and warns if scanning fails; replay uses span files and requires a successful scan. Saved debug ledgers and replies are sensitive, not Pi session writes.

## Data and contracts

- The public integration is the manifest's TypeScript entry, [settings and commands](../README.md#use), and Pi's hook result. Pi owns session persistence. The hook returns `summary`, `firstKeptEntryId`, `tokensBefore`, optional usage and `details` with `format`, `ledger` and `hybrid` metadata. A returned candidate is not proof of a saved entry.
- `Ledger.v` (1) and render `FORMAT` (3) are distinct. `readLedger` accepts formats 2 and 3 only, checks fields and requires byte-for-byte rendered text equality. A format-2 record has no path inventory. User messages, source IDs, sequence counters, item IDs and file lists survive independently of the parts shown in the summary.
- `Reason` returns text, not a trusted ledger. `Judge` returns one answer slot per request, possibly `undefined`. No answer confers user authority. One live compaction shares a 24-slot pool and 20,000-request cap. The hook owns session-local failure counters, the one-shot native flag and the pending report.

## Critical invariants

| Must remain true | Relevant code | Test or check |
| --- | --- | --- |
| Tool output, edited answers and excluded shell output cannot become user instructions | `extractSpan`, `ruleOps`, `applyOps` | Units for forged output, question tools and `!!` |
| Blank before cutting text for Jev and again on dispatch; don't silently change what the reasoning model reads | `scrubKeys`, `scrubbed`, `compact` | Middle-line secret unit and scanner drill; known [limits](../README.md#what-is-sent-where) |
| Unchanged items stay byte-identical; a rejected replacement must not delete its target | `applyOps`, pipeline final gate | Untouched-item and replacement units |
| Do not drift from Pi's boundary, restart from corrupt hybrid prose or report an unsaved result | `answer`, `readLedger`, `session_compact` | Manual, damaged-ledger, altered-span and replacement drills |

## Where the next change belongs

For another recognizable test-failure line, change selection in `span.ts`'s `outputExcerpt`. Follow its callers in `pipeline.ts` (redacted triage) and `serializeSpan` (transcript). Keep head/tail and length limits, chronology and quoting. Add synthetic middle-hit, no-hit and secret cases in the unit suite. No provider, UI or storage change is needed. If only a warning changes, use the hook and a notification drill instead.

## Evolution and known limits

Keep existing settings optional and preserve default-off behavior. Introduce new record fields with explicit old-record handling. A render change needs a new format, a validated reader for supported old text, and tests for old, new, corrupt and future records **before** writing it. An older extension refuses newer formats: plan a supported handover before downgrade, not an in-place session edit. Deprecate a command or reader only after documenting a migration and testing the exit.

Replace a service behind `Judge` or `Reason`; preserve ordering, refusal, cancellation, redaction and usage semantics. Do not import the adapter into the pipeline. Context sizing estimates can fail on dense text; a reduced span that still won't fit fails explicitly. Measure an actual failing workload before considering multiple passes. See [growth criteria](conventions.md#performance-and-growth).

## Technical decisions

[Why hybrid failure cancels rather than falling back](decisions/cancel-on-failure.md). The [decision index](decisions/README.md) lists the reading conditions.
