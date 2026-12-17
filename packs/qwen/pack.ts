import type { ModelPack, SamplerConfig, ThinkingMode } from "../../src/types.ts";

/**
 * Compact, prefix-cache-stable addendum tuned for Qwen3.8 / Qwen4.
 * Kept short so routine edits stay fast and never contradict Qwen's native Jinja template.
 */
export const QWEN_PROMPT_ADDENDUM = `## Qwen Harness Rules
- Follow tool parameter schemas strictly with all required fields; if no tool is needed, reply in plain text.
- Read files before editing, keep edits surgical, and verify changes with targeted commands or tests.
- When you have current web facts to check, use web_search / web_fetch rather than guessing.`;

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

  const base: SamplerConfig = {
    temperature: 1.0,
    top_p: 0.95,
    top_k: 20,
    min_p: 0.0,
    presence_penalty: 0.0,
    repetition_penalty: 1.0,
  };

  // Only force full thinking + preserve_thinking on high/xhigh so routine
  // low/medium coding turns don't bloat latency on local servers.
  if (thinkingLevel === "high" || thinkingLevel === "xhigh") {
    base.extraBody = {
      chat_template_kwargs: {
        enable_thinking: true,
        preserve_thinking: true,
      },
    };
  }

  return base;
}

export const qwenPack: ModelPack = {
  id: "qwen",
  name: "Qwen 3.8 / 4 Pack",
  description:
    "Mode-aware samplers, high-thinking preserve_thinking continuity, prefix-cache-stable rules, and a lean tool surface (incl. web_search/web_fetch) for Qwen3.8 / Qwen4.",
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
