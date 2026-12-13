// The application repository this agent reviews, pinned to the demo request.
// The runner executes application code only from baseSha, never from the PR head.
export const appSource = {
  repository: "StevenConnors/demo-db-migration",
  pullNumber: 2,
  baseSha: "97e666430c7b30f17846d83a615837beb932da7c",
  headSha: "a2c8141eefa2c321bfdbcc557833c444d2971ce8",
} as const;
