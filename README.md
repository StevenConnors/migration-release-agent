# Release migration gate

Billing and invoicing share one Postgres database. Money is still stored as `amount_dollars`. An incoming migration is deployed to **release** only when the SQL is expand-only. A contract change is refused. Prod is closed.

```sh
./demo expand-amount-cents
./demo contract-drop-dollars
./demo expand-amount-cents prod
```

Docker must be running for the expand path. The other two commands do not change the database.

## What is in this repo

| Path | Role |
| --- | --- |
| `app/` | Mock billing platform. Schema, seed data, both services, and three incoming migration pull requests. |
| `app/prs/expand-amount-cents` | Adds nullable `amount_cents`. Safe for release. |
| `app/prs/contract-drop-dollars` | Drops `amount_dollars`. Refused. |
| `app/prs/mixed-add-and-drop` | Adds cents and drops dollars in one file. Refused. |
| `migration-release-agent/` | The agent. Classify and deploy are code. The model does not get to decide that a drop is safe. |
| `demo` | One command. It calls `deploy_release` for a fixture and an environment. |

Release state is local and uncommitted: `app/environments/release/ledger.json` and `app/environments/release/applied/`. Prod has no database.

## What happens on a deploy

```mermaid
sequenceDiagram
  participant Change as Incoming migration
  participant Agent as migration-release-agent
  participant Gate as deploy_release
  participant DB as Release Postgres
  participant Apps as Billing and invoicing

  Change->>Agent: Fixture folder or GitHub pull request
  Agent->>Gate: classify_migration, then deploy_release
  alt Expand, and the target is release
    Gate->>DB: Apply the SQL once
    Gate->>Apps: Boot both services
    Apps-->>Agent: They still read amount_dollars
  else Contract, mixed SQL, or prod
    Gate-->>Agent: deployed false
    Note over DB: Release schema stays as it was
  end
```

GitHub is wired and not pointed at a repository yet. `bot/channels/github.ts` wakes on an opened, updated, or ready pull request, with `cloud: true`. Pass the repo when you serve or deploy:

```sh
npx agent-sdk serve --dir migration-release-agent --cursor-events --repo OWNER/REPO
```

Until that repo exists, `./demo` reads the fixture folders under `app/prs/`.

## How the gate decides

```mermaid
flowchart TD
  start[Incoming SQL] --> prod{environment is prod?}
  prod -->|yes| closed[Refuse. Prod is closed]
  prod -->|no| lint[Lint each statement]
  lint --> drop{Drop, rename, rewrite, or NOT NULL without a default?}
  drop -->|yes| refuse[Refuse. Phase is contract or refused]
  drop -->|no| expand{Every statement is an expand?}
  expand -->|no| refuse
  expand -->|yes| apply[Apply SQL to release if this id is not in the ledger]
  apply --> boot[Boot billing on 4181 and invoicing on 4182]
  boot --> ok[deployed true. Both still select amount_dollars]
```

Allowed expands are `ADD COLUMN` (nullable, or `NOT NULL` with a default), `CREATE TABLE`, `CREATE INDEX`, and `COMMENT ON`. Anything else fails closed.

The rollback note is written by the `rollback-scribe` subagent after an expand is accepted. That subagent does not deploy. A model turn is required for the note. `./demo` runs the gate without a model, so it does not write the note.

## Release after the expand

The expand fixture has been applied on this machine. Both services booted and returned the three seed invoices from `amount_dollars`. `amount_cents` is present and unused by those reads.

```mermaid
erDiagram
  INVOICES {
    text id PK
    text customer_name
    numeric amount_dollars "readers still use this"
    boolean tax_exempt
    integer amount_cents "nullable, added by the expand"
  }
```

| Invoice | Customer | amount_dollars | tax_exempt |
| --- | --- | --- | --- |
| inv-1001 | Northwind Freight | 120.50 | false |
| inv-1002 | Contoso Clinic | 0.00 | true |
| inv-1003 | Fabrikam Auto | 88.25 | false |

A second `./demo expand-amount-cents` does not apply the SQL again. It boots the services again. `./demo contract-drop-dollars` leaves this table as it is.

## What is still outside this loop

Sign-in, the playground, and evals need a Cursor credential (`npx agent-sdk login` in `migration-release-agent`). The hosted agent is the same project, deployed with the GitHub repo name passed in. Prod promotion and the contract migration are a later human step, not a tool this agent can call.
