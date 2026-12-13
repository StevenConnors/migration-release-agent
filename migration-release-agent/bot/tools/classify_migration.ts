import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { loadLegacy, readFixture } from "../lib/app-root.js";
import { classifyMigration } from "../lib/classify.js";

const Input = z
  .object({
    fixture: z
      .string()
      .optional()
      .describe("Folder name under fixtures/prs, such as expand-amount-cents."),
    sql: z.string().optional().describe("Draft SQL to review. Cannot be deployed; deploy reads the file."),
  })
  .refine((value) => Boolean(value.fixture) !== Boolean(value.sql), {
    message: "Pass either fixture or sql.",
  });

export default defineTool({
  description:
    "Classify a SQL migration statement by statement as expand, contract, backfill, locking, unverifiable, or structure, with a remedy for each refusal and the rollback SQL for an expand. Read-only.",
  inputSchema: Input,
  effect: "read",
  async execute(input) {
    const sql = input.fixture ? readFixture(input.fixture).sql : (input.sql ?? "");
    const legacy = await loadLegacy();
    const plan = await classifyMigration(sql, legacy.contract);
    return {
      migrationId: input.fixture ?? null,
      sha256: plan.sha256,
      phase: plan.phase,
      deployable: plan.deployable,
      concurrent: plan.concurrent,
      statements: plan.statements,
      rollbackSql: plan.deployable ? plan.rollbackSql : [],
    };
  },
});
