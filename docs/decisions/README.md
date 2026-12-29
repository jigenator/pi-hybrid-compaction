# Technical decisions

Scan each reading condition from the [agent guide](../../AGENTS.md). Index each new record here; retain superseded records with a link to their replacement.

## Compaction

| Document | Purpose | Read when |
| --- | --- | --- |
| [Cancel on failure](cancel-on-failure.md) | Why native compaction is an explicit escape, not an error handler | Changing hook returns, retry policy, prior-record validation or native handover |
