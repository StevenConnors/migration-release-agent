# Migration Release Gate — Architecture & Design Write-Up

## 1. The problem and who has it

Enterprise platform, SRE, and product teams routinely run multiple services against a shared relational database. In our synthetic target repo ([`StevenConnors/demo-db-migration`](https://github.com/StevenConnors/demo-db-migration)), five services (`billing`, `invoicing`, `reporting`, `dunning`, `ledger-export`) share one PostgreSQL 16 database across 5 tables and an `account_balance_summary` view, storing money in `invoices.amount_dollars` (including negative amounts for credit notes and invoices up to `$25,000,000`).

Zero-downtime schema changes require **expand-contract**, yet existing tooling fails in two ways:
- **Static linters and structural gates miss domain defects**: [PR #2](https://github.com/StevenConnors/demo-db-migration/pull/2) adds a nullable `amount_cents integer` column and `CHECK (amount_cents >= 0) NOT VALID`. It passes expand-only checks and legacy service boot, yet fails catastrophically on backfill: `$25,000,000` overflows 32-bit `integer` (SQLSTATE `22003`) and negative credit notes (`-$15.00`) violate the check constraint (SQLSTATE `23514`).
- **Manual DBA queues do not scale**: human review takes hours/days, while blocking `CREATE INDEX` locks ([PR #5](https://github.com/StevenConnors/demo-db-migration/pull/5)), table rewrites, out-of-band drift, and mixed-version dual-write bugs during rollout still slip through.

The goal is an AI-assisted PR reviewer and human-gated rollout console that catches both structural **and** domain defects before merge, hands off a cryptographically verified proposal, and rehearses zero-downtime rollout under live traffic — while keeping **prod hard-closed**.

## 2. Architecture

Two-repo design keeps the application repo clean of agent fixtures and pre-baked flags:

```mermaid
flowchart LR
  PR["Open PR on demo-db-migration\n(app/migrations/*.sql)"] --> CH["GitHub Channel\nCAS dedupe by (PR, baseSha, headSha)"]
  CH --> Agent["Agent SDK Bot (grok-4.7)\n5 Typed Tools + 2 Observe-Only Hooks"]
  Agent <-->|"Read-only baseSha + headSha SQL"| Repo["Pinned App Checkout\n(.app-checkout)"]
  Agent <-->|"DDL + rolled-back probes + rollbackSql"| Shadow[("Ephemeral Shadow PG 16\nrehearse_&lt;pid&gt;_&lt;hex&gt;")]
  Agent -->|"GITHUB_POST_REVIEW=1"| GH["Idempotent PR Comment +\n1-Click Inline Suggestion (COMMENT-only)"]
  Agent -->|"mode-0600 bundle"| Console["Human-Gated Rollout Console\n(./demo migration + Live HTTP Traffic\n+ Write-Fenced Parity Guard)"]
  Console -.->|"Hard-refused by code"| Prod["Production (CLOSED)"]
```

**Core trust boundary:** The LLM (`grok-4.7`, `reasoning_effort: high`) investigates, runs read-only shadow probes, and proposes replacement SQL; **deterministic TypeScript validates every invariant**. Application code and tests execute strictly from pinned `baseSha` — PR `headSha` is read only as untrusted SQL text. The agent has zero tools to approve, merge, push, or deploy.

1. **GitHub PR intake (`bot/channels/github.ts`)**: admits open, non-draft, non-merged, non-fork PRs touching `app/migrations/*.sql`, deduplicated in Host KV via CAS on `(pullNumber, baseSha, headSha)`.
2. **4-step investigation loop (`bot/tools/`)**:
   - `inspect_change`: fetches PR SQL at `headSha`, runs Postgres 16 AST classification (`libpg-query` WASM), lists `app/` at `baseSha`, and seeds `inspection:<sessionId>` in KV.
   - `read_repo_file`: reads `app/` files at `baseSha` (parallel-safe via `withSessionLock` mutex) to build numbered evidence.
   - `rehearse_migration`: creates a disposable shadow Postgres 16 DB (`rehearse_<pid>_<hex>`, always dropped in `finally`), applies baseline + seed + candidate SQL, runs up to 6 AST-validated rolled-back DML/SELECT probes (`3s` timeout), and verifies `rollbackSql`.
   - `propose_change`: verifies verdict, expand-only AST, every `app/path:line` citation against KV evidence, live `headSha`, and attaches the reviewed adapter (`adapters/invoice-cents/`) only when the exact recipe matches.
3. **Observe-only hooks (`bot/hooks/`)**: `github-feedback.ts` (`GITHUB_POST_REVIEW=1`) upserts one idempotent PR comment (`<!-- migration-release-agent:review:N -->`) + `COMMENT`-only 1-click inline suggestion; `activity.ts` captures the `agentActivity` timeline and writes mode-`0600` handoff bundles.
4. **Human-gated rollout console (`./demo migration`) & 9-stage structural gate (`./demo all`)**: re-verifies git SHAs, dynamic `app/` citations, expand-only AST, and adapter SHA-256; executes expand → mixed-writer drain → resumable batched backfill → 1¢ fault injection (write-fenced parity blocks cutover) → repair → canary read switch → reversible dollar revert under continuous `billing` + `invoicing` HTTP traffic.

## 3. Key design decisions and trade-offs

| Decision | Trade-off | Rationale |
| --- | --- | --- |
| **Deterministic validation + LLM investigation** | Model cannot directly fix arbitrary app code or deploy. | Eliminates prompt-injection blast radius; every citation, SQL rule, probe, and adapter digest is code-verified. |
| **Two-repo separation & zero `headSha` execution** | Requires pinning `baseSha` and fetching PR SQL separately. | Prevents untrusted PR code from executing on the agent host while keeping the app repo free of agent scaffolding. |
| **PG 16 WASM AST (`libpg-query`) + ephemeral shadow DB probes** | Adds seconds per review to create/drop a shadow DB. | AST stops structural/lock hazards instantly with remedies; live shadow probes catch domain bugs (SQLSTATE `22003`/`23514`) static rules cannot see. |
| **Operator-reviewed rollout adapters vs. LLM-generated code** | Automated live dual-write rollout covers reviewed recipes (`invoice-cents`); generalized PR review works on any migration. | Keeps production-grade runtime data paths human-audited while letting the agent review any SQL PR. |
| **Observe-only `COMMENT` hook & human-gated console** | Humans remain in the loop for approvals and cutovers. | Matches enterprise change-control norms: agent accelerates diagnosis and evidence gathering without bypassing governance. |
| **Write-fenced parity + reversible read cutover** | Brief write pause during parity verification; keeps dual writes on revert. | Guarantees zero silent row mismatches under concurrent traffic and safe recovery after new writes exist. |

## 4. How we know it works — before/after and rollout metrics

**Verified today (all runnable without an API key):**
- **End-to-end live-traffic rollout (`./demo migration`)**: reproduces both PR #2 defects (`23514`, `22003`), validates the `bigint` fix, drains mixed writers, pauses/resumes backfill under live writes, blocks cutover on an injected 1¢ mismatch, switches reads via canary, and reversibly rolls back — **44 rows verified, 0 HTTP errors, 0 parity mismatches**.
- **Structural gate scorecard (`./demo all`)**: 19/19 fixtures in `fixtures/prs/release-train.txt` match expected outcomes (7 deploys, 12 refusals) against Postgres 16 in ~4.1s.
- **153 passing automated tests (`npm test`)** across 11 suites (`classify`, `pipeline`, `generalize`, `github-feedback`, `activity`, `handoff`, `proposal`, `adapter`, `money`, `traffic`, `rollout`) — including prompt-injection resistance, parallel KV locking, 4 classifier-bypassed shadow rehearsal tests, and interrupted-resume traffic parity.
- **CI & SDK checks**: GitHub Actions (`.github/workflows/migration.yml`) runs `./demo migration`, `npm run check`, `npx agent-sdk validate`, and `npm test` on Postgres 16; 7 Agent SDK evals live under `evals/`, and 3 live open PRs on `demo-db-migration` exercise `approve` (PR #4), domain-defect `changes_requested` (PR #2), and locking `changes_requested` (PR #5).

**Workflow before vs. after:**
- **Before**: developer opens migration PR → waits hours/days in DBA queue or relies on brittle regex linters → subtle type/constraint bugs or blocking locks reach staging/backfill and cause manual rollbacks.
- **After**: PR wakes the agent → AST + source citations + live shadow Postgres probes complete in seconds → PR gets an idempotent review with exact SQLSTATEs and a 1-click SQL fix; approved rollouts rehearse parity under live traffic with reversible cutover.

**What we would measure in a real rollout:**
- **Time saved**: median PR-open → first actionable migration review (hours/days → <2 min) and DBA review hours saved/week.
- **PRs merged vs. rejected**: first-push `approve` vs. `changes_requested`/`refuse` mix by defect class (`locking`, `contract`, domain probe failure) and % of flagged PRs fixed cleanly on the next commit.
- **Failure & retry rates**: `lock_timeout` (`55P03`) / advisory-lock `retryable` rate, parity-blocked cutovers caught pre-switch, and post-deploy rollback rate (target: near-zero surprises at `apply`).
- **Cost per run**: LLM tokens per PR turn (bounded by 4-step tool loop + deterministic code doing AST/rehearsal/parity) plus ephemeral shadow Postgres compute seconds per review.

## 5. Where it fails (current limitations)

- **Seed-scale shadow data**: representative rows catch type overflows, constraints, locks, and rewrites, but do not measure multi-GB backfill wall time or index bloat.
- **Rollout adapter coverage**: PR investigation, shadow probing, and GitHub feedback work for any `app/migrations/*.sql` PR, whereas the live dual-write rollout console only executes operator-reviewed adapters (`adapters/invoice-cents/`).
- **Legacy query contract**: combines `legacy-queries.mjs` with model-chosen probes; unrecorded service queries not probed can still be missed.
- **Approval identity & network topology**: local console buttons model operator approval against local port `54329` Postgres rather than authenticated GitHub Environments and a private-VPC worker.
- **Concurrent index partial failure & contract phase**: a mid-build `CREATE INDEX CONCURRENTLY` failure can leave an `INVALID` index requiring `rollbackSql`; `prod` and `contract` drops are intentionally out of scope.

## 6. Built & working vs. design-only

| Capability | Status | Details |
| --- | --- | --- |
| Two-repo GitHub PR intake & KV CAS dedupe (`channels/github.ts`) | **Built & working** | Admits any open non-fork `app/migrations/*.sql` PR on `demo-db-migration`; rejects forks/drafts/traversal/symlinks. |
| 5 typed tools + PG 16 WASM AST + ephemeral shadow PG probes | **Built & working** | `inspect_change`, `read_repo_file` (mutex-safe), `rehearse_migration`, `propose_change`, `classify_migration`. |
| Opt-in GitHub PR comment + 1-click inline suggestions (`github-feedback.ts`) | **Built & working** | Idempotent upsert (`GITHUB_POST_REVIEW=1`), `COMMENT`-only, clickable `blob/<baseSha>#L<n>` citations. |
| Agent Activity timeline & mode-`0600` handoff bundles (`activity.ts`) | **Built & working** | Captures tool trace from `events.ndjson`; re-verified by `scripts/candidate.ts` before rollout. |
| Human-gated rollout console under live HTTP traffic (`./demo migration`) | **Built & working** | Interactive `--ui`, `--github --latest`, `--live`; fault injection, write-fenced parity, canary, reversible revert. |
| 9-stage structural gate (`./demo all`), CI & 153 tests | **Built & working** | Advisory lock, SHA-256 ledger, drift check, shadow rollback proof, GitHub Actions PG 16 CI, 7 SDK evals. |
| Production-scale sanitized snapshot rehearsal | **Design-only** | Thin-clone / `pg_restore` shadow DB with lock and duration budgets. |
| Additional reviewed rollout adapters | **Design-only** | Extending beyond `invoice-cents` to other transformation classes (e.g., enum/FK/table splits). |
| Automated legacy query discovery (`pg_stat_statements`) | **Design-only** | Harvesting live queries from staging/prod to eliminate manual contract drift. |
| Authenticated GitHub Environment approvals & VPC worker | **Design-only** | Binding approvals to reviewer identities + self-hosted runner inside release VPC. |
| `prod` promotion & telemetry-gated `contract` drops | **Design-only** | Separate branch-protected prod path; drop allowed only after zero legacy reads/writes over an observation window. |

## 7. What we'd do with another week

1. **Sanitized production-scale shadow rehearsal (Days 1–2)**: attach `rehearse_migration` to a thin clone (Neon/ZFS snapshot) and enforce lock-wait and backfill duration budgets.
2. **Automated legacy contract from `pg_stat_statements` (Day 3)**: harvest active release queries automatically so every service SQL path is probed without manual maintenance.
3. **Authenticated approvals & VPC deployment (Day 4)**: bind rollout approvals to GitHub Environment reviewers on the proposal SHA-256 digest and move execution onto a private-VPC self-hosted worker.
4. **Second transformation adapter & contract-readiness gate (Day 5)**: add a second reviewed rollout adapter pattern and a read-only `contract` readiness check verifying zero reads/writes to deprecated columns before a human-approved drop.
