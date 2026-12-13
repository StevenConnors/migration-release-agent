import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineTool } from "@grok/agent-sdk/tools";
import { adapterDir } from "../lib/app-root.js";
import {
  checkCitations, currentPull, digest, incomingSql, inspection, migrationPath, proposalInput,
  repository, reviewKey, validateProposal,
} from "../lib/proposal.js";

export default defineTool({
  description: "Stage a JSON review artifact from your SQL, cited findings, rollout plan and compatibility decisions. Never applies a migration, changes GitHub, or deploys.",
  inputSchema: proposalInput,
  effect: "idempotent",
  async execute(input, ctx) {
    const prior = inspection.safeParse(await ctx.host.kv.get(`inspection:${ctx.session.id}`));
    if (!prior.success || prior.data.inspectionId !== input.inspectionId) {
      throw new Error("Call inspect_change first and use its current inspectionId.");
    }
    const { pin, evidence, inspectionId } = prior.data;
    const { sql, findings } = validateProposal(input);
    checkCitations(findings, evidence);
    if (pin) {
      const live = await currentPull(await ctx.host.github.getOctokit(), pin.pullNumber);
      if (!live || reviewKey(live) !== reviewKey(pin)) {
        throw new Error("The PR changed or closed. Do not stage this stale proposal.");
      }
    }

    // Package the operator's reviewed adapter as text only after the model
    // chooses it. It is never input evidence or code supplied by the PR.
    const contents = await readFile(path.join(adapterDir("invoice-cents"), "amounts.mjs"), "utf8");
    const summary = {
      sql, findings, plan: input.plan, signedCents: input.signedCents, dualWrite: input.dualWrite,
      source: pin ? "github" : "playground", repository,
      pullNumber: pin?.pullNumber ?? null, baseSha: pin?.baseSha ?? null, headSha: pin?.headSha ?? null,
      inspectionId, migrationPath,
      adapter: { path: "adapters/invoice-cents/amounts.mjs", sha256: digest(contents) },
    };
    const proposal = { ...summary, evidence, incomingSql, adapter: { ...summary.adapter, contents } };
    const artifact = await ctx.artifacts.tag({
      kind: "migration-proposal",
      key: pin ? reviewKey(pin) : `playground:${ctx.session.id}:${inspectionId}`,
      title: pin ? `Invoice migration #${pin.pullNumber} @ ${pin.headSha.slice(0, 12)}` : "Invoice migration (playground)",
      data: summary,
      contents: JSON.stringify(proposal, null, 2) + "\n",
      contentType: "application/json",
      source: "model",
    });
    await ctx.host.kv.put(`proposal:${ctx.session.id}`, { ...summary, incomingSql, artifactId: artifact.id });
    return {
      ...summary, artifactId: artifact.id, download: `/v1/artifacts/${artifact.id}/content`,
      deployed: false,
    };
  },
});
