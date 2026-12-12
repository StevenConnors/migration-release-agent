import { defaultGitHubAuth, githubChannel } from "@grok/agent-sdk/channels/github";

export default githubChannel({
  botName: "migration-release-agent",
  cursorAccount: true,
  cloud: true,
  onPullRequest: (ctx, pr) => {
    if (pr.draft) return null;
    if (pr.action !== "opened" && pr.action !== "synchronize" && pr.action !== "ready_for_review") {
      return null;
    }
    return { auth: defaultGitHubAuth(ctx) };
  },
});
