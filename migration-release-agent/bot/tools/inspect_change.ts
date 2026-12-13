import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseGitHubPrContinuationKey } from "@grok/agent-sdk/channels/github";
import { defineTool, type ToolContext } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { appRoot } from "../lib/app-root.js";
import {
  currentPull, digest, excerpt, incomingSql, migrationPath, repo, repository, reviewKey, sources,
  type GitHub,
} from "../lib/proposal.js";

// Fetch only regular blobs. The contents API alone can follow a symlink.
async function treeAt(gh: GitHub, ref: string) {
  const { data } = await gh.rest.git.getTree({ ...repo, tree_sha: ref, recursive: "1" });
  if (data.truncated) throw new Error("Cannot verify a truncated repository tree.");
  const tree = new Map(data.tree.map((entry) => [entry.path, entry]));
  return {
    has: (file: string) => tree.has(file),
    async read(file: string, expectedSha?: string) {
      const entry = tree.get(file);
      if (entry?.type !== "blob" || entry.mode !== "100644" || !entry.sha ||
          !entry.size || entry.size > 32_768 || (expectedSha && entry.sha !== expectedSha)) {
        throw new Error(`Unexpected file at ${ref}: ${file}`);
      }
      const { data: blob } = await gh.rest.git.getBlob({ ...repo, file_sha: entry.sha });
      if (blob.sha !== entry.sha || blob.encoding !== "base64" || blob.size !== entry.size) {
        throw new Error(`Unexpected blob: ${file}`);
      }
      return Buffer.from(blob.content, "base64").toString("utf8");
    },
  };
}

async function readChange(ctx: ToolContext) {
  if (ctx.session.channelId !== "github") {
    // Only the known local scenario is available outside GitHub. Read text,
    // never import the services, even when running from a development checkout.
    return {
      pin: null,
      sql: incomingSql,
      read: (file: string) => readFile(path.join(appRoot(), file.slice("app/".length)), "utf8"),
    };
  }

  const ref = parseGitHubPrContinuationKey(ctx.session.continuationKey ?? "");
  if (!ref || ref.host || ref.owner !== repo.owner || ref.repo !== repo.repo) {
    throw new Error("Expected this demo repository's GitHub pull request session.");
  }
  const gh = await ctx.host.github.getOctokit();
  const pin = await currentPull(gh, ref.number);
  const blob = pin && await ctx.host.kv.get(reviewKey(pin));
  if (!pin || typeof blob !== "string" || !blob) throw new Error("No admitted revision for this PR.");
  const [base, head] = await Promise.all([treeAt(gh, pin.baseSha), treeAt(gh, pin.headSha)]);
  if (base.has(migrationPath)) throw new Error("The migration already exists on the base.");
  return { pin, sql: await head.read(migrationPath, blob), read: base.read };
}

export default defineTool({
  description: "Read the incoming migration and numbered application evidence from the pinned PR or local playground scenario. No code execution.",
  inputSchema: z.strictObject({}),
  effect: "read",
  async execute(_, ctx) {
    const { pin, sql, read } = await readChange(ctx);
    if (sql !== incomingSql) throw new Error("Unsupported migration contents. Stop this review.");
    const evidence = [
      excerpt(migrationPath, sql),
      ...await Promise.all(sources.map(async (file) => excerpt(file, await read(file)))),
    ];
    const inspectionId = digest(JSON.stringify({ pin, evidence }));
    const result = { inspectionId, pin, evidence };
    await ctx.host.kv.put(`inspection:${ctx.session.id}`, result);
    return { ...result, source: pin ? repository : "local playground scenario" };
  },
});
