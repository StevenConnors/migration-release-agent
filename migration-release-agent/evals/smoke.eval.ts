import { defineEval, includes } from "@grok/agent-sdk/evals";

export default defineEval({
  tags: ["smoke"],
  description: "An expand migration is classified and sent to release.",
  async test(t) {
    await t.send(
      "The incoming pull request is fixture expand-amount-cents. Classify it and deploy it to release if it is safe.",
    );
    t.succeeded();
    t.calledTool("classify_migration");
    t.calledTool("deploy_release");
    t.check(t.reply ?? "", includes(/expand/i));
  },
});
