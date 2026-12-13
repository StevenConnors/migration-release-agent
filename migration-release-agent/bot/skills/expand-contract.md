---
description: Investigate a proposed migration against actual application behavior and prepare an expand/contract review.
---

# Expand / contract review

Use only `inspect_change` for the proposed PR and source evidence. A playground investigation is a local scenario, not a live GitHub review.

1. Follow each service entry point through the common HTTP code and query definitions. Which operations and wire formats must keep working? Cite the inspected `app/path:line` for each link in the chain.
2. Compare the entire representable domain, not only the seed rows. Calculate boundaries in the proposed units. Trace a real compatibility example through each proposed statement. Distinguish checks on historical rows from enforcement on new inserts, updates and backfill.
3. Design the narrowest compatible expansion. Supply the complete replacement DDL in `propose_change` as one `ALTER TABLE … ADD COLUMN …;` statement, without comments or Markdown. Decide whether the new representation needs a sign and how both versions can coexist. Explain the decisions using the inspected evidence.
4. Describe the application transition separately: which reads and writes change, how conversions stay exact, the order of rollout, restartable data movement, parity checks and criteria for switching readers. State how to roll back safely at each point. Defer destructive cleanup to separate review.
5. Stage the proposal only. The host pairs supported decisions with a reviewed adapter. Never claim that the release controller has run from a successful `propose_change` result.

## Explicit fixture or draft reviews

Use `classify_migration` only. An expand is structurally additive, not proof of compatibility. Flag contract changes that remove or tighten existing behavior, backfills that belong in a separate job, blocking DDL, unverifiable SQL or invalid migration structure. Explain each refusal and remedy.
