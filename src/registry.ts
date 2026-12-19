import { qwenPack } from "../packs/qwen/pack.ts";
import { gemma4Pack } from "../packs/gemma4/pack.ts";
import { glimmerPack } from "../packs/glimmer/pack.ts";
import type { ModelDescriptor, ModelPack, SamplerConfig, ThinkingMode, ToolPolicy } from "./types.ts";

export const BUILTIN_PACKS: readonly ModelPack[] = [qwenPack, gemma4Pack, glimmerPack];

/** Convert a simple case-insensitive glob (* wildcard) into a RegExp. */
export function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

/** Match a model against a list of packs; returns the first match or undefined. */
export function matchPack(
  model: ModelDescriptor | undefined,
  packs: readonly ModelPack[] = BUILTIN_PACKS,
): ModelPack | undefined {
  if (!model?.id) return undefined;
  const candidates = [model.id];
  if (model.provider) candidates.push(`${model.provider}/${model.id}`);
  if (model.name) candidates.push(model.name);

  for (const pack of packs) {
    for (const pattern of pack.match) {
      const re = globToRegex(pattern);
      if (candidates.some((c) => re.test(c))) {
        return pack;
      }
    }
  }
  return undefined;
}

export function getPackById(
  id: string,
  packs: readonly ModelPack[] = BUILTIN_PACKS,
): ModelPack | undefined {
  return packs.find((p) => p.id.toLowerCase() === id.toLowerCase());
}

/** Resolve sampler config for a pack given the active thinking level. */
export function resolveSamplers(
  pack: ModelPack,
  thinkingLevel: ThinkingMode,
): SamplerConfig | undefined {
  if (!pack.samplers) return undefined;
  return typeof pack.samplers === "function"
    ? pack.samplers(thinkingLevel)
    : pack.samplers;
}

/**
 * Known Pi built-in tools plus the web tools registered by pi-model-packs itself.
 * Any tool outside this set (e.g. BB bridge tools like `memex_search`, `pages_read`,
 * `studio_tool_search`, or `mcp__*` / `server__tool`) is treated as a host/MCP tool
 * so `allowBuiltins` never accidentally strips host-injected tools.
 */
export const KNOWN_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "write",
  "bash",
  "grep",
  "find",
  "ls",
  "web_search",
  "web_fetch",
]);

/**
 * Filter active tool names according to a pack's ToolPolicy while preserving
 * MCP / host-injected tools (e.g. BB bridge tools) when preserveMcpTools !== false.
 */
export function applyToolPolicy(
  currentTools: readonly string[],
  policy: ToolPolicy | undefined,
): string[] {
  if (!policy) return [...currentTools];
  const preserveMcp = policy.preserveMcpTools !== false;
  const allowSet = policy.allowBuiltins ? new Set(policy.allowBuiltins) : undefined;
  const denySet = policy.denyBuiltins ? new Set(policy.denyBuiltins) : undefined;

  return currentTools.filter((name) => {
    if (denySet?.has(name)) return false;
    const isKnownBuiltin = KNOWN_BUILTIN_TOOLS.has(name);
    if (!isKnownBuiltin && preserveMcp) return true;
    if (allowSet) return allowSet.has(name);
    return true;
  });
}

/**
 * Safely merge sampler defaults and extraBody into an OpenAI-compatible request
 * payload without mutating non-object payloads or clobbering nested objects.
 */
export function applySamplersToPayload(
  payload: unknown,
  samplers: SamplerConfig | undefined,
): unknown {
  if (!samplers || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }

  const record = payload as Record<string, unknown>;
  // Only patch chat/completions-style payloads that look like LLM requests.
  if (!("messages" in record) && !("input" in record)) {
    return payload;
  }

  const next: Record<string, unknown> = { ...record };
  const scalarKeys = [
    "temperature",
    "top_p",
    "top_k",
    "min_p",
    "presence_penalty",
    "repetition_penalty",
  ] as const;

  for (const key of scalarKeys) {
    const val = samplers[key];
    if (val !== undefined) {
      next[key] = val;
    }
  }

  if (samplers.extraBody) {
    for (const [key, val] of Object.entries(samplers.extraBody)) {
      if (
        val &&
        typeof val === "object" &&
        !Array.isArray(val) &&
        next[key] &&
        typeof next[key] === "object" &&
        !Array.isArray(next[key])
      ) {
        next[key] = { ...(next[key] as Record<string, unknown>), ...(val as Record<string, unknown>) };
      } else {
        next[key] = val;
      }
    }
  }

  return next;
}
