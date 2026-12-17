export type ThinkingMode = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ModelDescriptor {
  id: string;
  provider?: string;
  name?: string;
}

export interface SamplerConfig {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  presence_penalty?: number;
  repetition_penalty?: number;
  /** Extra OpenAI-compatible request body fields (e.g. chat_template_kwargs). */
  extraBody?: Record<string, unknown>;
}

export interface ToolPolicy {
  /** Built-in tool allowlist to keep active for this model family. */
  allowBuiltins?: string[];
  /** Built-in tools to remove when this pack is active. */
  denyBuiltins?: string[];
  /**
   * Preserve MCP / host-injected tools (e.g. BB bridge tools) when filtering.
   * Defaults to true so host integrations keep working.
   */
  preserveMcpTools?: boolean;
}

export interface ModelPack {
  /** Unique pack identifier (e.g. "qwen", "gemma4"). */
  id: string;
  /** Human-readable label shown in /pack status. */
  name: string;
  /** Short description of what this pack optimizes for. */
  description: string;
  /**
   * Case-insensitive glob patterns matched against model id and "provider/id".
   * Earlier packs in the registry win on tie.
   */
  match: string[];
  /**
   * Prefix-cache-stable addendum appended to the system prompt.
   * Keep static (no timestamps or dynamic fields) so KV prefix caching stays hot.
   */
  systemPromptAddendum?: string;
  /** Tool surface policy for this model family. */
  tools?: ToolPolicy;
  /**
   * Sampling & request body overrides injected in before_provider_request.
   * Can be static or computed from the active thinking level.
   */
  samplers?: SamplerConfig | ((thinkingLevel: ThinkingMode) => SamplerConfig);
}

export type PackOverrideMode = "auto" | "off" | string;
