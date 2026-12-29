# Engineering conventions

## Project profile

Target standard for this single-package, strict TypeScript Pi extension. Scope: manifest, compiler and lint configuration, CI, `src/` modules, replay consumers and representative tests. Not a dependency audit or a live run. Use [Contributing](../CONTRIBUTING.md) for exact commands and prerequisites. **Review** means a human check, not an automated gate. Existing gaps are listed below.

## Engineering principles

| Rule | Example and reason | Check |
| --- | --- | --- |
| Progressive disclosure | Route a retention fix from [AGENTS.md](../AGENTS.md) to the ledger contract and tests, not the terminal manual. Keep the privacy and paid-call limits visible at entry. | Review: trace a retention fix and a status change separately; check the map and decision index for missing routes. |
| YAGNI | Keep one `Reason` function for a completion. A hypothetical third provider doesn't justify a registry. Record a measured limit and revisit condition instead. | Review: name the current caller or observed failure that needs each new option, layer or dependency. |
| KISS | Use `structuredClone` for the working ledger as `compact` does. Shorter code that mutates the saved input is not simpler recovery. | Review the direct alternative and run the untouched-item and failure tests. |
| Single source of truth | Both live and replay call `compactSpan`; keep the operation there. Link to the contributor sequence instead of copying command lists. | Review all callers of a changed rule. One behavior or command change should have one owner. |

## Module and dependency rules

