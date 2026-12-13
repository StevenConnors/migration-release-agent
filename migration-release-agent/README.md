# migration-release-agent

Grok investigates the invoice conversion and prepares a review artifact. The agent has no tool for deploying, approving, posting or merging. Run it from a **trusted checkout** of this repository; `./demo` adds the reviewed app at `../.app-checkout`, pinned to the demo PR's base commit. Never start the host from an incoming PR checkout.

From this directory, after `npm ci` and `npx agent-sdk login`, connect the channel with an authorized GitHub account. It requests Cursor's `pr-write` tier because the `read` tier cannot read repository files; the agent never writes to GitHub:

```sh
npx agent-sdk serve --dir . --cursor-events --repo StevenConnors/demo-db-migration
```

`bot/channels/github.ts` handles non-draft opened, updated, ready and reopened events for the one-file exercise. It pins the current base and head, rejects forks, unexpected paths and different SQL, and deduplicates revisions. It does not retroactively process past events. Use the root `./demo migration --github --ui` to revisit the [original request](https://github.com/StevenConnors/demo-db-migration/pull/2) with the saved solution instead.

## Opt-in PR review comments (`GITHUB_POST_REVIEW=1`)

By default, GitHub turns run silently and only stage a local review artifact. To have `bot/hooks/github-feedback.ts` post or update a single review-only advisory comment on the pull request when a GitHub turn completes, set `GITHUB_POST_REVIEW=1`:

```sh
GITHUB_POST_REVIEW=1 npx agent-sdk serve --dir . --cursor-events --repo StevenConnors/demo-db-migration
```

When enabled, the hook reads the staged proposal from session KV (`proposal:<sessionId>`), verifies the pinned repository and pull request, and upserts one comment identified by `<!-- migration-release-agent:review:<pullNumber> -->` (updating in place on new commits rather than posting duplicates). When a single migration file has a safer replacement SQL, it also posts a `COMMENT`-only inline GitHub `suggestion` block. It never approves, requests changes, merges, pushes, or deploys.


When a GitHub pull request event completes, `bot/hooks/activity.ts` records the session's Agent Activity timeline and writes a validated handoff bundle under `.agent-serve/migration-release-agent/handoffs/` (`latest-pr-<N>.json` and `latest-github.json`). From the repository root, open the latest GitHub SDK review directly with its full Agent Activity timeline:

```sh
./demo migration --github --latest --ui
```

You can also run headless (`./demo migration --github --latest`) or pass a standalone downloaded proposal file explicitly:

```sh
./demo migration --github --proposal /absolute/path/to/proposal.json --ui
```

Only the pinned exercise revision works in this GitHub runner. Omit `--github` for a **local playground** artifact. It must match the current inspection, exact reviewed migration and adapter digest. JSON is input, not an approval; the operator must still review and the runner retests. No downloaded JavaScript runs.

## Layout

| Path | Role |
| --- | --- |
| `bot/lib/classify.ts` | Statement-by-statement classification on the Postgres 16 parse tree, with remedies and rollback SQL. |
| `bot/lib/pipeline.ts` | The release stages: target, lock, ledger, drift, rehearse, apply, verify. |
| `bot/lib/schema.ts` | Catalog snapshots, the expand invariants, and schema diffs. |
| `bot/lib/verify.ts` | The release app's queries in a rolled-back transaction, and the service boot. |
| `bot/tools/` | `inspect_change`, `propose_change`, `classify_migration`. |
| `bot/hooks/activity.ts`, `bot/lib/activity.ts` | Record per-session Agent Activity timelines and validated handoff bundles from `events.ndjson`. |
| `scripts/candidate.ts`, `scripts/handoff.ts`, `scripts/rollout.ts` | Resolve `--github --latest` handoffs, bind the trusted release to a proposal, and guard each transition. |
| `bot/lib/money.ts` | Conversion experiments, batch worker and parity. |
| `bot/lib/traffic.ts` | Service processes, rolling deploys and the bounded traffic generator with its write-ahead ledger and metrics. |
| `adapters/invoice-cents/` | Operator-reviewed dual-write/cents rollout adapter (`amounts.mjs`, `server.mjs`) and fallback legacy contract. |
| `fixtures/prs/` | 19 gate-classifier migration fixtures and `release-train.txt` for `./demo all`. |
| `scripts/gate.ts` | The CLI behind `../demo`. |
| `test/` | Classifier unit tests and pipeline tests against Postgres. |

## Run it

From the workspace root:

```sh
./demo migration                       # isolated replay, real database + services
./demo migration --live --ui           # authenticated Grok turn, interactive approvals
./demo migration --github --latest --ui # latest GitHub SDK review with Agent Activity timeline
```

A live run prints each tool call as `[agent]` lines and saves the trace under `.agent-serve/traces/`. GitHub-triggered turns record the same timeline automatically via `bot/hooks/activity.ts` into `.agent-serve/migration-release-agent/handoffs/`. The console's **Agent activity** timeline shows the skill and file reads, classification, inspected evidence, rehearsal, proposal decisions and artifact ID, derived by `bot/lib/activity.ts` from structured tool inputs and outputs; it is stored as `agentActivity` in the saved proposal, is display-only, and reads "Replay: no live agent trajectory" for a saved replay.

After the demo, from `migration-release-agent/`:

```sh
npm test
```

## Run the agent

Sign in once with `npx agent-sdk login` from this folder, then:

```sh
npx agent-sdk dev --dir .
```

Ask it: “Investigate the incoming migration to store invoice amounts in cents. Preserve existing behavior and prepare a reviewable proposal.” Look for `inspect_change` followed by `propose_change`, with file/line citations and a download route. This checks the model separately from the deterministic release tests.

Checks that do not need a model key:

```sh
npx agent-sdk validate --dir .
npx agent-sdk tool call classify_migration --dir . --input '{"fixture":"contract-drop-dollars"}'
npx agent-sdk eval --dir . --list
```
