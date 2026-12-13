// The application repository this agent reviews, pinned to the demo request.
// The runner executes application code only from baseSha, never from the PR head.
export const appSource = {
  repository: "StevenConnors/demo-db-migration",
  pullNumber: 2,
  baseSha: "681b518f0a7a033d1f5b0fb44ae917daf5975b4a",
  headSha: "5888e8c31ff42a6fe0d2d44d70d9d4345feee543",
} as const;
