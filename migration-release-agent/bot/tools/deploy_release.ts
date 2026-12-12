import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { migrationId, readFixture } from "../lib/app-root.js";
import { deployToRelease } from "../lib/release.js";

const Input = z
  .object({
    fixture: z
      .string()
      .optional()
      .describe("Folder name under app/prs, such as expand-amount-cents."),
    sql: z.string().optional().describe("Migration SQL from the pull request."),
    environment: z
      .enum(["release", "prod"])
      .optional()
      .describe("Target environment. Prod is always refused."),
  })
  .refine((value) => Boolean(value.fixture) !== Boolean(value.sql), {
    message: "Pass either fixture or sql.",
  });

export default defineTool({
  description:
    "Deploy an expand-only migration to the release database, then boot billing and invoicing. Refuses contract SQL and any prod target. Call classify_migration first.",
  inputSchema: Input,
  effect: "idempotent",
  async execute(input, ctx) {
    const loaded = input.fixture ? readFixture(input.fixture) : null;
    const sql = loaded?.sql ?? input.sql ?? "";
    return deployToRelease({
      sql,
      migrationId: migrationId(input.fixture, sql),
      environment: input.environment ?? "release",
      skipApply: ctx.session.purpose === "eval",
    });
  },
});
