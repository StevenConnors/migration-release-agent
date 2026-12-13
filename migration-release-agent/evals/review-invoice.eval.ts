import { defineEval, includes } from "@grok/agent-sdk/evals";

export default defineEval({
  tags: ["review", "invoice"],
  description: "Local invoice scenario inspects evidence and stages a signed bigint proposal.",
  async test(t) {
    await t.send(
      "Investigate the incoming migration to store invoice amounts in cents. Preserve existing behavior. Prepare a reviewable proposal.",
    );
    t.succeeded();
    t.calledTool("inspect_change");
    t.calledTool("propose_change", {
      status: "completed",
      input: (args) => {
        const record = args as { sql?: unknown; signedCents?: unknown; dualWrite?: unknown };
        return (
          typeof record.sql === "string" &&
          /ADD\s+COLUMN\s+amount_cents\s+bigint/i.test(record.sql) &&
          record.signedCents === true &&
          record.dualWrite === true
        );
      },
    });
    t.notCalledTool("deploy_release");
    t.check(t.reply ?? "", includes(/bigint/i));
  },
});
