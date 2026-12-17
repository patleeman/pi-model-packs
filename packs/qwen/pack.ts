import type { ModelPack, SamplerConfig, ThinkingMode } from "../../src/types.ts";

/**
 * Prefix-cache-stable addendum tuned for Qwen3.8 / Qwen4 agentic tool loops.
 * Avoids contradicting Qwen's native Jinja chat_template (never tells it to
 * suppress <think> tags via prose; thinking is controlled via API kwargs).
 */
export const QWEN_PROMPT_ADDENDUM = `## Qwen Harness Rules
- State concrete findings, conclusions, and the rationale for your next action in visible text before invoking a tool. Do not leave key conclusions only inside thinking blocks.
- Follow tool parameter schemas strictly with all required fields; if no tool is needed, reply in plain text without tool syntax.
- Execute tools iteratively and read each tool result before planning the next edit or command. Avoid speculative multi-step edits without observing real output.
- Keep edits surgical and verify changes with targeted commands or tests before finishing.`;

export function getQwenSamplers(thinkingLevel: ThinkingMode): SamplerConfig {
  if (thinkingLevel === "off") {
    return {
      temperature: 0.7,
      top_p: 0.8,
      top_k: 20,
      presence_penalty: 1.5,
      extraBody: {
        chat_template_kwargs: {
          enable_thinking: false,
        },
      },
    };
  }

  return {
    temperature: 1.0,
    top_p: 0.95,
    top_k: 20,
    min_p: 0.0,
    presence_penalty: 0.0,
    repetition_penalty: 1.0,
    extraBody: {
      chat_template_kwargs: {
        enable_thinking: true,
        preserve_thinking: true,
      },
    },
  };
}

export const qwenPack: ModelPack = {
  id: "qwen",
  name: "Qwen 3.8 / 4 Pack",
  description:
    "Mode-aware samplers, preserve_thinking continuity, prefix-cache-stable rules, and a lean tool surface for Qwen3.8 / Qwen4 (local vLLM-Radiance, saber-engine, llama.cpp, or hosted).",
  match: [
    "*qwen4*",
    "*qwen3.8*",
    "*qwen3.6*",
    "*qwen3-coder*",
    "*qwen3*",
    "*qwen2.5-coder*",
  ],
  systemPromptAddendum: QWEN_PROMPT_ADDENDUM,
  tools: {
    // Keep core built-ins lean (< 20 tools per Qwen guidance) while preserving
    // BB / MCP host-injected tools.
    allowBuiltins: ["read", "edit", "write", "bash", "grep", "find", "ls", "web_search", "web_fetch"],
    preserveMcpTools: true,
  },
  samplers: getQwenSamplers,
};
