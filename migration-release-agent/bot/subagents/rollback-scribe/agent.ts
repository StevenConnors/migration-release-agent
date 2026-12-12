import { defineAgent } from "@grok/agent-sdk";

export default defineAgent({
  description:
    "Writes the rollback note after an expand migration has been accepted for release. Does not classify or deploy.",
});
