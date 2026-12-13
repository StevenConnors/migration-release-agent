# Migration Release Gate (`migration-release-agent`)

An AI-assisted PostgreSQL 16 schema migration reviewer and human-gated rollout console built on `@grok/agent-sdk` (`grok-4.7` with high reasoning effort), the real Postgres 16 parser (`libpg-query`), and ephemeral shadow PostgreSQL databases.

The agent reviews **any open, non-draft, non-fork pull request** on [`StevenConnors/demo-db-migration`](https://github.com/StevenConnors/demo-db-migration) that adds or modifies SQL under `app/migrations/*.sql`. It inspects the real application codebase at the pinned base commit, executes candidate migrations and rolled-back domain probes against a disposable shadow PostgreSQL 16 instance, posts an idempotent review comment with 1-click inline GitHub SQL suggestions (when opted in), and hands a cryptographically verified proposal to a human-gated rollout console under live traffic.

**Core trust boundary:** The model investigates, rehearses, and proposes; deterministic code validates every Postgres AST rule, line citation, shadow probe, parity check, and DDL transition. Production is hard-closed, and the agent has no tool to approve, merge, push, or deploy.

- **One-command run (no API key required):** `./demo migration` (end-to-end rollout under live traffic) or `./demo all` (19-fixture structural gate scorecard)
- **Short submission write-up (1–2 pages) + built vs. design-only:** [`WRITEUP.md`](./WRITEUP.md)
- **Protocol design brief:** [`DESIGN.md`](./DESIGN.md)

---

## High-Level Two-Repo Architecture

The application repository (`demo-db-migration`) stays clean of agent fixtures and pre-baked adapters; all agent code, classifiers, shadow harnesses, rollout adapters, and gate fixtures live in this repository (`migration-release-gate`).

```mermaid
flowchart LR
  subgraph AppRepo["Target App Repo (StevenConnors/demo-db-migration)"]
    DEV["Developer opens PR\nadding/editing app/migrations/*.sql"]
    APP["Multi-service Billing Platform\nbilling · invoicing · reporting · dunning · ledger-export\n5 tables + account_balance_summary view"]
  end

  subgraph AgentPlane["Agent Plane (migration-release-agent · Grok 4.7)"]
    CH["GitHub Channel\nbot/channels/github.ts\nCAS dedupe by (PR, baseSha, headSha)"]
    TOOLS["5 Typed Tools\ninspect_change · read_repo_file\nrehearse_migration · propose_change\nclassify_migration"]
    SHADOW[("Ephemeral Shadow PG 16\nrehearse_<pid>_<hex>\nschema + seed + candidate + probes\nalways dropped in finally")]
    HOOKS["2 Observe-Only Hooks\ngithub-feedback.ts (GITHUB_POST_REVIEW=1)\nactivity.ts (handoff + timeline)"]
  end

  subgraph Artifacts["Review & Handoff Outputs"]
    PRFB["GitHub PR Comment + Inline Suggestion\nUpserted by <!-- migration-release-agent:review:N -->\nCOMMENT-only · never approves or merges"]
    BUNDLE["Validated Handoff Bundle (0600)\nhandoffs/latest-github.json\nhandoffs/latest-pr-<N>.json"]
  end

  subgraph Console["Human-Gated Local Rollout Console (./demo migration)"]
    VERIFY["Deterministic Gate\nVerifies git SHAs, dynamic app/ citations,\nexpand-only AST, adapter SHA-256"]
    LIVE[("Local Release PG 16 + Live Traffic\nbilling + invoicing HTTP processes\n0-error rolling deploys + parity fence")]
    PROD["Production\nHARD CLOSED"]
  end

  DEV -->|"Cursor Events webhook"| CH
  CH --> TOOLS
  APP -.->|"Read-only pinned baseSha/headSha"| TOOLS
  TOOLS <-->|"DDL + rolled-back probes + rollbackSql"| SHADOW
  TOOLS -->|"KV: inspection & proposal"| HOOKS
  HOOKS --> PRFB
  HOOKS --> BUNDLE
  BUNDLE -->|"./demo migration --github --latest --ui"| VERIFY
  VERIFY -->|"Operator approvals"| LIVE
  VERIFY -.->|"Refused by code"| PROD
```

---

## Agent Investigation Loop & Trust Boundary

Every PR review runs a deterministic, evidence-backed 4-step workflow driven by `bot/instructions.md` and `bot/skills/expand-contract.md`:

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub PR Event
  participant CH as bot/channels/github.ts
  participant LLM as Grok 4.7 (reasoning_effort: high)
  participant KV as Host KV (withSessionLock)
  participant PG as Ephemeral Shadow PG 16
  participant HK as Observe-Only Hooks

  GH->>CH: pull_request (opened / synchronize / ready_for_review / reopened)
  CH->>CH: Verify repo, non-draft, non-merged, non-fork, touches app/migrations/*.sql
  CH->>KV: CAS claim reviewKey(PR, baseSha, headSha)
  CH->>LLM: Start turn

  LLM->>KV: 1. inspect_change — fetch PR SQL at headSha, AST-classify (libpg-query), list app/ at baseSha
  par 2. Parallel source inspection at pinned baseSha
    LLM->>KV: read_repo_file("app/db/schema.sql")
    LLM->>KV: read_repo_file("app/services/billing/credit-notes.mjs")
    LLM->>KV: read_repo_file("app/services/reporting/queries.mjs", ...)
    Note over KV: withSessionLock serializes concurrent KV merges
  end

  LLM->>PG: 3. rehearse_migration — CREATE DATABASE rehearse_<pid>_<hex>
  PG-->>PG: Apply schema.sql + seed.sql + candidate SQL
  PG-->>PG: Run up to 6 AST-validated rolled-back DML/SELECT probes (3s timeout)
  PG-->>PG: Verify rollbackSql restores schema
  PG-->>LLM: Structured probe results (exact SQLSTATEs, e.g. 22003 / 23514) + DROP DATABASE

  LLM->>KV: 4. propose_change(verdict, findings, replacementSql, citations)
  Note over KV: Code validates verdict, expand-only AST, every app/path:line citation,\nlive PR headSha, and attaches reviewed adapter ONLY when exact recipe matches
  KV-->>LLM: Tagged migration-proposal artifact

  LLM-->>HK: Turn completed (observe-only)
  par Post-turn hooks
    HK->>GH: github-feedback.ts (if GITHUB_POST_REVIEW=1): upsert summary + COMMENT-only inline suggestion
    HK->>HK: activity.ts: write mode-0600 handoff bundle + structured agentActivity timeline
  end
```

### Live Demo PRs on `StevenConnors/demo-db-migration`

These three open PRs exercise distinct classification, rehearsal, and verdict paths (leave them open; do not merge):

| PR | Migration File | Static AST | Shadow PG Rehearsal | Agent Verdict & Output |
| --- | --- | --- | --- | --- |
| [PR #4](https://github.com/StevenConnors/demo-db-migration/pull/4) | `app/migrations/add-invoice-currency.sql` | **Pass (`expand`)** | **Pass (3/3 probes)** | **`approve` (Safe Expand)** — verifies nullable `currency text` preserves credit notes, `$25M` writes, and `account_balance_summary` |
| [PR #2](https://github.com/StevenConnors/demo-db-migration/pull/2) | `app/migrations/invoice-cents.sql` | **Pass (`expand`)** | **Fail (3 probes)** | **`changes_requested`** — catches `integer` overflow (`22003` on `$25M`) and `CHECK (amount_cents >= 0) NOT VALID` rejecting credit notes (`23514`); posts 1-click `bigint` suggestion + rollout handoff |
| [PR #5](https://github.com/StevenConnors/demo-db-migration/pull/5) | `app/migrations/index-customer-name.sql` | **Blocked (`locking`)** | Skipped / verified unsafe | **`changes_requested`** — flags blocking `CREATE INDEX` on `invoices(customer_name)`; posts 1-click `CREATE INDEX CONCURRENTLY` suggestion |

---

## Tools & Observe-Only Hooks

### Agent Tools (`migration-release-agent/bot/tools/`)

| Tool | Kind | What it actually does |
| --- | --- | --- |
| `inspect_change` | `read` | Fetches all added/modified `app/migrations/*.sql` from the PR's `headSha` (or local scenario), runs `libpg-query` Postgres 16 AST classification, lists `app/` files at `baseSha` (guarded against path traversal, symlinks, and oversized files), and seeds `inspection:<sessionId>` in KV. |
| `read_repo_file` | `read` | Reads any regular text file under `app/` at the pinned `baseSha` (safe to call in parallel). Merges numbered evidence lines into `inspection:<sessionId>` under per-session mutex `withSessionLock`. Never reads from `headSha`. |
| `rehearse_migration` | `read` | Creates an ephemeral shadow PostgreSQL 16 database (`rehearse_<pid>_<hex>`, always dropped in `finally`), applies `app/db/schema.sql` + `app/fixtures/seed.sql` + candidate SQL, executes up to 6 AST-validated rolled-back DML/SELECT probes (`statement_timeout = '3s'`), and verifies `rollbackSql`. |
| `propose_change` | `idempotent` | Validates `verdict` (`approve` \| `changes_requested` \| `refuse`), verifies every `app/path:line` citation against inspected KV lines, AST-validates replacement SQL as expand-only, re-checks the live PR `headSha`, attaches the reviewed `adapters/invoice-cents/amounts.mjs` **only** when the strict invoice-cents recipe matches, tags a `migration-proposal` artifact, and writes `proposal:<sessionId>` to KV. |
| `classify_migration` | `read` | Runs the pure `libpg-query` Postgres 16 AST classifier on ad-hoc pasted SQL or any of the 19 fixtures under `migration-release-agent/fixtures/prs/`. |

### Post-Turn Observe-Only Hooks (`migration-release-agent/bot/hooks/`)

| Hook | Trigger | Behavior |
| --- | --- | --- |
| `github-feedback.ts` | `turn.completed` on `github` channel when `GITHUB_POST_REVIEW=1` | Reads `proposal:<sessionId>` from KV, upserts one idempotent PR comment (`<!-- migration-release-agent:review:<N> -->`) with AST results, shadow PG rehearsal probes, clickable `blob/<baseSha>#L<n>` citations, SQL diff, and rollout plan, plus a `COMMENT`-only inline 1-click GitHub `suggestion` when replacement SQL applies to a single migration file. Never approves, merges, pushes, or deploys. |
| `activity.ts` | `turn.completed` on `github` channel | Derives a structured `agentActivity` timeline from tool inputs/outputs in `events.ndjson` and writes mode-`0600` validated handoff bundles to `.agent-serve/migration-release-agent/handoffs/latest-github.json` and `latest-pr-<N>.json`. |

---

## Human-Gated Expand-Contract Rollout Console

For migrations that match an operator-reviewed rollout recipe (such as [PR #2](https://github.com/StevenConnors/demo-db-migration/pull/2) converting `amount_dollars` to signed `bigint` `amount_cents`), the local runner binds the verified proposal to a live local PostgreSQL 16 database and runs **continuous synthetic HTTP traffic** against both the `billing` and `invoicing` services across every deployment phase:

```mermaid
flowchart TD
  START["Proposal Input\nSaved replay · --github · --github --latest · --live"] --> BIND["Deterministic Gate\nCheck git baseSha/headSha, dynamic app/ citations,\nexpand-only AST, and reviewed adapter SHA-256"]
  BIND --> REH["1. Shadow Rehearsal\nConfirm original fails on -$15 credit & $25M invoice\nConfirm bigint replacement + rollback pass"]
  REH -->|"Operator approves mock release"| EXP["2. Expand & Dual-Write\nCommit ADD COLUMN amount_cents bigint\nRoll billing & invoicing to dual-write\nDemonstrate & reconcile overlapping stale writer\nPause backfill after batch 1"]
  EXP -->|"Operator resumes"| RES["3. Resume Under Live Writes\nNew credit note written during interruption\nVerify all rows + both services' HTTP responses"]
  RES --> FAULT["4. Fault Injection (1¢ Mismatch)\nWrite-fenced parity guard runs"]
  FAULT -->|"Parity fails"| BLOCK["CUTOVER BLOCKED\nDollar reads stay active"]
  BLOCK -->|"Operator repairs known fault & rechecks"| PAR{"Fresh Parity OK?"}
  PAR -->|"Yes · Operator approves cutover"| CUT["5. Canary & Read Cutover\nBilling switches reads to cents first\nInvoicing switches second · $42.10 invoice written"]
  CUT -->|"Operator reverts reads"| REV["6. Reversible Rollback\nSwitch reads back to amount_dollars\nConfirm $42.10 post-cutover write intact\nExport Evidence JSON"]
```

### Run the Rollout Console or Live PR Listener

#### Cloud Agent environment setup

- **Runtime:** **Node.js 22.13+** (never Bun — `@grok/agent-sdk` requires Node) and **npm**. `libpg-query` ships as pure WASM, so no C++ build toolchain is required. `./demo` automatically runs `npm ci` when dependencies are missing or out of date.
- **Target app checkout:** On first run, `./demo` clones [`StevenConnors/demo-db-migration`](https://github.com/StevenConnors/demo-db-migration) into `.app-checkout/` at the commit pinned in `migration-release-agent/bot/lib/app-source.ts` (requires outbound GitHub access, or set `APP_DIR` to an existing pinned checkout). Start with `APP_DIR` and `RELEASE_DATABASE_URL` unset for the default isolated flow.
- **PostgreSQL 16 (port `54329`):** Automatically started by `.app-checkout/app/scripts/release-db.sh` using Docker Compose when a Docker daemon is running, or a private local Postgres cluster from system binaries. On a Linux Cloud Agent VM without Docker or Postgres, install Postgres once:
  ```sh
  sudo apt-get update && sudo apt-get install -y postgresql
  ```
- **Credentials:** `./demo migration`, `./demo all`, `npm test`, `npm run check`, `npx agent-sdk validate`, `npx agent-sdk tool call`, and `npx agent-sdk eval --list` need **no API key**. Running fresh model turns (`./demo migration --live --ui`, `npx agent-sdk dev`, `npx agent-sdk eval`, or `npx agent-sdk serve --cursor-events`) requires a Cursor credential (`npx agent-sdk login`, `CURSOR_API_KEY`, `CURSOR_API_KEY_FILE`, or `CURSOR_SERVICE_ACCOUNT_KEY`).

```sh
# 1. Headless end-to-end rollout replay (real PostgreSQL 16 + live HTTP traffic, no API key needed)
./demo migration

# 2. Interactive console pinned to demo-db-migration PR #2
./demo migration --github --ui

# 3. Interactive console loaded from the latest live GitHub SDK PR review + full Agent Activity timeline
./demo migration --github --latest --ui

# 4. Run a fresh live Grok 4.7 turn locally (requires `npx agent-sdk login` inside migration-release-agent/)
./demo migration --live --ui
```

To run the live GitHub PR listener with opt-in PR review comments and inline suggestions:

```sh
cd migration-release-agent
npm ci
npx agent-sdk login
GITHUB_POST_REVIEW=1 npx agent-sdk serve --dir . --cursor-events --repo StevenConnors/demo-db-migration
```

Key operational guarantees:
- **Live continuous traffic:** Synthetic clients list, create (including negative credit notes and `$25,000,000` invoices), and update invoices through both services while processes roll from legacy → dual-write → cents reads → dollars revert. Every write is journaled before sending; parity runs at a brief write fence with `0` expected request failures.
- **Isolated per-run databases:** Every migration walkthrough creates a fresh local `mig_*` database (CLI replay cleans up on exit; `--ui` retains it for inspection and supports `--resume <run-id>`).
- **Zero execution of PR head code:** Application code, tests, and service processes execute strictly from pinned `baseSha`; `headSha` is read only as untrusted SQL text.

---

## Original Structural Gate (`./demo all`)

The repository also includes the standalone 9-stage structural release gate that evaluates all 19 migration fixtures under `migration-release-agent/fixtures/prs/` against the configured `billing` database (`./demo all` and `./demo reset` recreate that database):

```sh
./demo all                        # run all 19 fixtures in order; exits non-zero on mismatch
./demo expand-amount-cents        # run one fixture (exit 0 deployed, 2 refused, 1 error)
./demo expand-amount-cents prod   # refused: prod is closed
./demo status                     # inspect schema_migrations ledger, pending, and drift
./demo reset                      # reset release database to baseline
```

### Nine Release Stages

```mermaid
flowchart TD
  pr["Incoming migration.sql"] --> classify{"1. classify\nPostgres 16 AST (libpg-query)"}
  classify -->|"contract, backfill, locking,\nunverifiable, structure"| refuseC["Refused with remedy\nrelease untouched"]
  classify -->|"expand"| target{"2. target"}
  target -->|"prod"| refuseT["Refused: prod is closed"]
  target -->|"release"| lock{"3. lock\nPostgres advisory lock"}
  lock -->|"held"| retry["Refused (retryable)"]
  lock --> ledger{"4. ledger\nschema_migrations checksum"}
  ledger -->|"same id + checksum"| verify
  ledger -->|"same id, edited SQL"| refuseL["Refused: edited after apply"]
  ledger -->|"new"| drift{"5. drift\nrelease == baseline + ledger?"}
  drift -->|"no"| refuseD["Refused: out-of-band DDL"]
  drift -->|"yes"| rehearse{"6. rehearse on shadow copy\nschema rules, app queries, rollback"}
  rehearse -->|"fails"| refuseR["Refused: release untouched"]
  rehearse --> apply{"7. apply\nsingle tx + lock_timeout (3s)\nledger row in same commit"}
  apply -->|"busy table"| retry
  apply --> verify{"8. verify on release\nschema rules, app queries, service boot"}
  verify -->|"fails"| rollback["Applied, not verified:\nrun verified rollback SQL"]
  verify --> done["9. Deployed"]
```

### Structural Gate Coverage

| Deploys (Expand Allowlist) | Refuses (With Remedy) |
| --- | --- |
| `ADD COLUMN` nullable or with constant / `now()` default | `DROP`, `RENAME`, `TRUNCATE`, column type changes, `SET NOT NULL` |
| `CREATE TABLE` (with constraints & indexes on the new table) | `NOT NULL` without a default on an existing table |
| `CREATE INDEX CONCURRENTLY` alone in its migration | Plain blocking `CREATE INDEX` on an existing table |
| `ADD CONSTRAINT ... NOT VALID`, followed by `VALIDATE CONSTRAINT` | Validated `CHECK` / `FOREIGN KEY`, or `UNIQUE` / `PRIMARY KEY` on an existing table |
| `CREATE TYPE ... AS ENUM`, `CREATE SEQUENCE`, `CREATE VIEW` | Volatile defaults, `serial`, identity, or generated columns on an existing table |
| `COMMENT ON`, `SET lock_timeout`, `SET statement_timeout` | Constraints, unique indexes, or default changes on legacy-contract columns |
| | `INSERT`, `UPDATE`, `DELETE` (backfill jobs belong outside DDL migrations) |
| | `DO` blocks, functions, triggers, `BEGIN`/`COMMIT`, unnamed indexes/constraints, mixed concurrent DDL |

---

## Verification & Test Suite

From `migration-release-agent/`:

```sh
npm test                       # unit, classifier, pipeline, shadow rehearsal, hook & handoff tests
npm run check                  # TypeScript strict typecheck
npx agent-sdk validate --dir . # Agent SDK manifest, tool, hook, and channel validation
```

---

## Built & Working vs. Design-Only

- **Built & working (verified end-to-end against Postgres 16):** Two-repo GitHub PR intake (`bot/channels/github.ts` with KV CAS dedupe), 5 typed tools (`inspect_change`, `read_repo_file`, `rehearse_migration`, `propose_change`, `classify_migration`), Postgres 16 WASM AST classifier (`libpg-query`), ephemeral shadow Postgres 16 rehearsal with rolled-back domain probes, 2 observe-only hooks (`GITHUB_POST_REVIEW=1` idempotent PR comments + 1-click inline suggestions; `activity.ts` timeline + mode-`0600` handoff bundles), human-gated rollout console (`./demo migration`) with continuous live HTTP traffic, write-fenced parity guard, fault injection, canary cutover & reversible rollback, standalone 9-stage structural release gate (`./demo all`), GitHub Actions CI, 7 Agent SDK evals, and **153 passing tests** in `npm test`.
- **Design-only / next hardening:** Production-scale sanitized snapshot rehearsal, additional reviewed rollout adapters beyond `invoice-cents`, automated legacy contract discovery from `pg_stat_statements`, authenticated GitHub Environment approval bindings, self-hosted VPC worker for private DB reach, and `prod` / `contract`-phase drop promotion.

See [`WRITEUP.md`](./WRITEUP.md) for the full 1–2 page architecture write-up, rollout metrics, and built vs. design-only matrix.

## Remaining Limitations & Future Hardening

| Area | Current State | Path to Production |
| --- | --- | --- |
| **Rehearsal data volume** | Shadow Postgres seeds realistic representative rows (credits, `$25M` invoices, multi-table FKs, views); lock/rewrite and type/constraint bugs are caught, but wall-clock backfill duration is not modeled at prod scale. | Rehearse against a restored, sanitized production snapshot and record per-stage timings. |
| **Rollout adapter scope** | Generalized PR review (`inspect_change` + `read_repo_file` + `rehearse_migration` + `propose_change` + PR feedback) works for any `app/migrations/*.sql` PR; the automated live dual-write rollout console only executes operator-reviewed adapters (`adapters/invoice-cents/`). | Add reviewed rollout adapters and domain invariants per transformation class. |
| **Legacy query contract** | Verified against `app/services/legacy-queries.mjs` (plus model-driven shadow probes). | Derive runtime contracts from `pg_stat_statements` or fail CI when a service query is missing. |
| **Approval identity** | Local console buttons model operator approval; GitHub hook is strictly `COMMENT`-only. | Bind approvals to authenticated reviewer identities and protected GitHub Environments on the exact proposal digest. |
| **Hosted network reach** | Runs locally or on a trusted VM with port `54329` Postgres. | Run on a self-hosted worker inside the staging/release VPC with scoped `RELEASE_DATABASE_URL` secrets. |

---

## Repository Layout

| Path | Role |
| --- | --- |
| `.app-checkout/` | Git-ignored checkout of [`StevenConnors/demo-db-migration`](https://github.com/StevenConnors/demo-db-migration) pinned via `migration-release-agent/bot/lib/app-source.ts`. `./demo` maintains it and refuses local modifications. |
| `migration-release-agent/bot/` | Agent definition (`agent.ts`), `instructions.md`, `skills/expand-contract.md`, GitHub channel (`channels/github.ts`), 5 tools (`tools/`), 2 observe-only hooks (`hooks/`), and deterministic core libraries (`lib/`). |
| `migration-release-agent/adapters/invoice-cents/` | Operator-reviewed dual-write/cents rollout adapter (`amounts.mjs`, `server.mjs`) and fallback legacy contract. |
| `migration-release-agent/fixtures/prs/` | 19 structural-gate classifier fixtures and `release-train.txt` for `./demo all`. |
| `migration-release-agent/scripts/` | Rollout console, handoff resolver (`handoff.ts`), dynamic candidate verifier (`candidate.ts`), live HTTP traffic harness, and `./demo` CLI (`gate.ts`). |
| `migration-release-agent/test/` | Classifier, pipeline, generalization, shadow rehearsal, GitHub feedback, KV locking, and handoff test suites. |
| `demo` | Top-level entrypoint for `./demo migration`, `./demo all`, `./demo status`, and `./demo reset`. |
| `WRITEUP.md` | Short 1–2 page submission write-up (problem, architecture, trade-offs, rollout metrics, built vs. design-only). |
| `DESIGN.md` | Deep-dive release protocol and invariant design brief. |

See [`migration-release-agent/README.md`](migration-release-agent/README.md) for SDK CLI commands, [`WRITEUP.md`](WRITEUP.md) for the submission write-up, and [`DESIGN.md`](DESIGN.md) for the protocol brief.
