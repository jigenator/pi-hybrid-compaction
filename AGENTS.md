# Agent guide

This Pi extension carries a structured record across compactions. Models propose and score changes; code owns the ledger.

## Critical engineering rules

- Preserve who said what. Never promote tool output to user instructions or treat an unreadable hybrid ledger as prose. Check [record invariants](docs/architecture.md#critical-invariants) with the forgery and damaged-ledger tests.
- Fail a hybrid attempt by cancelling, not by handing Pi an unintended fallback. Keep the explicit native exit. See [failure handling](docs/architecture.md#representative-flows) and the cancellation drills.
- Keep sessions, credentials, machine paths and replay output out of commits. Never run paid checks or send session data without explicit approval. See [validation boundaries](CONTRIBUTING.md#full-validation-sequence).

## Read for the task

Scan the map below and the [decision index](docs/decisions/README.md). Read each matching guide or record before changing its area, not every manual for every task.

| Task | Read before changing |
| --- | --- |
| Code or tests | [Module map](docs/architecture.md#system-and-module-map), relevant [conventions](docs/conventions.md#module-and-dependency-rules), [checks](CONTRIBUTING.md#full-validation-sequence) |
| Record, retry or fallback | Also [data contracts](docs/architecture.md#data-and-contracts) and [compaction decisions](docs/decisions/README.md#compaction) |
| Command or notification | Also [UI states](docs/design.md#ui-states) and [user instructions](README.md#use) |
| Lint or CI | [Tooling policy](docs/conventions.md#dependencies-and-generated-output) and [setup](CONTRIBUTING.md#toolchain-and-setup) |

## Where work belongs

| Change | Start here | Boundary |
| --- | --- | --- |
| Evidence excerpt | `src/excerpt.ts` | Check both triage and transcript; their redaction differs. |
| Source or retention rule | `src/operations.ts`, `src/budget.ts` | Check callers in `src/pipeline.ts` and the persisted format. |
| Provider refusal or cancellation | `src/judge.ts`, `src/pipeline.ts` | Only `src/extension.ts` translates the live outcome to Pi. |

## Implement and verify

Trace consumers first. Reuse established behavior, not [adoption gaps](docs/conventions.md#adoption-gaps).
Follow the contributor sequence and report passed, failed, skipped and not-run checks, with missing prerequisites.

## Supporting documents

Keep one row per guide or index; list individual decisions in their index.

| Document | Purpose | Read when |
| --- | --- | --- |
| [README.md](README.md) | Installation, use, disclosure and results | Checking user-visible behavior or benchmark claims |
| [CLAUDE.md](CLAUDE.md) | Runtime import of this guide | Checking agent configuration |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Setup and verification | Preparing, changing or validating the project |
| [CHANGELOG.md](CHANGELOG.md) | Release notes | Checking shipped versus unreleased changes |
| [Mission](docs/mission.md) | Goals, limits and trade-offs | Deciding product scope or success criteria |
| [Conventions](docs/conventions.md) | Rules, examples and checks | Writing or reviewing code, tests or tooling |
| [Architecture](docs/architecture.md) | Modules, flows and contracts | Tracing behavior or changing dependencies or data |
| [Design](docs/design.md) | Terminal experience and recovery | Changing commands, notifications or status |
| [Technical decisions](docs/decisions/README.md) | Trade-offs by area | Scan on every task and read matching records |
