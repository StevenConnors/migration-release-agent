# Billing platform

Legacy billing and invoicing services share one Postgres database. Money is stored as `amount_dollars`. Release reads that column.

Incoming migrations live under `prs/`:

| Fixture | What it does | Release |
| --- | --- | --- |
| `expand-amount-cents` | Adds nullable `amount_cents` | Deploy, then boot |
| `contract-drop-dollars` | Drops `amount_dollars` | Refuse |
| `mixed-add-and-drop` | Adds cents and drops dollars | Refuse |

`environments/prod` is not a deploy target.

From the workspace root:

```sh
./demo expand-amount-cents
./demo contract-drop-dollars
./demo expand-amount-cents prod
```

The first command starts the release database with Docker, applies the expand, and boots both services. Docker is required for that path. The refuse paths do not need a running database.
