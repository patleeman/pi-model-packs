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
import { glimmerPack } from "../packs/glimmer/pack.ts";
import { htmlToReadableText, parseDuckDuckGoHtml } from "../src/web-tools.ts";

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

test("applyToolPolicy keeps lean built-ins and preserves MCP / plain-named BB-injected tools", () => {
  const all = [
    "read",
    "edit",
    "write",
    "bash",
    "grep",
    "find",
    "ls",
    "web_search",
    "web_fetch",
    "memex_search",
    "pages_read",
    "studio_tool_search",
    "bb_bridge__memex_search",
    "mcp__web_search",
  ];
  const filtered = applyToolPolicy(all, {
    allowBuiltins: ["read", "edit", "write", "bash", "web_search", "web_fetch"],
    preserveMcpTools: true,
  });
  assert.deepEqual(filtered, [
    "read",
    "edit",
    "write",
    "bash",
    "web_search",
    "web_fetch",
    "memex_search",
    "pages_read",
    "studio_tool_search",
    "bb_bridge__memex_search",
    "mcp__web_search",
  ]);
});

test("applySamplersToPayload patches OpenAI chat payloads and merges chat_template_kwargs", () => {
  const samplers = resolveSamplers(qwenPack, "high");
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
  // Medium thinking skips forcing enable_thinking so routine edits stay fast.
  assert.equal(resolveSamplers(qwenPack, "medium")?.extraBody, undefined);
  // Non-LLM payloads pass through untouched.
  assert.deepEqual(applySamplersToPayload({ ping: true }, samplers), { ping: true });
});

test("BUILTIN_PACKS has unique ids", () => {
  const ids = BUILTIN_PACKS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("glimmerPack matches concrete and aliased Muse Glimmer models and maps reasoning_effort safely", () => {
  assert.equal(matchPack({ id: "muse-glimmer-1.5", provider: "llmgw" })?.id, "glimmer");
  assert.equal(
    matchPack({ id: "smart", provider: "llmgw", name: "Smart (llmgw alias -> Muse Glimmer 1.5)" })?.id,
    "glimmer",
  );
  const offSamplers = resolveSamplers(glimmerPack, "off");
  assert.equal(offSamplers?.top_k, 64);
  assert.equal(offSamplers?.temperature, 1.0);
  assert.equal(offSamplers?.top_p, 0.95);
  assert.equal(offSamplers?.extraBody?.reasoning_effort, "low");
  assert.deepEqual(offSamplers?.extraBody?.chat_template_kwargs, { reasoning_effort: "low" });

  const medSamplers = resolveSamplers(glimmerPack, "medium");
  assert.equal(medSamplers?.extraBody?.reasoning_effort, "medium");
  const xhighSamplers = resolveSamplers(glimmerPack, "xhigh");
  assert.equal(xhighSamplers?.extraBody?.reasoning_effort, "xhigh");
});

test("htmlToReadableText strips scripts/styles and caps output", () => {
  const html = `<html><head><style>body{color:red}</style><script>alert(1)</script></head>
    <body><h1>Hello &amp; Welcome</h1><p>First line.</p><ul><li>Item one</li></ul></body></html>`;
  const out = htmlToReadableText(html, 500);
  assert.ok(out.includes("## Hello & Welcome"));
  assert.ok(out.includes("First line."));
  assert.ok(out.includes("- Item one"));
  assert.ok(!out.includes("alert(1)"));
  assert.ok(!out.includes("color:red"));
});

test("parseDuckDuckGoHtml extracts title, decoded uddg url, and snippet", () => {
  const sample = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpi.dev%2Fdocs&rut=abc">Pi Docs</a>
      <a class="result__snippet">Minimal coding agent docs &amp; guides.</a>
    </div>
  `;
  const parsed = parseDuckDuckGoHtml(sample, 5);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, "Pi Docs");
  assert.equal(parsed[0].url, "https://pi.dev/docs");
  assert.equal(parsed[0].snippet, "Minimal coding agent docs & guides.");
});
