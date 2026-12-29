# Score small requests and keep uncertainty visible

Status: current policy. Figures below are tuning observations from saved examples, not independent validation. See [replay limitations](../../README.md#results).

## Problem

One model wrote 1,500 characters on a span where another wrote 28,000. A model prompted to remove items judged stale dropped finished work. Jev scored the same item 0.98 alone and 0.29–0.75 among 32. Neither service can be the sole keeper of the record.

## Choice and alternatives

### Evidence and prompt

Keep every call's line. Skip null arguments; show all short arguments so a small edit shows what changed. Never repeat the same short input. Escape transcript markers in output. A missed triage answer leaves a routine line, not expanded evidence. An image becomes a short placeholder, but counts as 4,800 characters when checking the gain against Pi's original context. Finished reports bypass scoring and get more room than command output: Pi normally shows them whole and three saved ones scored only 0.16–0.52.

Select middle lines by failure before detail before success, so passing checks and warnings cannot exhaust the space. Search beyond the visible head even on one enormous line; keep the match itself plus up to two following context lines (often expected and received). Charge gaps and line guards, deduplicate, preserve order. Jev gets 600 extra characters; the transcript pays from both ends. Avoid half-surrogates, which providers can reject, and remember that slicing from negative zero gives the whole string. Words miss general measurements and surprises; recalibrate with labelled logs.

Use about 5% of transcript length (Pi summaries grew by 4–8% when they grew), with a 2,000-character target floor for substantial spans, a quarter-span bound for short ones and an eighth-budget ceiling to allow eight compactions. Round in 500s, minimum 500. Repeat rules on both sides: one model lost citation requirements with rules only at the end. Removing “leave notes alone” induced one to drop all 85 notes; both phrasings retaining it dropped none. Test wording on one approved point before a full replay. Demand some recorded work for an assistant/tool span, not just removals, even if repair could help; a user-only span has its quotes. An empty or mostly invalid reply can warrant a second attempt. Count actual changed text, not repairs, code-written records or a close with unchanged text. Warn below half target on substantial spans: one third lost work, whereas a short span may need only a line.

### Questions and missing answers

| Gate | Calibration and fallback |
| --- | --- |
| Durable line ≥0.6 | 90 labelled lines in one session: kept 91% of wanted lines and 24% of the rest, versus 88% and 36% at 0.5 with earlier wording. Missing answer drops the line. Split on every line break and mark cuts. |
| Interim sentence ≥0.9 | Only pure status such as “still running” or “no action needed” selected among 75 examples. Missing answer retains the sentence in a durable line. Keep tables together. |
| Held ≥0.7 | Missing means not held. Repair after fitting, never before. Total outage yields no new durable lines, not a flood of notes. |
| User said ≥0.6 | 106 pairs from three chains: 50 cited rules, 30 paired with different user text and 26 agent items beside same-span users. Kept 50/50 and admitted 6/56. Twelve invented instructions scored ≤0.38. Stricter wording at 0.4 admitted 1/56 but lost five real rules. Missing means no authority. |
| Lift ≥0.5 | Passed 3/3 requested drops and 4/4 drops judged beside the span's last eight messages. Passed 7/11 synthetic lifts and 7/8 pointing at a rule. False passes: 1/110 unrelated later messages, 1/49 last-eight groups, 0/13 synthetic and 0/8 pointing at another rule. Missing leaves the old rule. |

The lift counts above come from saved operations and synthetic cases. Each rule was shown with the cited messages and the other goals and constraints from a replay ledger that held it. The raw counts were saved locally in `liftcal9-scores.json` under `.pi/tmp/review-r4/`, not checked into the repository.

Use the old rule and show other rules newest first (300 characters each, 3,000 total, redacted before cutting). Earlier wording let “that rule no longer applies” lift any rule at 0.88–0.97 even with neighbours shown. Asking about old and new together accepted 7/8 lossy rewrites. A separate relevance question rejected every real drop. Implicitly ending a wait by answering “Black. Go ahead” can still be missed; the rule stays with a note. Trim large citation groups around 20,000 serialized characters, favouring origin for additions and recency for lifts. Count unanswered questions even when too large or blocked. See [retention](retention.md) for the consequences of a yes.

### Pool and failure ordering

One judge per compaction, one shared pool across concurrent batches and both attempts. Live uses 24 slots (several chains ran at that level without refusal) and a hard 20,000 cap versus peak 1,404 observed. Leave bodies over 60,000 bytes unanswered rather than risk a malformed request at the library's 65,536 limit. Retry transient failures once after a second. An unreadable response is unanswered, not a permanent outage. A reasonless rejection is not the latched refusal. After 16 failed attempts share one probe five seconds after the last failure; give up only the affected batch on a failed probe. Release waiters even if another request met a refusal during the wait. Race the refusal against a deadline signal in tests: stranded requests have no other event to wake them. An interrupted wait reaches the cancelled request immediately.

Statement scoring overlaps triage and reasoning. Observe failures immediately, check for refusal before paying for reasoning and again before provider retries. A permanent refusal outranks an unusable reply, cleanup cancellation or deadline, even while siblings drain. Stop admitting work, abort outstanding requests and wait before retrying. Per-call cancellation must not poison the judge.

## Consequences and verification

Unit scores use state text: shared longer words with **user** text indicate support, a reversal alongside one indicates a lift. Inspect the prompts too. Give concurrent batches enough slots to admit all requests: otherwise a refusal at admission can hide a missing check before reasoning. Test simultaneous batches with all slots available, refusal while a sibling is out, refusal on request 17 during a probe, 24 simultaneous transient failures, recovery on a later call, oversized bodies and cancellation after admission. The sequential retry test sends five questions in seven requests. Requests 2 and 5 time out; their retries get HTTP 503 and a valid answer respectively. Request 7 returns an unreadable reply and must not trigger an eighth request.

The live loader instead spends about ten real requests with scripted reasoning. Its second rule is deliberately unrelated: permission to change a public API beside a rule about changes outside `src` scored 0.38–0.74 in nine asks. Check for missed answers, not just a surviving rule. A cancelled Pi result alone does not give the cause; inspect the hook notice.

## Revisit when

Recalibrate on a model or prompt change. Compare new sessions, not just the tuning sample. Get separate approval for every paid check.
