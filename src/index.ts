import {
  BUILTIN_PACKS,
  applySamplersToPayload,
  applyToolPolicy,
  getPackById,
  matchPack,
  resolveSamplers,
} from "./registry.ts";
import { webFetchToolDefinition, webSearchToolDefinition } from "./web-tools.ts";
import type { ModelDescriptor, ModelPack, PackOverrideMode, ThinkingMode } from "./types.ts";

/**
 * Minimal structural typing for Pi's ExtensionAPI so this package works with
 * zero runtime dependencies on @earendil-works/pi-coding-agent.
 */
interface PiExtensionContext {
  model?: ModelDescriptor;
  hasUI?: boolean;
  ui?: {
    notify?: (message: string, type?: "info" | "warning" | "error") => void;
  };
}

interface PiExtensionAPI {
  on(event: string, handler: (event: any, ctx: PiExtensionContext) => any): () => void;
  registerFlag(
    name: string,
    options: { description?: string; type: "string"; default?: string },
  ): void;
  getFlag(name: string): boolean | string | undefined;
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    },
  ): void;
  registerTool(tool: any): void;
  getActiveTools(): string[];
  setActiveTools(toolNames: string[]): void;
  getThinkingLevel?: () => ThinkingMode;
}

export default function piModelPacks(pi: PiExtensionAPI): void {
  let overrideMode: PackOverrideMode = "auto";
  let activePack: ModelPack | undefined;
  let baselineTools: string[] | undefined;
  let thinkingLevel: ThinkingMode = "medium";

  pi.registerFlag("pack", {
    description: "Model pack override: auto (default), off, or a pack id (e.g. qwen, gemma4)",
    type: "string",
    default: "auto",
  });

  pi.registerTool(webSearchToolDefinition);
  pi.registerTool(webFetchToolDefinition);

  function resolveActivePack(model: ModelDescriptor | undefined): ModelPack | undefined {
    if (overrideMode === "off") return undefined;
    if (overrideMode !== "auto") return getPackById(overrideMode);
    return matchPack(model, BUILTIN_PACKS);
  }

  function mergeBaselineTools(): string[] {
    const current = pi.getActiveTools();
    if (!baselineTools) {
      baselineTools = [...current];
      return baselineTools;
    }
    const seen = new Set(baselineTools);
    for (const name of current) {
      if (!seen.has(name)) {
        baselineTools.push(name);
        seen.add(name);
      }
    }
    return baselineTools;
  }

  function syncPack(model: ModelDescriptor | undefined, ctx?: PiExtensionContext, announce = false): void {
    const prevId = activePack?.id;
    const nextPack = resolveActivePack(model);
    activePack = nextPack;

    const allTools = mergeBaselineTools();

    if (nextPack?.tools) {
      const filtered = applyToolPolicy(allTools, nextPack.tools);
      pi.setActiveTools(filtered);
    } else {
      pi.setActiveTools(allTools);
    }

    if (announce && prevId !== nextPack?.id && ctx?.hasUI && ctx.ui?.notify) {
      if (nextPack) {
        ctx.ui.notify(`Model pack active: ${nextPack.name} (${nextPack.id})`, "info");
      } else if (prevId) {
        ctx.ui.notify(`Model pack deactivated (was ${prevId})`, "info");
      }
    }
  }

  pi.on("session_start", (_event, ctx) => {
    const flag = pi.getFlag("pack");
    if (typeof flag === "string" && flag.trim()) {
      overrideMode = flag.trim().toLowerCase();
    }
    if (typeof pi.getThinkingLevel === "function") {
      thinkingLevel = pi.getThinkingLevel();
    }
    syncPack(ctx.model, ctx, true);
  });

  pi.on("model_select", (event, ctx) => {
    syncPack(event?.model ?? ctx.model, ctx, true);
  });

  pi.on("thinking_level_select", (event) => {
    if (event?.level) {
      thinkingLevel = event.level as ThinkingMode;
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    syncPack(ctx.model, ctx, false);
    if (!activePack?.systemPromptAddendum) return;

    const current = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
    if (current.includes(activePack.systemPromptAddendum)) return;

    return {
      systemPrompt: current
        ? `${current}\n\n${activePack.systemPromptAddendum}`
        : activePack.systemPromptAddendum,
    };
  });

  pi.on("before_provider_request", (event) => {
    if (!activePack) return;
    const samplers = resolveSamplers(activePack, thinkingLevel);
    if (!samplers) return;
    return applySamplersToPayload(event?.payload, samplers);
  });

  pi.registerCommand("pack", {
    description: "Inspect or override the active model pack: /pack [status|list|auto|off|use <id>]",
    handler: (rawArgs, ctx) => {
      const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();
      const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
        if (ctx.ui?.notify) ctx.ui.notify(msg, level);
      };

      if (sub === "list") {
        const lines = BUILTIN_PACKS.map(
          (p) => `- ${p.id}: ${p.name} [${p.match.join(", ")}]`,
        );
        notify(`Available model packs:\n${lines.join("\n")}`);
        return;
      }

      if (sub === "off") {
        overrideMode = "off";
        syncPack(ctx.model, ctx, false);
        notify("Model packs disabled for this session.");
        return;
      }

      if (sub === "auto") {
        overrideMode = "auto";
        syncPack(ctx.model, ctx, false);
        notify(
          activePack
            ? `Model pack set to auto -> ${activePack.name} (${activePack.id})`
            : "Model pack set to auto (no pack matched current model).",
        );
        return;
      }

      if (sub === "use" || getPackById(sub)) {
        const targetId = sub === "use" ? parts[1] : sub;
        if (!targetId) {
          notify("Usage: /pack use <pack-id>", "warning");
          return;
        }
        const found = getPackById(targetId);
        if (!found) {
          notify(`Unknown pack "${targetId}". Run /pack list.`, "error");
          return;
        }
        overrideMode = found.id;
        syncPack(ctx.model, ctx, false);
        notify(`Forced model pack: ${found.name} (${found.id})`);
        return;
      }

      // Default: status
      const modelId = ctx.model?.id ?? "(none)";
      const packText = activePack ? `${activePack.name} (${activePack.id})` : "none";
      const tools = pi.getActiveTools().join(", ");
      notify(
        `Pack: ${packText} | Mode: ${overrideMode} | Model: ${modelId} | Thinking: ${thinkingLevel} | Tools (${pi.getActiveTools().length}): ${tools}`,
      );
    },
  });
}

export { BUILTIN_PACKS, getPackById, matchPack, resolveSamplers, applyToolPolicy, applySamplersToPayload } from "./registry.ts";
export type { ModelDescriptor, ModelPack, PackOverrideMode, SamplerConfig, ThinkingMode, ToolPolicy } from "./types.ts";
