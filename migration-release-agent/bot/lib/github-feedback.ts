import * as z from "zod/v4";

const shaSchema = z.string().regex(/^[0-9a-f]{40}$/i);
const repoSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);

export const reviewVerdictSchema = z.enum(["approve", "changes_requested", "refuse"]);
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;

const statementSchema = z.object({
  index: z.number().optional(),
  sql: z.string().optional(),
  kind: z.string().optional(),
  category: z.string(),
  reason: z.string(),
  remedy: z.string().optional(),
});

const classificationSchema = z.object({
  phase: z.string(),
  deployable: z.boolean(),
  statements: z.array(statementSchema).optional(),
});

const probeResultSchema = z.object({
  name: z.string().optional(),
  label: z.string().optional(),
  ok: z.boolean(),
  detail: z.string().optional(),
  error: z.string().optional(),
  rowCount: z.number().int().nonnegative().optional(),
  code: z.string().optional(),
  constraint: z.string().optional(),
});

const rehearsalSchema = z.object({
  ok: z.boolean(),
  problems: z.array(z.string()).optional(),
  detail: z.string().optional(),
  probeResults: z.array(z.union([z.string(), probeResultSchema])).optional(),
});

export const reviewFeedbackSchema = z.object({
  verdict: reviewVerdictSchema.optional(),
  repository: repoSchema,
  pullNumber: z.number().int().positive(),
  baseSha: shaSchema,
  headSha: shaSchema,
  migrationPath: z.string().min(1).optional(),
  migrationPaths: z.array(z.string().min(1)).optional(),
  incomingSql: z.string().optional(),
  sql: z.string().nullable().optional(),
  findings: z.array(z.string()).default([]),
  plan: z.array(z.string()).default([]),
  artifactId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  classification: classificationSchema.optional(),
  rehearsal: rehearsalSchema.optional(),
});

export type ReviewFeedback = z.infer<typeof reviewFeedbackSchema>;
export type ReviewFeedbackInput = z.input<typeof reviewFeedbackSchema>;

export interface FeedbackGitHubClient {
  rest: {
    issues: {
      listComments(params: {
        owner: string;
        repo: string;
        issue_number: number;
        per_page?: number;
        page?: number;
      }): Promise<{ data: Array<{ id: number; body?: string | null }> }>;
      createComment(params: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }): Promise<{ data: { id: number } }>;
      updateComment(params: {
        owner: string;
        repo: string;
        comment_id: number;
        body: string;
      }): Promise<{ data: { id: number } }>;
    };
    pulls?: {
      listReviewComments?: (params: {
        owner: string;
        repo: string;
        pull_number: number;
        per_page?: number;
        page?: number;
      }) => Promise<{
        data: Array<{
          id: number;
          path?: string;
          body?: string | null;
          commit_id?: string | null;
          original_commit_id?: string | null;
        }>;
      }>;
      createReview?: (params: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id?: string;
        body?: string;
        event: "COMMENT";
        comments?: Array<{
          path: string;
          body: string;
          line?: number;
          side?: "LEFT" | "RIGHT";
          start_line?: number;
          start_side?: "LEFT" | "RIGHT";
        }>;
      }) => Promise<{ data: { id: number } }>;
    };
  };
}

export type PublishFeedbackOptions = {
  inlineSuggestion?: boolean;
  maxCommentPages?: number;
};

export type PublishFeedbackResult = {
  action: "created" | "updated";
  commentId: number | null;
  body: string;
  verdict: ReviewVerdict;
  inlineSuggestion: "created" | "skipped" | "not_applicable" | "failed";
  inlineSuggestionError?: string;
};