Follow the [module map](architecture.md#system-and-module-map). Import named capabilities from their owning relative `.ts` module and use type-only imports for types, as `operations.ts` imports `type Item` and `oneLine` from `./items.ts`. The Pi entry point is the default export of `extension.ts`, not a barrel of helpers.

- Keep Pi UI, credentials, subprocesses, process exit and replay file writes out of reusable compaction decisions. Inject `Judge` and `Reason`; the pipeline and `judge.ts` both use `HardFailure` from `contract.ts`. Keep dependencies on the adapter out of both the pipeline and the contract. **Review:** trace imports both ways, including replay; pass collaborators explicitly, not via a new `shared` module.
- Use declared package APIs for runtime dependencies. Don't depend on private Pi session methods in production. **Review:** compare imports to `package.json`; keep any private compatibility probes isolated in version-checked tests.

## Placement and naming

Use lower-case capability names like `src/span.ts` and named verbs like `extractSpan`. Keep validation with the data it protects. Don't start a `utils`, `helpers` or `managers` collection. Put a new record reader beside the current reader, with a synthetic old record in the matching contract suite, not a standalone script that rewrites sessions.

Colocate `*.test.ts` units beside their subject in `src/`. Keep cross-functional drills and the separate paid loader in `test/`. The manifest excludes unit files from publication. Group new cases by capability; keep small synthetic fixtures with the tests. **Review:** verify the manifest runs the suite, the package dry run excludes fixtures, and a new script cannot accidentally run in the offline loop.

## Functions, APIs, and abstractions

Give each function one operation, explicit inputs and a clear result. `applyOps` mutates its working ledger and returns applied/rejected information; callers must account for both. Keep such effects visible. Extract when consumers need the same semantics or testing requires unrelated setup, not at a line limit. Live scanner failure warns while replay stops: don't merge those policies. **Review:** trace success and failure at each consumer, and justify any new factory or interface over a direct function.

## Types and validation

- Treat session JSON, tool details, model replies and scanner output as untrusted. Narrow `unknown` where read, validate required fields and distinguish missing, null and empty values. `parseOps` verifies the envelope, **not** individual operations. `applyOps` still has to reject invented sources. **Existing checks:** strict typecheck, anti-slop's chained assertion and widening rules, malformed-reply and invented-anchor tests.
- Use concrete contracts downstream. An assertion is not a validator. Don't replace `unknown` with `any` or remove `typeof` checks to satisfy lint. Tool arguments and judge state use the SDK's `JsonValue`; check individual fields in type guards. **Review:** justify assertions at the narrowed boundary. `allowInTypeGuards` permits runtime `typeof` there, not in ordinary functions.
- Preserve omitted properties, item order, IDs and escaping across JSON round trips. A path cannot open a new user line. **Existing tests:** path forgery and saved-ledger drills. **Review:** compare old and new renders against the [format contract](architecture.md#data-and-contracts).

## Errors and diagnostics

Preserve a safe cause and operation context. Translate failures once at the adapter, not by logging at each layer. Use `HardFailure` kinds only for their [defined recovery paths](architecture.md#representative-flows); a permanent refusal is not a missing score. Report safe counts and reasons, not raw requests, scanner stderr, credentials or rejected operations. `findKeys` deliberately hides child output. **Existing checks:** refusal and outage tests; review provider messages for private text.

Don't detach failing work. `compactSpan` aborts and drains judge requests. Observe statement scoring immediately, race the original promise before reasoning and propagate late rejection at repair. **Existing checks:** landmines `no-silent-catch`, cancellation and late-refusal tests.

## State, I/O, and migrations

Let Pi append the record. Start each attempt from the same prior state, preserving operation identity from scoring to application. Don't retry a partially mutated ledger or pay for another reply after a permanent refusal. Keep retry budgets shared where the [live contract](architecture.md#data-and-contracts) requires it. **Existing tests:** second-attempt, one-change-per-item and cancellation cases.

Change the schema, reader and renderer together. Check the branch and validate the proposed record before returning it; never repair an unsupported format by silently treating it as native prose. **Review:** test old and future versions, interrupted writes, non-destructive recovery and the native exit before changing a writer. See [evolution](architecture.md#evolution-and-known-limits).

## Tests

Start at the lowest reproducing layer. In [pipeline.test.ts](../src/pipeline.test.ts), inject deterministic scores and replies and assert actual prompts, state and failures. Prefer an admission or abort signal over a sleep. Never mock the module under test. **Existing lint:** `no-module-mocking`, `no-fixed-sleep`, `no-conditional-expect`; they cannot establish that an assertion covers the right result.

Add a [session drill](../test/extension.drill.ts) for hook contracts, UI or persistence across compactions. Use isolated sessions and clean temporary resources even on failure. Reserve the [live loader](../test/live-load.mjs) for an approved end-to-end boundary check; it is not an offline fixture. **Review:** show a regression fails before and passes after when feasible, and report untested boundaries separately.

## Dependencies and generated output

Prefer the platform, then an installed library, before adding a dependency. Require a concrete missing capability and check runtime support, license, network access, file reads and install scripts. Pi supplies its own peers; lint plugins are development code, never runtime imports. Keep Oxlint and its direct plugin API pinned together. For a vendor refresh follow the [upstream record](../tools/oxlint/anti-slop/UPSTREAM.md), retain notices and review any new rule before enabling it.

Regenerate `bun.lock` through Bun; don't edit generated resolutions by hand. Don't commit replay output, sessions or `.pi/` state. Keep caller contracts in exported TSDoc and trade-offs in the indexed decisions. Use `WARNING:` only for recurring hazards and `SAFETY:` for a specific assertion invariant. Do not introduce a formatter or lint suppressions. **Checks:** inspect the lockfile diff, run the [validation sequence](../CONTRIBUTING.md#full-validation-sequence) and review package contents.

### Lint policy

[Oxlint config](../.oxlintrc.json) keeps native defaults plus `oxc/no-accumulating-spread`. The 18 generic anti-slop rules and 33 of 34 landmines rules across all five categories are errors. No file overrides, per-file allowances or inline suppressions. Both spacing rules apply. Infer implementation returns; use a typed binding or `satisfies` where a contract matters. The default source limits are 500 lines, six exports and 20 source files per directory. Split by responsibility; include new production modules in the source fingerprint in [replay.ts](../replay/replay.ts).

Only `landmines/package-scripts` is off. Version 0.5.0 accepts extra names but still bans direct Bun and Node entry points. The offline drills, paid replay and live loader are repository programs, not vendor CLIs. Preserve the documented commands and their separation; revisit if upstream supports this use case. Review new scripts for cost and data exposure.

## Performance and growth

Keep scans bounded and concurrency explicit. `outputExcerpt` can see unbroken 200,000-character inputs; the CPU-time test budgets a second of process work, not runner wall time. `likely` limits live fact comparisons; `replay/held.ts` compares every fact with every chunk. Measure counts, peak memory, stage timings and unanswered requests on comparable synthetic workloads before adding a cache, worker or service. Paid measurements require separate approval.

Non-legacy constraints can accumulate. The [retention decision](decisions/retention.md) records a trigger: revisit folding only if constraints exceed a fifth of a real session's budget. **Review:** measure retained user rules and record size together; speed or smaller output alone cannot establish success.

## Adoption gaps

These are proposed next changes and checks, **not implemented gates**.

| Current gap | Next change | Proposed check |
| --- | --- | --- |
| Some provider messages reach `ctx.ui.notify` through `e.message`; pattern blanking is incomplete. | Define safe diagnostics at the provider boundary without losing failure kind, service or useful status. | Inject a sentinel in an error and inspect UI, saved details and retry outcome. |
| `readLedger`, tool handling and reply processing still use `any` and casts; replay trusts a parsed seed ledger. | Narrow one boundary at a time and validate a seed before continuing a chain, without relaxing old-format checks. | Exercise malformed fields, duplicates, future versions and mismatched summary text using synthetic records. |
| A clean install lacks global types, Pi and pi-goal. Units aren't typechecked; drills depend on a private Pi method and timed waits. | Make test prerequisites reproducible and explicit, then typecheck units and use observable completion where possible. | In a clean environment, run all suites with no skips and compare counts before extending CI. |
| Replay shares redaction and the Jev default but repeats live context arithmetic. | When either policy changes, isolate just the common calculation; keep focus costs, file sources and scan failures explicit per caller. | Compare live and replay budgets with and without prior memory and focus, plus redaction before truncation. |
