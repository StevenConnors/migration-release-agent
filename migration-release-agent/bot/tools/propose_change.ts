import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineTool } from "@grok/agent-sdk/tools";
import { adapterDir } from "../lib/app-root.js";
import {
  checkCitations,
  currentPull,
  digest,
  inspectionState,
  migrationPath as defaultMigrationPath,
  proposalInput,
  repository,
  reviewKey,
  validateProposal,
  validateReviewProposal,
} from "../lib/proposal.js";

function matchesInvoiceRecipe(input: {
  migrationPath: string;
  sql: string | null;
  findings: string[];
  signedCents?: boolean;
  dualWrite?: boolean;
}): boolean {
  if (input.migrationPath !== defaultMigrationPath || !input.sql) return false;
  if (input.signedCents !== true || input.dualWrite !== true) return false;
  try {
    validateProposal({
      sql: input.sql,
      findings: input.findings,
      signedCents: input.signedCents,
      dualWrite: input.dualWrite,
    });
    return true;
  } catch {
    return false;
  }
}

export default defineTool({
  description:
    "Stage a JSON review artifact with your verdict ('approve', 'changes_requested', or 'refuse'), optional expand-only replacement SQL, cited findings, and rollout plan. Never applies a migration, changes GitHub, or deploys.",
  inputSchema: proposalInput,
  effect: "idempotent",
  async execute(input, ctx) {
    const prior = inspectionState.safeParse(await ctx.host.kv.get(`inspection:${ctx.session.id}`));
    if (!prior.success || prior.data.inspectionId !== input.inspectionId) {
      throw new Error("Call inspect_change first and use its current inspectionId.");
    }
    const {
      pin,
      evidence,
      inspectionId,
      migrationPath,
      migrationPaths,
      incomingSql,
      classification,
      legacyContract,
      rehearsal,
    } = prior.data;

    const validated = await validateReviewProposal(input, {
      incomingSql,
      incomingClassification: classification,
      legacyContract: legacyContract ?? {},
    });

    const requiredPaths = [
      ...migrationPaths,
      ...(evidence.some((e) => e.path === "app/db/schema.sql") ? ["app/db/schema.sql"] : []),
    ];
    checkCitations(validated.findings, evidence, requiredPaths);

    if (pin) {
      const live = await currentPull(await ctx.host.github.getOctokit(), pin.pullNumber);
      if (!live || reviewKey(live) !== reviewKey(pin)) {
        throw new Error("The PR changed or closed. Do not stage this stale proposal.");
      }
    }

    // Package the operator's reviewed adapter only when the strict invoice-cents
    // recipe and compatibility flags are chosen. Never input evidence or PR code.
    let adapterSummary: { path: string; sha256: string } | undefined;
    let adapterFull: { path: string; sha256: string; contents: string } | undefined;
    if (
      matchesInvoiceRecipe({
        migrationPath,
        sql: validated.sql,
        findings: validated.findings,
        signedCents: input.signedCents,
        dualWrite: input.dualWrite,
      })
    ) {
      const contents = await readFile(path.join(adapterDir("invoice-cents"), "amounts.mjs"), "utf8");
      const sha256 = digest(contents);
      adapterSummary = { path: "adapters/invoice-cents/amounts.mjs", sha256 };
      adapterFull = { path: "adapters/invoice-cents/amounts.mjs", sha256, contents };
    }

    const summary = {
      verdict: validated.verdict,
      sql: validated.sql,
      findings: validated.findings,
      plan: input.plan,
      ...(input.signedCents !== undefined ? { signedCents: input.signedCents } : {}),
      ...(input.dualWrite !== undefined ? { dualWrite: input.dualWrite } : {}),
      source: pin ? "github" : "playground",
      repository,
      pullNumber: pin?.pullNumber ?? null,
      baseSha: pin?.baseSha ?? null,
      headSha: pin?.headSha ?? null,
      inspectionId,
      migrationPath,
      migrationPaths,
      incomingSql,
      classification,
      ...(rehearsal ? { rehearsal } : {}),
      ...(adapterSummary ? { adapter: adapterSummary } : {}),
    };

    const proposal = {
      ...summary,
      evidence,
      ...(adapterFull ? { adapter: adapterFull } : {}),
    };

    const title = pin
      ? `Migration review #${pin.pullNumber} (${migrationPath}) @ ${pin.headSha.slice(0, 12)}`
      : `Migration review (${migrationPath}, playground)`;

    const artifact = await ctx.artifacts.tag({
      kind: "migration-proposal",
      key: pin ? reviewKey(pin) : `playground:${ctx.session.id}:${inspectionId}`,
      title,
      data: summary,
      contents: JSON.stringify(proposal, null, 2) + "\n",
      contentType: "application/json",
      source: "model",
    });

    const result = {
      ...summary,
      artifactId: artifact.id,
      download: `/v1/artifacts/${artifact.id}/content`,
      deployed: false,
    };

    await ctx.host.kv.put(`proposal:${ctx.session.id}`, result);
    return result;
  },
});
