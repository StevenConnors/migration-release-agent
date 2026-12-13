import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { appRoot } from "../lib/app-root.js";
import {
  inspectionState,
  isSafeAppPath,
  MAX_SOURCE_BYTES,
  readNumberedLines,
  treeAt,
  withSessionLock,
  type EvidenceFile,
} from "../lib/proposal.js";

const Input = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(256)
    .describe("Repository-relative file path under app/, such as app/services/legacy-queries.mjs."),
});

async function readLocalSafeFile(appPath: string): Promise<string> {
  const root = path.resolve(appRoot());
  const rel = appPath.slice("app/".length);
  const resolved = path.resolve(root, rel);
  const relativeCheck = path.relative(root, resolved);
  if (!relativeCheck || relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) {
    throw new Error(`Path escapes app root: ${appPath}`);
  }

  // Verify no path component is a symlink before reading.
  const segments = rel.split("/");
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink: ${appPath}`);
    }
  }

  const fileStat = await lstat(resolved);
  if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_SOURCE_BYTES) {
    throw new Error(`Unexpected file: ${appPath}`);
  }

  const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(resolved)]);
  const realRel = path.relative(realRoot, realTarget);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(`Resolved path escapes app root: ${appPath}`);
  }

  const text = await readFile(resolved, "utf8");
  if (!text || Buffer.byteLength(text, "utf8") > MAX_SOURCE_BYTES || text.includes("\0")) {
    throw new Error(`Invalid text file: ${appPath}`);
  }
  return text;
}

function mergeEvidence(existing: EvidenceFile[], added: EvidenceFile): EvidenceFile[] {
  const idx = existing.findIndex((item) => item.path === added.path);
  if (idx === -1) return [...existing, added];
  const byLine = new Map<number, string>();
  for (const entry of existing[idx].lines) byLine.set(entry.line, entry.text);
  for (const entry of added.lines) byLine.set(entry.line, entry.text);
  const merged: EvidenceFile = {
    path: added.path,
    lines: [...byLine.entries()].sort((a, b) => a[0] - b[0]).map(([line, text]) => ({ line, text })),
  };
  return existing.map((item, i) => (i === idx ? merged : item));
}

export default defineTool({
  description:
    "Read any regular text file under app/ from the inspected base revision as numbered lines, and record it as citable evidence for propose_change. Read-only, no code execution.",
  inputSchema: Input,
  effect: "read",
  async execute(input, ctx) {
    const prior = inspectionState.safeParse(await ctx.host.kv.get(`inspection:${ctx.session.id}`));
    if (!prior.success) {
      throw new Error("Call inspect_change first before reading repository files.");
    }
    if (!isSafeAppPath(input.path)) {
      throw new Error(`Invalid repository path: ${input.path}`);
    }
    const existingEvidence = prior.data.evidence.find((item) => item.path === input.path);
    if (!prior.data.repoFiles.includes(input.path)) {
      if (existingEvidence) {
        return {
          path: existingEvidence.path,
          lines: existingEvidence.lines,
          totalLines: existingEvidence.lines[existingEvidence.lines.length - 1]?.line ?? existingEvidence.lines.length,
        };
      }
      throw new Error(`File is not in the inspected base tree: ${input.path}`);
    }

    let text: string;
    if (prior.data.pin) {
      const gh = await ctx.host.github.getOctokit();
      const base = await treeAt(gh, prior.data.pin.baseSha);
      text = await base.read(input.path);
    } else {
      text = await readLocalSafeFile(input.path);
    }

    const numbered = readNumberedLines(input.path, text);
    await withSessionLock(ctx.session.id, async () => {
      const latest = inspectionState.safeParse(await ctx.host.kv.get(`inspection:${ctx.session.id}`));
      if (!latest.success || latest.data.inspectionId !== prior.data.inspectionId) return;
      const updated = {
        ...latest.data,
        evidence: mergeEvidence(latest.data.evidence, numbered),
      };
      await ctx.host.kv.put(`inspection:${ctx.session.id}`, updated);
    });

    return {
      path: numbered.path,
      lines: numbered.lines,
      totalLines: text.split("\n").length,
    };
  },
});
