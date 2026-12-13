import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseGitHubPrContinuationKey } from "@grok/agent-sdk/channels/github";
import { defineTool, type ToolContext } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { appRoot } from "../lib/app-root.js";
import { classifyMigration } from "../lib/classify.js";
import {
  admittedRevision,
  currentPull,
  digest,
  excerpt,
  incomingSql as defaultIncomingSql,
  isSafeAppPath,
  MAX_SOURCE_BYTES,
  migrationPath as defaultMigrationPath,
  parseLegacyContract,
  repo,
  repository,
  reviewKey,
  sources,
  summarizeClassification,
  treeAt,
  type InspectionState,
} from "../lib/proposal.js";

async function listLocalAppFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string, relPrefix: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const appPath = `app/${rel}`;
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await walk(full, rel);
      } else if (stat.isFile() && stat.size > 0 && stat.size <= MAX_SOURCE_BYTES && isSafeAppPath(appPath)) {
        files.push(appPath);
      }
    }
  }
  await walk(root, "");
  return files.sort();
}

async function readLocalOptional(root: string, relPath: string): Promise<string | undefined> {
  try {
    const text = await readFile(path.join(root, relPath), "utf8");
    if (!text || Buffer.byteLength(text, "utf8") > MAX_SOURCE_BYTES || text.includes("\0")) return undefined;
    return text;
  } catch {
    return undefined;
  }
}

async function inspectLocal() {
  const root = appRoot();
  const read = (file: string) => readFile(path.join(root, file.slice("app/".length)), "utf8");
  const [sourceTexts, repoFiles, baseSeedSql] = await Promise.all([
    Promise.all(sources.map(async (file) => ({ file, text: await read(file) }))),
    listLocalAppFiles(root),
    readLocalOptional(root, "fixtures/seed.sql"),
  ]);

  const byPath = new Map(sourceTexts.map(({ file, text }) => [file, text]));
  const baseSchemaSql = byPath.get("app/db/schema.sql");
  const legacyText = byPath.get("app/services/legacy-queries.mjs") ?? "";
  const legacyContract = parseLegacyContract(legacyText);
  const classification = summarizeClassification(await classifyMigration(defaultIncomingSql, legacyContract));

  const evidence = [
    excerpt(defaultMigrationPath, defaultIncomingSql),
    ...sourceTexts.map(({ file, text }) => excerpt(file, text)),
  ];
  const inspectionId = digest(JSON.stringify({ pin: null, evidence }));

  const state: InspectionState = {
    pin: null,
    inspectionId,
    migrationPath: defaultMigrationPath,
    migrationPaths: [defaultMigrationPath],
    incomingSql: defaultIncomingSql,
    classification,
    repoFiles,
    evidence,
    ...(baseSchemaSql ? { baseSchemaSql } : {}),
    ...(baseSeedSql ? { baseSeedSql } : {}),
    legacyContract,
  };
  return state;
}

async function inspectGitHub(ctx: ToolContext) {
  const ref = parseGitHubPrContinuationKey(ctx.session.continuationKey ?? "");
  if (!ref || ref.host || ref.owner !== repo.owner || ref.repo !== repo.repo) {
    throw new Error("Expected this demo repository's GitHub pull request session.");
  }
  const gh = await ctx.host.github.getOctokit();
  const pin = await currentPull(gh, ref.number);
  const rawAdmitted = pin && (await ctx.host.kv.get(reviewKey(pin)));
  const parsedAdmitted = admittedRevision.safeParse(rawAdmitted);
  if (!pin || !parsedAdmitted.success) {
    throw new Error("No admitted revision for this PR.");
  }

  const [base, head] = await Promise.all([treeAt(gh, pin.baseSha), treeAt(gh, pin.headSha)]);

  const migrationEntries: Array<{ path: string; sql: string }> = [];
  for (const file of parsedAdmitted.data.files) {
    if (file.status === "added" && base.has(file.filename)) {
      throw new Error(`The migration already exists on the base: ${file.filename}`);
    }
    const text = await head.read(file.filename, file.sha);
    if (!text.trim()) throw new Error(`Empty migration file: ${file.filename}`);
    migrationEntries.push({ path: file.filename, sql: text });
  }

  const combinedSql = migrationEntries.map((m) => m.sql).join("\n");
  if (Buffer.byteLength(combinedSql, "utf8") > MAX_SOURCE_BYTES) {
    throw new Error("Combined migration SQL exceeds the 32 KiB review limit.");
  }

  const repoFiles = base.listAppFiles();
  const baseSchemaSql = base.has("app/db/schema.sql") ? await base.read("app/db/schema.sql") : undefined;
  const baseSeedSql = base.has("app/fixtures/seed.sql") ? await base.read("app/fixtures/seed.sql") : undefined;
  const legacyText = base.has("app/services/legacy-queries.mjs")
    ? await base.read("app/services/legacy-queries.mjs")
    : "";
  const legacyContract = parseLegacyContract(legacyText);
  const classification = summarizeClassification(await classifyMigration(combinedSql, legacyContract));

  const evidence = [
    ...migrationEntries.map(({ path: p, sql }) => excerpt(p, sql)),
    ...(baseSchemaSql ? [excerpt("app/db/schema.sql", baseSchemaSql)] : []),
  ];
  const inspectionId = digest(JSON.stringify({ pin, evidence }));
  const migrationPaths = migrationEntries.map((m) => m.path);

  const state: InspectionState = {
    pin,
    inspectionId,
    migrationPath: migrationPaths[0],
    migrationPaths,
    incomingSql: combinedSql,
    classification,
    repoFiles,
    evidence,
    ...(baseSchemaSql ? { baseSchemaSql } : {}),
    ...(baseSeedSql ? { baseSeedSql } : {}),
    legacyContract,
  };
  return state;
}

export default defineTool({
  description:
    "Read the incoming migration SQL, structural classification, base repository file list, and initial numbered evidence from the pinned PR or local playground scenario. No code execution.",
  inputSchema: z.strictObject({}),
  effect: "read",
  async execute(_, ctx) {
    const state = ctx.session.channelId === "github" ? await inspectGitHub(ctx) : await inspectLocal();
    await ctx.host.kv.put(`inspection:${ctx.session.id}`, state);
    return {
      inspectionId: state.inspectionId,
      pin: state.pin,
      migrationPath: state.migrationPath,
      migrationPaths: state.migrationPaths,
      incomingSql: state.incomingSql,
      classification: state.classification,
      repoFiles: state.repoFiles,
      evidence: state.evidence,
      source: state.pin ? repository : "local playground scenario",
    };
  },
});
