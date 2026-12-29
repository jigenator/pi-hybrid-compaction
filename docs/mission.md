# Mission

## Users and problem

People working through long Pi sessions need the next turn to remember the original task, decisions, evidence and limits. Rewriting a summary from prose can gradually lose details or turn something the agent proposed into an apparent instruction.

## Goals and non-goals

- Keep user words distinguishable from reports. Carry untouched ledger items forward unchanged, check proposed edits and surface lost coverage.
- Make room for further work. Compare retained facts and paths **alongside** record size, time, stale tasks and user-rule errors. The [published replays](../README.md#results) are observations from tuned sessions, not independent guarantees.
- Do not promise complete recall, recover facts already lost from native summaries, replace session history or silently switch summarizers after failure.

## Constraints

Stay opt-in, respect Pi's kept boundary and leave a deliberate route back to native compaction.
Two services may receive session content and incur charges. Pattern redaction is incomplete and the reasoning transcript is not scrubbed; see [what is sent where](../README.md#what-is-sent-where).
Acceptable latency, cost and retention targets on unseen workloads are not established.
