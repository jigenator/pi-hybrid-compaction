# Contributing

## Toolchain and setup

Work from the repository root. Use Bun 1.4.5 and Node 26.13.1 to match [lint CI](.github/workflows/lint.yml). The package's runtime floor is Node 22.19; lint also needs a Node version supported by its JS plugins and Babel. Pi loads TypeScript directly. There is no build or formatter step.

`bun install` fetches dependencies and populates `node_modules/`. Use `bun install --frozen-lockfile` to reproduce CI without updating `bun.lock`. This is enough for lint, **not** the full suite. For the current Linux test setup:

- Put the checkout two directories below home. [tsconfig.json](tsconfig.json) resolves Pi through `../../.bun/install/global/node_modules`. The pinned `@types/bun` dev dependency supplies `bun:test` and pulls in Node types locally. The drills expect `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` in Bun's global modules. They assert Pi **1.12.0** because they use private session behavior. Recheck that behavior before changing the assertion.
- The prompt contract test imports `prompts.ts` and `markers.ts` from `$HOME/.pi/agent/npm/node_modules/@narumitw/pi-goal/src` (tested with 0.59.0). A missing installation fails the suite, not a skip.
- Put `gitleaks` (tested with 8.30.1), `pgrep` and a POSIX shell on the test machine. The scanner is optional in use but exercised for real in the drills. Allow executable temporary files. Use a disposable temporary directory for test runs; drills create isolated agent directories and a scanner stub that can remain afterwards.

## Fast loop

After installation, run `bun run lint` and a focused check such as `bun test src/pipeline.test.ts -t 'middle lines'`. For all unit cases use `bun test src/pipeline.test.ts`. Neither runs the Pi session drills. For a single drill, use `NODE_PATH=$HOME/.bun/install/global/node_modules bun test/extension.drill.ts 'a manual compaction'`. Check the count: a nonmatching filter can run zero drills.

## Full validation sequence

Source: [package scripts](package.json), [typecheck inputs](tsconfig.json) and the workflow above. CI runs only the frozen install and lint on pull requests and pushes to `main`.

| Order | Directory | Command | Prerequisites and effects | Coverage |
| --- | --- | --- | --- | --- |
| 1 | Root | `bun install --frozen-lockfile` | Registry or cache; installs local packages | Locked dependency graph |
| 2 | Root | `bun run lint` | Runs local and third-party lint code, no fixes | Oxlint defaults and [plugin policy](docs/conventions.md#lint-policy); warnings fail too |
| 3 | Root | `bun run typecheck` | Global Pi packages above; `bunx` may fetch TypeScript 5.9; no emit | `src/*.ts` including `src/pipeline.test.ts`, `replay/*.ts` and the drill, not the live `.mjs` loader |
| 4 | Root | `bun run test` | Prerequisites above; in-memory sessions, scripted providers, local subprocesses, no paid calls | Bun unit suite, then offline Pi drills only if units pass |
| 5 | Root | `npm pack --dry-run` | npm; inspect the file list, no publish | Package manifest, license, README, changelog and production `src/` only; no tests |

Report **passed**, **failed**, **skipped** or **not run** for each. A skipped prerequisite, zero matches or lint-only CI is not a full pass.

**Paid checks are outside this sequence.** Get explicit approval for the data, destinations and cost first. With Pi and Jev credentials available, `bun run check:live` exercises [Node loading](test/live-load.mjs) and real Jev against scripted content; consider it before installing or after a Pi or pi-typesafe upgrade. It uses the global Pi location or `PI_PACKAGES` pointing at the `@earendil-works` directory. For an approved session file and configured provider/model ID, `bun run replay "$SESSION_FILE" --models "$MODEL"` also needs model access and gitleaks. Set both variables first. It sends excerpts to Jev and a reduced transcript to the model, reads the session and writes sensitive reports and replies under ignored `replay/out/` by default. Inspect failed rows even on exit zero. The coverage and truth scripts also call Jev. Never commit inputs or outputs.

## Making a change

Trace the [flow and callers](docs/architecture.md#representative-flows). Reproduce a bug with the smallest synthetic example before fixing it. Run the fast loop, then the full sequence. Check both the stored data and the user's view when a boundary changes.

## Refactoring

Separate structural work from behavior changes. Characterize the old contract, migrate callers through one existing seam where possible, compare outputs and failure paths, then remove unused paths. Don't mix a record format change with cleanup.

## Review checks

Check dependency direction, compatibility, malformed inputs, cancellation, redaction, side effects and regression coverage against the [conventions](docs/conventions.md). What current need pays for each addition? Would a direct function work? Is a rule or command now defined twice? Can the next contributor find it from the [agent guide](AGENTS.md)?

## Keeping docs accurate

Update this sequence with tooling changes, conventions with engineering practice, architecture with modules or contracts, and design and README with user behavior. Update the supporting-document map and applicable indexes when guides change. Check `.gitignore` too: only named guidance files under `docs/` are tracked by default.
