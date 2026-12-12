import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { runReleaseGate } from "../lib/pipeline.js";

export default defineTool({
  description:
    "Run the release gate for one migration file: classify, take the release lock, check the ledger and drift, rehearse on a shadow copy, apply in one transaction, then verify the release app. Refuses anything that is not expand-only, and any prod target.",
  inputSchema: z.object({
    fixture: z.string().describe("Folder name under app/prs. The gate reads and checksums the file itself."),
    environment: z
      .enum(["release", "prod"])
      .optional()
      .describe("Target environment. Prod is always refused."),
  }),
  effect: "idempotent",
  async execute(input, ctx) {
    return runReleaseGate({
      fixture: input.fixture,
      environment: input.environment ?? "release",
      skipApply: ctx.session.purpose === "eval",
    });
  },
});
