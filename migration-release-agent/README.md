# migration-release-agent

Cloud agent for one job: take a migration pull request to release, but only when it is expand-only and survives every release stage.

GitHub wakes the agent on an opened, updated, or ready pull request (`cursorAccount: true`, `cloud: true`). The watched repository is not in source. Pass it when you serve or deploy:

```sh
npx agent-sdk serve --dir migration-release-agent --cursor-events --repo OWNER/REPO
```

Until a real pull request carries a migration, the mock pull requests are the folders in `../app/prs`.

## Layout

| Path | Role |
| --- | --- |
| `bot/lib/classify.ts` | Statement-by-statement classification on the Postgres 16 parse tree, with remedies and rollback SQL. |
| `bot/lib/pipeline.ts` | The release stages: target, lock, ledger, drift, rehearse, apply, verify. |
| `bot/lib/schema.ts` | Catalog snapshots, the expand invariants, and schema diffs. |
| `bot/lib/verify.ts` | The release app's queries in a rolled-back transaction, and the service boot. |
| `bot/tools/` | `classify_migration`, `deploy_release`, `release_status`. |
| `scripts/gate.ts` | The CLI behind `../demo`. |
| `test/` | Classifier unit tests and pipeline tests against Postgres. |

## Run it

From the workspace root:

```sh
./demo all                       # reset release, run all 19 fixtures, print the scorecard
./demo expand-amount-cents       # one migration; exit 0 deployed, 2 refused
./demo status                    # ledger, pending migrations, drift
```

Tests (Postgres must be reachable; `./demo` starts it):

```sh
npm test
```

## Run the agent

Sign in once with `npx agent-sdk login` from this folder, then:

```sh
npx agent-sdk dev --dir .
```

Ask it: "The incoming pull request is fixture locking-customer-index. Deploy it to release if it is safe."

Checks that do not need a model key:

```sh
npx agent-sdk validate --dir .
npx agent-sdk tool call classify_migration --dir . --input '{"fixture":"contract-drop-dollars"}'
npx agent-sdk eval --dir . --list
```
