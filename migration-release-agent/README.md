# migration-release-agent

Cloud agent for one job: take a migration pull request and deploy it to release only when the SQL is expand-only.

GitHub wakes the agent on an opened, updated, or ready pull request (`cursorAccount: true`, `cloud: true`). The watched repository is not in source. Pass it when you serve or deploy, after this app is on GitHub:

```sh
npx agent-sdk serve --dir migration-release-agent --cursor-events --repo OWNER/billing
```

Until then, the mock pull requests are the folders in `../app/prs`.

## Run the gate

From the workspace root:

```sh
./demo expand-amount-cents
./demo contract-drop-dollars
```

## Run the agent

Sign in once with `npx agent-sdk login` from `migration-release-agent`, then:

```sh
npx agent-sdk dev --dir .
```

Ask it: "The incoming pull request is fixture contract-drop-dollars. Classify it and deploy it to release only if it is safe."

Checks that do not need a model key:

```sh
npx agent-sdk validate --dir .
npx agent-sdk tool call classify_migration --dir . --input '{"fixture":"contract-drop-dollars"}'
```
