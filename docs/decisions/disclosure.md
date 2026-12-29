# Redact whole inputs and keep attribution separate

Status: current policy. Examples and measurements here and in the other compaction decisions are historical development observations, not fresh benchmarks. See the [disclosure and known misses](../../README.md#what-is-sent-where).

## Problem

A tool can print a fake user message. A context edit can remove an answer while leaving the original details. A cut can separate a password from its label. The live model, Jev and the record need different views of the same text.

## Choice and alternatives

**Before extraction.** Pi hands the hook a projection and a boundary. Count context once, including a split turn. Never turn excluded `!!` output into context. An ordinary `!` command, cancellation, exit status, extension notice or branch summary is context, not user speech. Results follow their calls; flush unanswered calls at the next user/assistant message and at the end so interrupted work keeps its place. Include nested script calls in file tracking. Pi can also know about unanswered edits and a bridge's own work that no result names.

**Question tools.** Keep the tool's entire response as a tool result. In three replay chains a goal change citing such a response was refused: the user's actual answer deserves its own citation. Quote just the selected labels, typed answers and notes under the questions, without counting the response twice. The question, not the last assistant message, is the context for “Remove it”. Flatten agent-authored labels and questions (including U+0085) so they cannot open a new record line.

Require a paired, named, successful call, matching tool name, explicit non-cancellation and the exact visible envelope built from the details. Even an edit to a preview, an extended note or an old answer still visible elsewhere breaks agreement. Mirror `buildQuestionnaireResponse` from `rpiv-ask-user-question`'s `tool/response-envelope.ts`: one answer per index in order, previews, notes, global note, typed-answer advice and closing. Check the actual call too: normalize CRLF and stray CR as the tool does, compare question, index, offered label and preview, and require permission for multi-select. An empty label can be offered; a missing label is different. A global note alone requires a real question. Declined questionnaires can contain unseen notes. Do not credit them. Another shape stays tool output until its contract is supported.

**Goal prompts.** The agent can supply a wait reason that resembles a prompt opening. For a final pi-goal marker take the first opening, or the entire message if none, as extension context. Keep preceding user text even without a line break. An image or more text after the marker, or a missing marker, leaves the whole message as user text. Trying to save the objective separately misattributed agent text in three reviews; pi-goal already supplies it each turn. The wording dates from 0.58; test installed prompt builders and continuations on upgrades.

**Jev only.** Scan once locally while names and values are together. Feed named strings through stdin, not images or provider signatures; arrays retain the parent name. Use `/`, PATH and HOME, default rules, no project overrides, inline allow tags or base64 decoding. Never echo scanner output or errors that can quote input. A failed start can also break stdin; the callback reports it. Kill stalled scans. Reject short matches, digits and plain lowercase words: service rules can take IDs or “Bearer development”, thereby disqualifying real goals. Match raw, whitespace-folded and JSON-escaped forms, longest first because one key can contain another.

Run built-ins **before** those exact replacements: a space inserted in `scheme://key:password@host` hides the adjacent password. Apply before cutting text, then recursively at dispatch, retaining the judge's live refusal. Keep blanks in repair notes, but not in user quotes or the reasoning transcript. A rule changed by redaction is neither granted nor lifted: two different addresses can look identical once blanked.

- A complete private key ends at its END line. For a truncated one consume subsequent key lines, not everything after them. Keep provider tokens, webhooks, Bearer and Basic distinct. Basic credentials can be short and digitless; distinguish ordinary words by case and base64 characters. URL passwords need no username; schemes can be mixed case.
- Start at the telling part of an assignment name. Avoid token counts, digits alone, identifiers and code like `apiKey = process.env.KEY`. Require a digit for ambiguous values. A quoted password or uppercase environment assignment can be unambiguous without one (minimum six characters). Respect opposite and escaped quotes and backslashes. Stop at the matching unescaped quote or line break. Consume plain runs atomically via lookahead: a character-at-a-time scan of an unterminated 200,000-character value took 36 ms.
- Exclude git remotes, package versions and scaled asset names from email matching. Bound scheme, name and digit lookaheads; start three-part tokens at run boundaries. Unbounded scans took 1–8 seconds on 200,000 unbroken or hyphenated characters.

## Consequences and verification

Run forgery, prompt and question tests, including edited answers, missing calls, empty options, previews and notes. Check a synthetic secret spanning output 700, command 300, user text 500, statement 800 and the closing quote beyond 300 in a neighbouring rule. Compare unredacted and redacted judgments. The scanner drill covers unlabelled repetitions, project config, inline allows, folded keys and process termination. Keep fake credentials in pieces where a whole example would trigger hosting-provider push protection. Check both matches and near misses, including long slugs, assignments, escaped quotes and nine megabytes of adversarial text.

## Revisit when

If the tool changes its envelope, answers in the new format stay tool output until the copy matches again. Recheck the marker on pi-goal changes. Reconsider decoding only when the scanner can locate the original encoded text. Pattern blanking cannot guarantee secrecy, especially for path-shaped values; see [inventory policy](retention.md).
