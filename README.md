# pi-hybrid-compaction

An experimental [Pi](https://pi.dev) extension that replaces Pi's compaction with a structured record.

Pi's own compaction asks a model to rewrite the whole summary each time, so details can fade a little with every pass. Here
the memory is a ledger of short items: goals, constraints, decisions, facts, evidence, and your own messages quoted
(very long ones are shortened). A model only proposes changes. Code applies them, checks them, and carries everything else
forward unchanged. A second model, [Jev](https://typesafe.ai), judges what is worth keeping and whether a rule really came from you.

**Status: early.** It has been tested on replays of three long sessions, and its author has only just started using it day to day. Use it where you can see its messages.

## Install

```bash
pi install git:github.com/jigenator/pi-hybrid-compaction
```

You also need:

1. **A Jev key.** Install `npm:pi-typesafe` and run `/typesafe login`, or set `TYPESAFE_API_KEY`. Jev usage is billed to your account.
2. **[gitleaks](https://github.com/gitleaks/gitleaks) on your `PATH`** (tested with 8.30.1). Optional but recommended: it finds API keys to blank
   before anything goes to Jev. Without it only the built-in patterns are used, and each compaction says so.

Then turn it on, for one project in `.pi/settings.json` or everywhere in `~/.pi/agent/settings.json`, and run `/reload`:

```json
{ "hybridCompaction": { "enabled": true } }
```

It does nothing until then. If other packages also handle compaction, keep this one after them in the `packages` list.

| Setting | Default | |
|---|---|---|
| `enabled` | `false` | Turns it on |
| `model` | the session's model | `"provider/id"` of the model that writes the record |
| `reasoning` | `"medium"` | Its reasoning level |
| `automaticRetrieval` | `false` | Experimental: send a task-specific view of the record, including earlier evidence. |
| `groupFileLists` | `false` | Experimental: group adjacent file names by directory in model requests. |
| `compactCitations` | `false` | Experimental: omit spaces between source IDs in model requests. |

## Use

`/compact` and automatic compaction work as before, and each one ends with a line saying what was kept.

- `/hybrid-compaction` shows its state.
- `/hybrid-compaction native` compacts once with Pi's own summarizer.

If a compaction fails, it says why and changes nothing. It never quietly falls back to Pi's summary. After three failures in a row, automatic
compaction pauses until you act, with one new try every 30 minutes. In print and JSON mode Pi compacts as usual.

**To stop using it:** run `/hybrid-compaction native` in each session it has compacted, then set `enabled` to `false` or remove the package.

### Experimental automatic retrieval

Set `hybridCompaction.automaticRetrieval` to `true` and run `/reload`. On a supported interactive request, the session model gets all saved user quotes, current work, goals, constraints, open items, next steps, decisions, rejected approaches, failed or unverified evidence and any item with recognized testing limits. Older items are selected locally from the latest request, not by another model call. File lists are grouped by directory and some source citations are hidden. Asking for source IDs shows the citations of selected items.

**Disclosure:** The session model can also receive earlier assistant reports, tool excerpts and retired outcomes from the active branch that were not in the saved summary. Reports and tool text are scanned locally before excerpting. Redaction can miss secrets. Old reports may be stale and do not establish permission. Selection can miss a fact even when the full record has it; ask about the specific task or turn the setting off and reload to restore full context. The size report still measures the full saved record. If scanning fails or Pi records a context edit after the cut, the request uses the full record without retrieval. Short confirmations such as “continue” also use the full record. Changing the question can change the beginning of the request and reduce prompt-cache reuse. The first request after a cut may be slower while gitleaks runs.

This does not change Pi's recent-message setting. The separate `compaction.keepRecentTokens: 7000` experiment keeps less verbatim history than Pi's default 20000 and can lose details. That setting also affects native compaction; do not change it solely to enable retrieval.

### Experimental list formatting

For list formatting **without** selective retrieval, leave `automaticRetrieval` off, enable either or both settings inside `hybridCompaction` and reload. On supported interactive requests:

- `groupFileLists` shows `>src/{a.ts,b.ts}` instead of separate lines for `src/a.ts` and `src/b.ts` when grouping makes the lists shorter. Groups can nest. The model can still misread a path.
- `compactCitations` shows `(abcd1234,ef567890)` instead of `(abcd1234, ef567890)`. Every source ID stays visible in full. Nonstandard source lists are left alone.

All prose, including evidence and user messages, stays intact. This runs locally without another model call. The saved record, compactor, kept messages and native handover are unchanged. The size report still measures the saved record. Disable both settings and reload to send the original lists.

## What is sent where

- **Jev's host** (`api.typesafe.ai` by default) gets excerpts of the session. Known key formats, labelled passwords and e-mail addresses are blanked first.
- **The model that writes the record** gets a shortened transcript with nothing blanked, as with Pi's own compaction.
- **gitleaks** runs on your machine.

Blanking works by pattern and will miss some secrets. Known gaps: `curl -u name@host.com:password`, some values with escaped quotes, and
passwords with nothing nearby that marks them as one. Don't use this on sessions where that is unacceptable.

## Results

Three real sessions were replayed at every point where Pi had compacted, 46 compactions in all. One run each.

| | Facts kept (hybrid / Pi) | Names and paths kept (hybrid / Pi) | Median time (hybrid / Pi) |
|---|---|---|---|
| Session A | 98% / 88% | 86% / 72% | 129 s / 315 s |
| Session B | 96% / 63% | 86% / 64% | 70 s / 251 s |
| Session B, switched on midway | 76% / 62% | 79% / 53% | 70 s / 422 s |
| Session C | 100% / 91% | 87% / 75% | 92 s / 349 s |

Read these with care:

- Facts are judged by Jev, which the extension also uses to decide what to keep. Names are found by the same code that builds its path list.
- The settings were tuned on these sessions; there is no unseen test.
- Pi's side is the summary the original session wrote, sometimes with a different model. Its times come from the session log and may include waiting.
- The hybrid record was larger than Pi's summary at 34 of 46 points.

The context shrank by about 75% per compaction in sessions A, B and C, against 77% for Pi. The hybrid figure is an estimate from the size of its record.

**Switching on midway** starts from Pi's last summary: whatever Pi had already dropped stays lost, and out-of-date entries can carry over.
New sessions avoid this.

### Which model writes the record

Six models replayed the same sessions, all at medium reasoning. Each cell lists sessions A / B / C. Facts were judged again for this table,
so Pi's score for session B is 65% here and 63% above.

| Model | Facts kept, % | Names and paths kept, % | Median seconds | Rules kept in B | Old to-dos in B |
|---|---|---|---|---|---|
| Claude Fable 5.2 | 100 / 98 / 99 | 85 / 87 / 87 | 102 / 77 / 76 | 29 | 0 |
| GPT-6.3 Astra | 98 / 98 / 100 | 86 / 91 / 87 | 129 / 79 / 92 | 21 | 0 |
| Claude Opus 5.6 | 99 / 96 / 98 | 85 / 86 / 87 | 71 / 70 / 50 | 26 | 3 |
| Claude Sonnet 5.6 | 99 / 94 / 98 | 85 / 86 / 86 | 63 / 48 / 44 | 20 | 1 |
| GPT-6.2 Sol | 100 / 100 / 99 | 86 / 87 / 88 | 157 / 93 / 105 | 5 | 1 |
| Claude Sonnet 5.5 | 100 / 100 / 98 | 85 / 84 / 85 | 36 / 23 / 25 | 4 | 13 |
| Pi's own summary | 88 / 65 / 91 | 72 / 64 / 75 | 315 / 251 / 349 | – | – |

Every model beat Pi, and the scores barely separate them, partly because a check adds back reported facts that a model left out.
The last two columns show some of what that hides, after 18 compactions in session B: how many of the user's standing rules were still recorded as
rules, and how many to-dos had gone untouched for more than two compactions. These are counts, not scores.

- **Suggested, all at medium:** Claude Fable 5.2 or GPT-6.3 Astra for the best records, Claude Opus 5.6 for a faster one of similar quality.
- **Claude Sonnet 5.5** is the fastest and scores well on facts, but kept few rules and left the most old to-dos.
- **Reasoning level** changed the time far more than the scores: on session A, every model and level kept 98–100% of facts and 84–88% of names.
  Low and high were tested on that session only.

| Session A, median seconds | Low | Medium | High |
|---|---|---|---|
| Claude Fable 5.2 | 89 | 102 | 149 |
| GPT-6.3 Astra | 121 | 129 | 150 |
| Claude Opus 5.6 | 63 | 71 | 88 |
| Claude Sonnet 5.6 | 53 | 63 | 89 |
| GPT-6.2 Sol | 145 | 157 | 168 |
| Claude Sonnet 5.5 | 30 | 36 | 96 |

These are single runs too, so a gap of a few points may be chance. Several replays ran at once, so times are approximate.

### If you set a fixed model

Its context window can be smaller than your session's, because it gets a shortened transcript: sessions compacted at about 400k tokens
needed up to about 125k. Much larger sessions may not fit, and compaction then fails with an error. To make a 1M-token model compact at 400k,
set this in `~/.pi/agent/settings.json`, once for each model you use:

```json
{ "compaction": { "modelOverrides": { "provider/id": { "reserveTokens": 600000 } } } }
```

## Limits

- Developed on Pi 1.12.0 and Linux.
- Project rules can outlast newer work but still age out. A conflicting number can leave both the evidence and the agent’s report in the record; check the source before relying on either.
- A very short compaction can be declined as "too little to compact" when the record is nearly full.
- Hybrid compaction stands aside for models whose bridge only passes on the start of a record, such as Antigravity's.
- A password that looks like a file name can end up in the record's list of paths.

## Development

See [Contributing](CONTRIBUTING.md) for setup, lint, type checking, offline tests and the separate paid checks.
The [architecture guide](docs/architecture.md) follows a compaction from Pi's hook to the saved record.

## License

MIT
