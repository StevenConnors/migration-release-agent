import { defaultGitHubAuth, githubChannel } from "@grok/agent-sdk/channels/github";
import { supportsKvCas } from "@grok/agent-sdk/kv";
import {
  currentPull,
  listPullMigrationFiles,
  repo,
  repository,
  reviewKey,
  type AdmittedRevision,
} from "../lib/proposal.js";

export default githubChannel({
  botName: "migration-release-agent",
  // "read" covers pull requests but not repository contents, which
  // inspect_change and read_repo_file need. No hook or tool writes to GitHub.
  cursorAccount: { repos: [repository], permissions: "pr-write" },
  cloud: false,
  deliverReplies: false,
  progress: { reactions: false },
  webhookEvents: ["pull_request"],
  onComment: () => null,
  async onPullRequest(ctx, pr) {
    if (
      ctx.repository.fullName !== repository ||
      ctx.repository.owner !== repo.owner ||
      ctx.repository.name !== repo.repo ||
      pr.draft ||
      pr.merged ||
      !["opened", "synchronize", "ready_for_review", "reopened"].includes(pr.action)
    ) {
      return null;
    }

    const gh = await ctx.github.getOctokit();
    const pin = await currentPull(gh, pr.number);
    if (!pin || pin.headSha !== pr.headSha || (pr.baseSha && pin.baseSha !== pr.baseSha)) return null;

    const key = reviewKey(pin);
    const { kv } = ctx.host;
    if (await kv.get(key)) return null;

    const files = await listPullMigrationFiles(gh, pin.pullNumber);
    if (files.length === 0) return null;

    const admitted: AdmittedRevision = { files };
    // Prefer an atomic claim. Plain KV can race, so tagging is also idempotent.
    if (supportsKvCas(kv)) {
      if (!(await kv.putIfAbsent(key, admitted)).ok) return null;
    } else {
      await kv.put(key, admitted);
    }

    return {
      auth: defaultGitHubAuth(ctx),
      message: "Investigate the incoming migration PR and prepare a reviewable candidate.",
    };
  },
});
