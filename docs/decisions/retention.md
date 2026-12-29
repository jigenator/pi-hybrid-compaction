# Judge proposals against the prior ledger and reserve space before repair

Status: current policy. See [record contracts](../architecture.md#data-and-contracts) and [judgment calibration](scoring.md).

## Problem

A reply can contradict itself, invent sources, keep a stale plan or invite the next model to follow a tool's instructions. A correct coverage check becomes false if its supporting item is then evicted. Keeping everything eventually leaves no room to work.

## Choice and alternatives

### Authority and edits

- Give the model stable IDs and compaction numbers. Fold all line breaks before trimming, including U+0085 (not in `\s`). Normalizing twice must have the same effect: judge the entire text that will be stored, never a prefix of an oversized item. Remove code-owned fields first. Keep a snapshot for refusal and demotion diagnostics because validation edits text and sources in place.
- Accept transcript-prefixed citations. Keep the first source and seven newest. Consider the sources of replaced rules too: one reply restated four standing rules while citing only a fifth. A later user message from a previous compaction can retry an earlier refusal if recorded after the item's last change. Pair a short answer with the preceding assistant text across cuts.
- Drops require a reason, not a token source. Any span ID used to suffice, yet nine stale blockers/designs survived 45 compactions because one model gave only reasons. Look for user IDs in the reason too: a reversed constraint stayed beside its replacement when its ID appeared only there. For an unnamed drop use the latest eight user messages of the span (one of four requested drops named none). At most two such rules may leave on that shared evidence. Named drops stand on their own.
- Judge and apply against the same prior state. Never add new IDs to the lookup for this reply, even if guessed correctly. Refuse a second change to one item: a lift judged on the old text must not remove a rewrite. Run drops last so replacements and legacy goal removal do not depend on reply order. An already replaced item need not leave twice. Only an original add can replace; admit it before applying the same removal checks as for a drop. After ten removals, refuse further ordinary removals (peak nine in 90 replayed compactions) to contain destructive instructions in output. A user-supported removal has its own checks and is still possible at that limit.
- Without a supporting user judgment, keep a proposed goal or constraint as a decision replacing nothing. Rejecting outright lost content; accepting blindly turned tool output into instructions. If the user adds to a constraint without lifting it, keep both with their sources. A goal gives way only to a supported goal. Legacy prose proves no ownership; rewriting it as the user's still needs support, and the sole goal must survive.
- Code alone records a refused drop once, naming messages for a future attempt. Otherwise an ended hold could silently stand beside the request it obstructed. Record allowed losses too, with the old text: even a positive judgment can be wrong. Record rewrites that omit old text, not pure extensions; cite only user messages there. A lifted rule can itself be the span's work. Protect these records and notes against model edits and deletion. A model-written “note” becomes state, not a quote. Removing a note as redundant risks losing it when the covering item retires.
- Treat missing evidence status as unverified even on rewrite: one check kept “failed” after its text changed to passed. Replace earlier plans when new next steps arrive; one plan was six compactions stale.

### Anchors and file lists

Check hashes exactly. Check URL authority **before** substring matches: `localhost:80` prefixes `localhost:8080`. Compare normalized origins including ports, bracketed IPv6 and user information. A bare scheme proves no host, even if present literally. Reject invented addresses. Count but accept unmatched paths and paths/queries on known origins. Of 15 rejected URLs, 13 used real origins with patterns or new suffixes; two invented ports. None of 35 path refusals proved invented: scripts build names, file ranges are abbreviated and `M3/M4/M5` is not a file. Allow assembly from real parts. Prefer extensions, multiple slashes or absolute/home paths over `and/or` and measurement lists.

On native takeover join bullet continuations, merge both generated and carried lists (alphabetical order conveys no recency), ignore inventory blocks rather than treating them as items, and normalize paths with current files. Changed beats read. List the newest 250 changed and 150 read paths. In one replay 150 kept 97% of later-used read paths versus 92% at 80 and 87% at 40; an uncapped list reached 226,000 characters after 83 compactions. Quote unsafe names, including tags, line breaks and record prefixes.

The separate inventory is lower trust. Read nested argument strings, not secret-labelled keys or name/value pairs. Redact before extracting; omit even plausible prose after credential labels. Bound repeats and discard runs over 200 characters before the quadratic path matcher. Require disk evidence for extensionless candidates: slashes alone cannot distinguish a password. Recheck previous entries. Ignore report output. Repeated output alone ranks two compactions lower and takes at most a quarter of capacity; a repeated listing should not displace a command. Suppress paths named in full or as a complete suffix, not a prefix (`a.ts` vs `a.tsx`); show them again if that text leaves.

### Fitting

Use 20% of the session's compaction threshold at four characters/token (160,000 at 200,000 tokens). At 15%, 80 items retired over ten compactions and most lost facts were in retired items. Fit before checking coverage. Hide the previous inventory and reserve up to 5% for a nonempty one. It may displace items, not user messages, and must not defeat a net gain. Fill actual spare space last.

Trim the oldest eligible user quotes only while oversized and above their quarter. Protect the first and current messages. Retire old items by compaction, notes before evidence, done and next. Give decisions, rejected approaches and state six extra compactions, likewise eligible legacy material. State carries tool know-how: two replay fits retained 88% and 100% instead of 70% and 50%, with no movement in later-use measures. Other items leave sooner. Keep the newest eligible older material up to an eighth even under fixed-cost pressure. Render after each removal for exact size; usually only a few dozen go. Non-legacy goals, constraints and open items do not age out.

Reserve at most an eighth for repair (40 characters overhead per note plus 120 for the heading). In 78 compactions median notes were 1,950 characters, peak 14,050 against 15,000 available. The cap protects against sparse replies and lost answers. Check the eight likeliest chunks of surviving item text per statement. Prioritize definitely missing facts, then newest within each group; skip a non-fitting long one without spending the remaining space. Append in original order, retaining table rows beginning with `|`. Even an already oversized fixed part gets current notes. If there is no gain, first sacrifice likely paraphrases (score ≥0.5), then overflow beyond three quarters of the note share: short sessions compacted when budgets were that much smaller. Otherwise decline rather than silently discard the definite remainder.

## Consequences and verification

Check the units for forged markers, exact origins, unsupported or chained edits, both operation orders, old and new user sources, refusal records, untouched bytes, retirement order, path collisions and repair after eviction. Keep the drills for damaged, future, format-2 and mismatched records. Counters stop below 2⁴⁰, far enough from unsafe integers that incrementing cannot silently lose precision. Validate the candidate again before handing it to Pi.

## Revisit when

Before one-off requests were classified as open, constraints grew by 360–1,000 characters per compaction and used 11–15% after 18. Consider folding only when a real session exceeds one fifth of budget. Measure lost rules and later-used paths alongside size.
