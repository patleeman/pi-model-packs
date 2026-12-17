import test from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_PACKS,
  applySamplersToPayload,
  applyToolPolicy,
  matchPack,
  resolveSamplers,
} from "../src/registry.ts";
import { qwenPack } from "../packs/qwen/pack.ts";

test("matchPack matches Qwen3.8, Qwen4, and provider-prefixed IDs", () => {
  assert.equal(matchPack({ id: "Qwen3.8-27B-MXFP4" })?.id, "qwen");
  assert.equal(matchPack({ id: "qwen4-35b-a3b", provider: "local" })?.id, "qwen");
  assert.equal(matchPack({ id: "qwen3-coder-30b-a3b" })?.id, "qwen");
  assert.equal(matchPack({ id: "google/gemma-4-31b-it" })?.id, "gemma4");
  assert.equal(matchPack({ id: "claude-sonnet-4-5" }), undefined);
});

test("qwenPack returns mode-aware samplers for thinking vs off", () => {
  const thinking = resolveSamplers(qwenPack, "high");
  assert.equal(thinking?.temperature, 1.0);
  assert.equal(thinking?.top_p, 0.95);
  assert.equal(thinking?.top_k, 20);
  assert.deepEqual(thinking?.extraBody?.chat_template_kwargs, {
    enable_thinking: true,
    preserve_thinking: true,
  });

  const nonThinking = resolveSamplers(qwenPack, "off");
  assert.equal(nonThinking?.temperature, 0.7);
  assert.equal(nonThinking?.top_p, 0.8);
  assert.equal(nonThinking?.presence_penalty, 1.5);
  assert.deepEqual(nonThinking?.extraBody?.chat_template_kwargs, {
    enable_thinking: false,
  });
});

test("applyToolPolicy keeps lean built-ins and preserves MCP / BB-injected tools", () => {
  const all = [
    "read",
    "edit",
    "write",
    "bash",
    "grep",
    "find",
    "ls",
    "extra_builtin_tool",
    "bb_bridge__memex_search",
    "mcp__web_search",
  ];
  const filtered = applyToolPolicy(all, qwenPack.tools);
  assert.deepEqual(filtered, [
    "read",
    "edit",
    "write",
    "bash",
    "grep",
    "find",
    "ls",
    "bb_bridge__memex_search",
    "mcp__web_search",
  ]);
});

test("applySamplersToPayload patches OpenAI chat payloads and merges chat_template_kwargs", () => {
  const samplers = resolveSamplers(qwenPack, "medium");
  const payload = {
    model: "Qwen3.8-27B",
    messages: [{ role: "user", content: "hi" }],
    chat_template_kwargs: { custom_flag: true },
  };
  const next = applySamplersToPayload(payload, samplers) as Record<string, any>;
  assert.equal(next.temperature, 1.0);
  assert.equal(next.top_p, 0.95);
  assert.deepEqual(next.chat_template_kwargs, {
    custom_flag: true,
    enable_thinking: true,
    preserve_thinking: true,
  });
  // Non-LLM payloads pass through untouched.
  assert.deepEqual(applySamplersToPayload({ ping: true }, samplers), { ping: true });
});

test("BUILTIN_PACKS has unique ids", () => {
  const ids = BUILTIN_PACKS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
});
