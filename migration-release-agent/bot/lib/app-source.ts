// The application repository this agent reviews, pinned to the demo request.
// The runner executes application code only from baseSha, never from the PR head.
export const appSource = {
  repository: "StevenConnors/demo-db-migration",
  pullNumber: 2,
  baseSha: "e90c884852bb6e0ecc396942bb64b1d9172ae159",
  headSha: "6bae87536327373a133d9f024142032a7f3d4353",
} as const;
