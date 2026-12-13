import { defineAgent } from "@grok/agent-sdk";

export default defineAgent({
  tools: ["read"],
  local: { sandbox: true },
  model: {
    id: "grok-4.7",
    params: [{ id: "reasoning_effort", value: "high" }],
  },
});
