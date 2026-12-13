import { createHash } from "node:crypto";
import { defaultGitHubAuth, githubChannel } from "@grok/agent-sdk/channels/github";
import { supportsKvCas } from "@grok/agent-sdk/kv";
import { currentPull, incomingSql, migrationPath, repo, repository, reviewKey } from "../lib/proposal.js";

// Don't wake a model for arbitrary SQL under the right filename. The tool
// still fetches the pinned blob and checks the actual bytes before review.
const incomingBlob = createHash("sha1")
  .update(`blob ${Buffer.byteLength(incomingSql)}\0${incomingSql}`)
  .digest("hex");

export default githubChannel({
  botName: "migration-release-agent",
  // "read" covers pull requests but not repository contents, which
  // inspect_change needs. No hook or tool writes to GitHub.
  cursorAccount: { repos: [repository], permissions: "pr-write" },
  cloud: false,
  deliverReplies: false,
  progress: { reactions: false },
  webhookEvents: ["pull_request"],
  onComment: () => null,
  async onPullRequest(ctx, pr) {
    if (ctx.repository.fullName !== repository || ctx.repository.owner !== repo.owner ||
        ctx.repository.name !== repo.repo || pr.draft || pr.merged ||
        !["opened", "synchronize", "ready_for_review", "reopened"].includes(pr.action)) return null;

    const gh = await ctx.github.getOctokit();
    const pin = await currentPull(gh, pr.number);
    if (!pin || pin.headSha !== pr.headSha || (pr.baseSha && pin.baseSha !== pr.baseSha)) return null;

    const key = reviewKey(pin);
    const { kv } = ctx.host;
    if (await kv.get(key)) return null;
    const { data: files } = await gh.rest.pulls.listFiles({
      ...repo, pull_number: pin.pullNumber, per_page: 2,
    });
    const file = files[0];
    if (files.length !== 1 || file?.status !== "added" ||
        file.filename !== migrationPath || file.sha !== incomingBlob) return null;

    // Prefer an atomic claim. Plain KV can race, so tagging is also idempotent.
    if (supportsKvCas(kv)) {
      if (!(await kv.putIfAbsent(key, file.sha)).ok) return null;
    } else {
      await kv.put(key, file.sha);
    }
    return {
      auth: defaultGitHubAuth(ctx),
      message: "Investigate the incoming migration and prepare a reviewable candidate.",
    };
  },
});
