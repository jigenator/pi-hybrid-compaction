# Technical decisions

Scan each reading condition from the [agent guide](../../AGENTS.md). Index each new record here; retain superseded records with a link to their replacement.

## Compaction

| Document | Purpose | Read when |
| --- | --- | --- |
| [Cancel on failure](cancel-on-failure.md) | Why native compaction is an explicit escape, not an error handler | Changing hook returns, retry policy, prior-record validation or native handover |
| [Disclosure and attribution](disclosure.md) | Redaction order, scanner isolation and author boundaries | Changing excerpts, scanner, tool answers or goal prompts |
| [Retention](retention.md) | Authority, anchoring, file lists and budget evidence | Changing operations, rendering, fitting or repair |
| [Scoring](scoring.md) | Calibration, prompt design, concurrency and unanswered questions | Changing questions, model, prompts, triage or retries |
