import type { ModelPack } from "../../src/types.ts";

export const gemma4Pack: ModelPack = {
  id: "gemma4",
  name: "Gemma 4 Pack",
  description:
    "Lean tool surface and clean sampling defaults for local Gemma 4 31B deployments (Radiance / vLLM / llama.cpp).",
  match: ["*gemma-4*", "*gemma4*"],
  systemPromptAddendum: `## Gemma 4 Harness Rules
- Call tools directly with valid JSON arguments matching the declared schema.
- Verify file contents with read/grep before editing; keep edits minimal and self-contained.`,
  tools: {
    allowBuiltins: ["read", "edit", "write", "bash", "grep", "find", "ls", "web_search", "web_fetch"],
    preserveMcpTools: true,
  },
  samplers: {
    temperature: 0.7,
    top_p: 0.95,
    top_k: 64,
    min_p: 0.0,
  },
};
