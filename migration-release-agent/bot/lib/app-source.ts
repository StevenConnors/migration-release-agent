// The application repository this agent reviews, pinned to the demo request.
// The runner executes application code only from baseSha, never from the PR head.
export const appSource = {
  repository: "StevenConnors/demo-db-migration",
  pullNumber: 2,
  baseSha: "e12de3622314df9c605bef33fc5aec3acca7fc7a",
  headSha: "83deb6d05bfe34b7b8ec0342b9f26f57a346d0c6",
} as const;
