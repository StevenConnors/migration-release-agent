# Billing platform

Legacy billing and invoicing services share one Postgres database. Money is stored as `amount_dollars`, and credit notes are negative invoices.

| Path | Role |
| --- | --- |
| `db/schema.sql`, `fixtures/seed.sql` | The baseline release database. |
| `services/legacy-queries.mjs` | Legacy statements and compatibility examples. The release gate imports it. |
| `services/amounts.mjs` | Reviewed dual-write and cents-read adapter. |
| `services/billing`, `services/invoicing` | HTTP services: `GET /health`, `GET /invoices`, `POST /invoices`, `PATCH /invoices/:id`. |
| `prs/<name>/migration.sql` | Incoming migration pull requests. The first line says the expected outcome. |
| `prs/release-train.txt` | Order and expected outcome for `./demo all`. |
| `scripts/release-db.sh` | Starts the release Postgres on 127.0.0.1:54329 with Docker, or a local cluster when Docker is absent. |
| `environments/prod` | Not a deploy target. |

`INVOICE_MODE=legacy` (default) uses dollars. `dual` writes both representations and reads dollars. `cents` still writes both and reads only cents. The last two require the signed bigint expansion. GET returns the original dollar strings and the `x-invoice-source` header. PATCH expects a decimal string; POST still accepts numeric amounts. Use the root `./demo migration --ui` to exercise all three modes against isolated data.
