import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { releaseStatus } from "../lib/pipeline.js";

export default defineTool({
  description:
    "Show what release holds: the migration ledger, which app/prs migrations are applied, pending, or changed after apply, and any drift between release and baseline plus ledger. Does not change release.",
  inputSchema: z.object({
    checkDrift: z.boolean().optional().describe("Rebuild a shadow copy to check drift. Defaults to true."),
  }),
  effect: "read",
  async execute(input) {
    return releaseStatus({ checkDrift: input.checkDrift ?? true });
  },
});
