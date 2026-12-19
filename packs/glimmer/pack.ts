import type { ModelPack, SamplerConfig, ThinkingMode } from "../../src/types.ts";

/**
 * Compact, prefix-cache-stable addendum tuned for Meta Muse Glimmer 1.5+.
 * Aligns with Muse Spark Open's addressed-message / ATEM tool-calling format
 * and encourages parallel read-only tool calls and verification.
 */
export const GLIMMER_PROMPT_ADDENDUM = `## Muse Glimmer Harness Rules
- Follow tool parameter schemas strictly with all required fields; batch independent read-only tool calls in parallel when helpful.
- Read files before editing, keep edits surgical, and verify changes with targeted commands or tests before concluding.
- If no tool is needed, answer directly in plain text. Use web_search / web_fetch for current web facts rather than guessing.`;

/**
 * Meta Muse Glimmer 1.5 chat_template.jinja ONLY accepts:
 *   reasoning_effort in {'low', 'medium', 'high', 'xhigh'}
 * Passing 'none' raises a Jinja template exception, and omitting it defaults to 'xhigh'.
 */
export function mapGlimmerReasoningEffort(
  thinkingLevel: ThinkingMode,
): "low" | "medium" | "high" | "xhigh" {
  switch (thinkingLevel) {
    case "off":
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
  }
}

export function getGlimmerSamplers(thinkingLevel: ThinkingMode): SamplerConfig {
  const effort = mapGlimmerReasoningEffort(thinkingLevel);
  return {
    temperature: 1.0,
    top_p: 0.95,
    top_k: 64,
    extraBody: {
      reasoning_effort: effort,
      chat_template_kwargs: {
        reasoning_effort: effort,
      },
    },
  };
}

export const glimmerPack: ModelPack = {
  id: "glimmer",
  name: "Meta Muse Glimmer Pack",
  description:
    "Meta-recommended samplers (temp=1.0, top_p=0.95, top_k=64), safe reasoning_effort mapping (low/medium/high/xhigh, never 'none'), and lean tool policy for Muse Glimmer 1.5+.",
  match: [
    "*glimmer*",
    "*muse-glimmer*",
    "*muse_glimmer*",
  ],
  systemPromptAddendum: GLIMMER_PROMPT_ADDENDUM,
  tools: {
    allowBuiltins: ["read", "edit", "write", "bash", "grep", "find", "ls", "web_search", "web_fetch"],
    preserveMcpTools: true,
  },
  samplers: getGlimmerSamplers,
};
