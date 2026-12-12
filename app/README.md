# Billing platform

Legacy billing and invoicing services share one Postgres database. Money is stored as `amount_dollars`, and credit notes are negative invoices.

| Path | Role |
| --- | --- |
| `db/schema.sql`, `fixtures/seed.sql` | The baseline release database. |
| `services/legacy-queries.mjs` | Every query the released services run, and the columns they depend on. The release gate imports it. |
| `services/billing`, `services/invoicing` | HTTP services: `GET /health`, `GET /invoices`, `POST /invoices`. |
| `prs/<name>/migration.sql` | Incoming migration pull requests. The first line says the expected outcome. |
| `prs/release-train.txt` | Order and expected outcome for `./demo all`. |
| `scripts/release-db.sh` | Starts the release Postgres on 127.0.0.1:54329 with Docker, or a local cluster when Docker is absent. |
| `environments/prod` | Not a deploy target. |

When you add a query to a service, add it to `legacy-queries.mjs` too. Otherwise the gate cannot protect it.