const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const HTML_TAG_OR_COMMENT = /<\/?(?:[a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)|<!--|-->/g;
const DEFAULT_MAX_PAGES = 10;

export function reviewMarker(pullNumber: number): string {
  return `<!-- migration-release-agent:review:${pullNumber} -->`;
}

export function suggestionMarker(headSha: string): string {
  return `<!-- migration-release-agent:suggestion:${headSha} -->`;
}

function normalizeSqlForCompare(sql: string): string {
  return sql.replace(/\r\n?/g, "\n").trim();
}

export function getMigrationPaths(review: Pick<ReviewFeedback, "migrationPath" | "migrationPaths">): string[] {
  const raw = review.migrationPaths && review.migrationPaths.length > 0
    ? review.migrationPaths
    : review.migrationPath
      ? [review.migrationPath]
      : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const cleaned = sanitizePath(entry);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

export function hasDifferentReplacementSql(review: Pick<ReviewFeedback, "sql" | "incomingSql">): boolean {
  if (!review.sql) return false;
  const replacement = normalizeSqlForCompare(review.sql);
  if (!replacement) return false;
  if (review.incomingSql === undefined) return true;
  return replacement !== normalizeSqlForCompare(review.incomingSql);
}

export function resolveVerdict(review: Pick<ReviewFeedback, "verdict" | "sql" | "incomingSql">): ReviewVerdict {
  if (review.verdict) return review.verdict;
  return hasDifferentReplacementSql(review) ? "changes_requested" : "approve";
}

export function sanitizeMarkdownText(text: string): string {
  return text
    .replace(CONTROL_CHARS, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`{3,}/g, (match) => "\\`".repeat(match.length))
    .replace(/~{3,}/g, (match) => "\\~".repeat(match.length))
    .trim();
}

function sanitizeTableCell(text: string): string {
  return sanitizeMarkdownText(text).replace(/\|/g, "\\|");
}

function sanitizePath(rawPath: string): string {
  return rawPath
    .replace(CONTROL_CHARS, "")
    .replace(/[\r\n]+/g, "")
    .replace(/[`<>]/g, "")
    .trim();
}

export function sanitizeCodeBlock(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_CHARS, "")
    .replace(/`{3,}/g, (match) => match.split("").join("\u200b"))
    .replace(/~{3,}/g, (match) => match.split("").join("\u200b"))
    .replace(HTML_TAG_OR_COMMENT, (match) => match.replace("<", "&lt;").replace(">", "&gt;"));
}

function isSafeRepoPath(filePath: string): boolean {
  if (!filePath || filePath.startsWith("/") || filePath.includes("\\")) return false;
  return filePath.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function blobUrl(repository: string, sha: string, filePath: string, line?: number): string {
  const encoded = filePath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  return `https://github.com/${repository}/blob/${sha}/${encoded}${line ? `#L${line}` : ""}`;
}

function linkifyCitations(
  sanitizedText: string,
  repository: string,
  baseSha: string,
  headSha: string,
  migrationPaths: Set<string>,
): string {
  return sanitizedText.replace(
    /(?<![/\w])`?\b(app\/[\w./-]+):(\d+)\b`?/g,
    (full, filePath: string, lineStr: string) => {
      if (!isSafeRepoPath(filePath)) return full;
      const line = Number(lineStr);
      if (!Number.isInteger(line) || line <= 0) return full;
      const sha = migrationPaths.has(filePath) ? headSha : baseSha;
      return `[\`${filePath}:${line}\`](${blobUrl(repository, sha, filePath, line)})`;
    },
  );
}

function verdictHeading(verdict: ReviewVerdict): string {
  switch (verdict) {
    case "approve":
      return "## Migration Engineer Review — Safe Expand";
    case "changes_requested":
      return "## Migration Engineer Review — Changes Requested";
    case "refuse":
      return "## Migration Engineer Review — Refused";
  }
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  return normalized ? normalized.split("\n") : [];
}

function buildCompactDiff(beforeSql: string, afterSql: string): string {
  const before = splitLines(beforeSql);
  const after = splitLines(afterSql);
  const m = before.length;
  const n = after.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (before[i] === after[j]) {
      lines.push(`  ${before[i]}`);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push(`- ${before[i]}`);
      i += 1;
    } else {
      lines.push(`+ ${after[j]}`);
      j += 1;
    }
  }
  while (i < m) {
    lines.push(`- ${before[i]}`);
    i += 1;
  }
  while (j < n) {
    lines.push(`+ ${after[j]}`);
    j += 1;
  }
  return lines.join("\n");
}

function formatMigrationPaths(repository: string, headSha: string, paths: string[]): string {
  if (paths.length === 0) return "_none_";
  return paths
    .map((filePath) =>
      isSafeRepoPath(filePath)
        ? `[\`${filePath}\`](${blobUrl(repository, headSha, filePath)})`
        : `\`${filePath}\``,
    )
    .join(", ");
}

function formatDeterministicChecks(review: ReviewFeedback): string[] {
  const lines: string[] = [
    "### Deterministic Checks",
    "",
    "| Check | Outcome | Details |",
    "| --- | --- | --- |",
  ];

  if (review.classification) {
    const phase = sanitizeTableCell(review.classification.phase);
    const outcome = review.classification.deployable ? `Pass (\`${phase}\`)` : `Blocked (\`${phase}\`)`;
    const count = review.classification.statements?.length;
    const details = count !== undefined
      ? `${count} statement${count === 1 ? "" : "s"} analyzed`
      : review.classification.deployable
        ? "Expand-only allowlist satisfied"
        : `Refused at phase \`${phase}\``;
    lines.push(`| **Static AST (\`libpg-query\`)** | ${outcome} | ${details} |`);
  } else {
    lines.push("| **Static AST (`libpg-query`)** | Not run in this turn | No static classification attached |");
  }

  if (review.rehearsal) {
    const outcome = review.rehearsal.ok ? "Pass" : "Failed";
    const problemCount = review.rehearsal.problems?.length ?? 0;
    const probeCount = review.rehearsal.probeResults?.length ?? 0;
    const detailText = review.rehearsal.detail
      ? sanitizeTableCell(review.rehearsal.detail)
      : problemCount > 0
        ? `${problemCount} problem${problemCount === 1 ? "" : "s"} detected`
        : probeCount > 0
          ? `${probeCount} probe${probeCount === 1 ? "" : "s"} evaluated`
          : review.rehearsal.ok
            ? "Shadow database rehearsal succeeded"
            : "Shadow database rehearsal failed";
    lines.push(`| **Shadow PostgreSQL Rehearsal** | ${outcome} | ${detailText} |`);
  } else {
    lines.push("| **Shadow PostgreSQL Rehearsal** | Not run in this turn | Shadow PostgreSQL rehearsal was not run in this turn |");
  }

  const statements = review.classification?.statements ?? [];
  if (statements.length > 0) {
    lines.push("", "**Statement breakdown:**");
    for (const stmt of statements) {
      const cat = sanitizeMarkdownText(stmt.category);
      const reason = sanitizeMarkdownText(stmt.reason);
      const remedy = stmt.remedy ? ` — _Remedy:_ ${sanitizeMarkdownText(stmt.remedy)}` : "";
      lines.push(`- \`${cat}\`: ${reason}${remedy}`);
    }
  }

  const problems = review.rehearsal?.problems ?? [];
  if (problems.length > 0) {
    lines.push("", "**Rehearsal problems:**");
    for (const problem of problems) {
      lines.push(`- ${sanitizeMarkdownText(problem)}`);
    }
  }

  const probes = review.rehearsal?.probeResults ?? [];
  if (probes.length > 0) {
    lines.push("", "**Rehearsal probes:**");
    for (const probe of probes) {
      if (typeof probe === "string") {
        lines.push(`- ${sanitizeMarkdownText(probe)}`);
      } else {
        const status = probe.ok ? "PASS" : "FAIL";
        const label = probe.label ?? probe.name ?? "probe";
        const extra =
          probe.error ??
          probe.detail ??
          (probe.rowCount !== undefined ? `${probe.rowCount} row(s)` : undefined);
        const suffix = extra ? ` — ${sanitizeMarkdownText(extra)}` : "";
        lines.push(`- **${status}** \`${sanitizeMarkdownText(label)}\`${suffix}`);
      }
    }
  }

  return lines;
}

export function formatReviewComment(input: ReviewFeedbackInput): string {
  const review = reviewFeedbackSchema.parse(input);
  const verdict = resolveVerdict(review);
  const migrationPaths = getMigrationPaths(review);
  const migrationPathSet = new Set(migrationPaths);

  const sections: string[] = [
    reviewMarker(review.pullNumber),
    verdictHeading(verdict),
    "",
    `**Revision:** \`${review.baseSha.slice(0, 8)}..${review.headSha.slice(0, 8)}\` · **Migration:** ${formatMigrationPaths(review.repository, review.headSha, migrationPaths)}`,
    "",
    ...formatDeterministicChecks(review),
    "",
    "### Findings",
    "",
  ];

  if (review.findings.length > 0) {
    for (const finding of review.findings) {
      const safe = sanitizeMarkdownText(finding);
      sections.push(`- ${linkifyCitations(safe, review.repository, review.baseSha, review.headSha, migrationPathSet)}`);
    }
  } else {
    sections.push("- No findings recorded.");
  }

  if (hasDifferentReplacementSql(review) && review.sql) {
    const safeSql = sanitizeCodeBlock(review.sql).trimEnd();
    sections.push(
      "",
      "### Suggested Safer SQL",
      "",
      "```sql",
      safeSql,
      "```",
    );
    if (review.incomingSql && normalizeSqlForCompare(review.incomingSql).length > 0) {
      const diff = sanitizeCodeBlock(buildCompactDiff(review.incomingSql, review.sql));
      if (diff.trim().length > 0) {
        sections.push(
          "",
          "```diff",
          diff,
          "```",
        );
      }
    }
  }

  if (review.plan.length > 0) {
    const label = review.plan.length === 1 ? "1 step" : `${review.plan.length} steps`;
    sections.push(
      "",
      "<details>",
      `<summary>Rollout & verification plan (${label})</summary>`,
      "",
      ...review.plan.map((step, index) => {
        const safe = sanitizeMarkdownText(step);
        return `${index + 1}. ${linkifyCitations(safe, review.repository, review.baseSha, review.headSha, migrationPathSet)}`;
      }),
      "",
      "</details>",
    );
  }

  const meta: string[] = [];
  if (review.artifactId) meta.push(`Artifact: \`${sanitizeMarkdownText(review.artifactId)}\``);
  if (review.sessionId) meta.push(`Session: \`${sanitizeMarkdownText(review.sessionId)}\``);
  if (review.model) meta.push(`Model: \`${sanitizeMarkdownText(review.model)}\``);

  sections.push("", "---");
  if (meta.length > 0) sections.push(meta.join(" · "));
  sections.push("_Review-only advisory — this agent cannot approve, merge, or deploy._");

  return `${sections.join("\n")}\n`;
}

export function formatSuggestionBody(sql: string, options?: { headSha?: string }): string {
  const cleanedSql = sql
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_CHARS, "")
    .replace(HTML_TAG_OR_COMMENT, (match) => match.replace("<", "&lt;").replace(">", "&gt;"))
    .replace(/\n+$/, "");
  const backtickMatches = cleanedSql.match(/`+/g) ?? [];
  const longestBackticks = backtickMatches.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longestBackticks + 1));

  const lines: string[] = [];
  if (options?.headSha && shaSchema.safeParse(options.headSha).success) {
    lines.push(suggestionMarker(options.headSha));
  }
  lines.push(
    "Suggested safer expand migration:",
    "",
    `${fence}suggestion`,
    cleanedSql,
    fence,
  );
  return lines.join("\n");
}

function splitOwnerRepo(repository: string): { owner: string; repo: string } {
  const [owner, repo] = repository.split("/");
  return { owner, repo };
}

async function findExistingReviewComment(
  gh: FeedbackGitHubClient,
  owner: string,
  repo: string,
  pullNumber: number,
  marker: string,
  maxPages: number,
): Promise<{ id: number; body?: string | null } | null> {
  for (let page = 1; page <= maxPages; page += 1) {
    const params = page === 1
      ? { owner, repo, issue_number: pullNumber, per_page: 100 }
      : { owner, repo, issue_number: pullNumber, per_page: 100, page };
    const { data } = await gh.rest.issues.listComments(params);
    const match = data.find((comment) => typeof comment.body === "string" && comment.body.includes(marker));
    if (match) return match;
    if (data.length < 100) break;
  }
  return null;
}

async function hasExistingSuggestion(
  gh: FeedbackGitHubClient,
  owner: string,
  repo: string,
  pullNumber: number,
  targetPath: string,
  headSha: string,
  expectedBody: string,
  maxPages: number,
): Promise<boolean> {
  const listReviewComments = gh.rest.pulls?.listReviewComments;
  if (!listReviewComments) return false;
  const marker = suggestionMarker(headSha);
  for (let page = 1; page <= maxPages; page += 1) {
    const params = page === 1
      ? { owner, repo, pull_number: pullNumber, per_page: 100 }
      : { owner, repo, pull_number: pullNumber, per_page: 100, page };
    const { data } = await listReviewComments(params);
    const found = data.some((comment) => {
      if (comment.path !== targetPath) return false;
      const body = comment.body ?? "";
      if (body === expectedBody) return true;
      const sameCommit = comment.commit_id === headSha || comment.original_commit_id === headSha;
      return sameCommit && body.includes(marker);
    });
    if (found) return true;
    if (data.length < 100) break;
  }
  return false;
}

export async function publishGitHubFeedback(
  gh: FeedbackGitHubClient,
  input: ReviewFeedbackInput,
  options: PublishFeedbackOptions = {},
): Promise<PublishFeedbackResult> {
  const review = reviewFeedbackSchema.parse(input);
  const verdict = resolveVerdict(review);
  const body = formatReviewComment(review);
  const marker = reviewMarker(review.pullNumber);
  const { owner, repo } = splitOwnerRepo(review.repository);
  const maxPages = Math.max(1, options.maxCommentPages ?? DEFAULT_MAX_PAGES);

  const existing = await findExistingReviewComment(gh, owner, repo, review.pullNumber, marker, maxPages);
  let action: "created" | "updated";
  let commentId: number | null;
  if (existing) {
    const updated = await gh.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    });
    action = "updated";
    commentId = updated.data?.id ?? existing.id;
  } else {
    const created = await gh.rest.issues.createComment({
      owner,
      repo,
      issue_number: review.pullNumber,
      body,
    });
    action = "created";
    commentId = created.data?.id ?? null;
  }

  let inlineSuggestion: PublishFeedbackResult["inlineSuggestion"] = "not_applicable";
  let inlineSuggestionError: string | undefined;

  const migrationPaths = getMigrationPaths(review);
  const incomingLines = review.incomingSql ? splitLines(review.incomingSql) : [];
  const shouldSuggestInline =
    options.inlineSuggestion !== false &&
    migrationPaths.length === 1 &&
    isSafeRepoPath(migrationPaths[0]) &&
    hasDifferentReplacementSql(review) &&
    typeof review.sql === "string" &&
    incomingLines.length > 0 &&
    typeof gh.rest.pulls?.createReview === "function";

  if (shouldSuggestInline && review.sql) {
    const targetPath = migrationPaths[0];
    const suggestionBody = formatSuggestionBody(review.sql, { headSha: review.headSha });
    const lineCount = incomingLines.length;
    try {
      const alreadyExists = await hasExistingSuggestion(
        gh,
        owner,
        repo,
        review.pullNumber,
        targetPath,
        review.headSha,
        suggestionBody,
        maxPages,
      );
      if (alreadyExists) {
        inlineSuggestion = "skipped";
      } else {
        const inlineComment = lineCount > 1
          ? {
              path: targetPath,
              start_line: 1,
              start_side: "RIGHT" as const,
              line: lineCount,
              side: "RIGHT" as const,
              body: suggestionBody,
            }
          : {
              path: targetPath,
              line: 1,
              side: "RIGHT" as const,
              body: suggestionBody,
            };
        await gh.rest.pulls!.createReview!({
          owner,
          repo,
          pull_number: review.pullNumber,
          commit_id: review.headSha,
          event: "COMMENT",
          body: "",
          comments: [inlineComment],
        });
        inlineSuggestion = "created";
      }
    } catch (error) {
      inlineSuggestion = "failed";
      inlineSuggestionError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    action,
    commentId,
    body,
    verdict,
    inlineSuggestion,
    ...(inlineSuggestionError ? { inlineSuggestionError } : {}),
  };
}
