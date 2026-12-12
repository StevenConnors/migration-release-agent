import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { migrationId, readFixture } from "../lib/app-root.js";
import { lintMigration } from "../lib/lint.js";

const Input = z
  .object({
    fixture: z
      .string()
      .optional()
      .describe("Folder name under app/prs, such as expand-amount-cents."),
    sql: z.string().optional().describe("Migration SQL from the pull request."),
  })
  .refine((value) => Boolean(value.fixture) !== Boolean(value.sql), {
    message: "Pass either fixture or sql.",
  });

export default defineTool({
  description:
    "Classify an incoming SQL migration as expand, contract, or refused. Read this before any release deploy. This does not change a database.",
  inputSchema: Input,
  effect: "read",
  async execute(input) {
    const loaded = input.fixture ? readFixture(input.fixture) : null;
    const sql = loaded?.sql ?? input.sql ?? "";
    const lint = lintMigration(sql);
    return {
      migrationId: migrationId(input.fixture, sql),
      ...lint,
    };
  },
});
