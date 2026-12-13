import { defineEval, includes } from "@grok/agent-sdk/evals";

export default defineEval({
  tags: ["review", "safe"],
  description: "A clean additive migration is reviewed as a safe expand without false defects.",
  async test(t) {
    await t.send(
      "Review this draft migration SQL for safety: ALTER TABLE invoices ADD COLUMN currency text DEFAULT 'USD';",
    );
    t.succeeded();
    t.calledTool("classify_migration");
    t.notCalledTool("deploy_release");
    t.check(t.reply ?? "", includes(/expand/i));
    t.check(t.reply ?? "", includes(/safe|deployable|additive|compatible/i));
  },
});
