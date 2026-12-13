# migration-release-agent

`@grok/agent-sdk` package (`grok-4.7`, `reasoning_effort: high`) that investigates incoming PostgreSQL 16 migration PRs on [`StevenConnors/demo-db-migration`](https://github.com/StevenConnors/demo-db-migration), rehearses candidate SQL against an ephemeral shadow Postgres 16 database, posts opt-in PR review comments and inline SQL suggestions, and hands off validated proposals to the local rollout console.

Run it from a **trusted checkout** of `migration-release-gate`; `./demo` clones the reviewed app into `../.app-checkout` at the pinned `baseSha` in `bot/lib/app-source.ts`. Never start the host from an incoming PR checkout.

## Live GitHub PR Listener

After `npm ci` and `npx agent-sdk login`, connect the GitHub channel with an authorized account:

```sh
# Silent local staging (writes validated handoffs to .agent-serve/migration-release-agent/handoffs/)
npx agent-sdk serve --dir . --cursor-events --repo StevenConnors/demo-db-migration

# Opt-in PR review comments + 1-click inline GitHub SQL suggestions
GITHUB_POST_REVIEW=1 npx agent-sdk serve --dir . --cursor-events --repo StevenConnors/demo-db-migration
```

`bot/channels/github.ts` admits any open, non-draft, non-merged, non-fork pull request on `StevenConnors/demo-db-migration` that adds or modifies `app/migrations/*.sql` (paginated up to 300 changed files, deduplicated by `(pullNumber, baseSha, headSha)` via KV CAS). It requests Cursor's `pr-write` tier because `read` cannot fetch repository contents; no tool writes to GitHub.

### Opt-in PR review feedback (`GITHUB_POST_REVIEW=1`)

When `GITHUB_POST_REVIEW=1` is set, the observe-only `turn.completed` hook (`bot/hooks/github-feedback.ts`) reads `proposal:<sessionId>` from KV, verifies the pinned repository and PR, and:
- Upserts **one** idempotent summary comment keyed by `<!-- migration-release-agent:review:<pullNumber> -->` (containing verdict, AST classification, shadow Postgres probe results, clickable `blob/<baseSha>#L<n>` citations, SQL diff, and rollout plan).
- Posts a `COMMENT`-only inline GitHub `suggestion` block when replacement SQL applies to a single migration file.
- Never approves, merges, pushes, or deploys.

### Handoff & Agent Activity Timeline

On every completed GitHub PR turn, `bot/hooks/activity.ts` extracts the structured `agentActivity` timeline from `events.ndjson` and writes mode-`0600` validated handoff bundles to `.agent-serve/migration-release-agent/handoffs/` (`latest-pr-<N>.json` and `latest-github.json`). From the repository root:

```sh
./demo migration --github --latest --ui
./demo migration --github --latest
./demo migration --github --proposal /absolute/path/to/proposal.json --ui
```

Proposals are treated as untrusted input, never approvals: `scripts/candidate.ts` re-verifies pinned git SHAs, every cited `app/` file/line against `git show baseSha:<path>`, expand-only AST rules, and the reviewed adapter digest before any local rollout action runs.

## Layout

| Path | Role |
| --- | --- |
| `bot/agent.ts`, `bot/instructions.md`, `bot/skills/expand-contract.md` | Grok 4.7 agent manifest, system prompt, and 4-step expand-contract review skill. |
| `bot/channels/github.ts` | Generalized GitHub PR intake for `app/migrations/*.sql` with KV CAS deduplication. |
| `bot/tools/` | `inspect_change`, `read_repo_file`, `rehearse_migration`, `propose_change`, `classify_migration`. |
| `bot/hooks/github-feedback.ts`, `bot/lib/github-feedback.ts` | Opt-in (`GITHUB_POST_REVIEW=1`) idempotent PR comment and `COMMENT`-only inline suggestion publisher. |
| `bot/hooks/activity.ts`, `bot/lib/activity.ts` | Per-session `agentActivity` timeline extractor and mode-`0600` handoff bundle writer. |
| `bot/lib/classify.ts` | Statement-by-statement Postgres 16 AST classifier (`libpg-query`), remedies, and rollback SQL. |
| `bot/lib/rehearse.ts` | Ephemeral shadow PostgreSQL 16 runner (`rehearse_<pid>_<hex>`) with rolled-back DML/SELECT probes. |
| `bot/lib/proposal.ts`, `bot/lib/kv-lock.ts` | Proposal validation, citation verification, PR file listing, and per-session KV mutex (`withSessionLock`). |
| `bot/lib/pipeline.ts`, `bot/lib/schema.ts`, `bot/lib/verify.ts` | 9-stage structural release gate, catalog diffing, and legacy query verification. |
| `bot/lib/money.ts`, `bot/lib/traffic.ts` | Conversion checks, batch worker, parity fence, and bounded live HTTP traffic harness. |
| `adapters/invoice-cents/` | Operator-reviewed dual-write/cents rollout adapter (`amounts.mjs`, `server.mjs`) and fallback legacy contract. |
| `fixtures/prs/` | 19 structural-gate fixtures and `release-train.txt` for `./demo all`. |
| `scripts/candidate.ts`, `scripts/handoff.ts`, `scripts/rollout.ts`, `scripts/gate.ts` | Handoff resolution, dynamic citation verification, interactive rollout console, and `./demo` CLI. |
| `test/` | Unit, classifier, pipeline, shadow rehearsal, generalization, KV-lock, hook, and handoff tests. |

## Verification & Local Commands

From this directory (`migration-release-agent/`):

```sh
npm test
npm run check
npx agent-sdk validate --dir .
npx agent-sdk tool call classify_migration --dir . --input '{"fixture":"contract-drop-dollars"}'
npx agent-sdk eval --dir . --list
```

Interactive local playground:

```sh
npx agent-sdk dev --dir .
```
