import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface BenchTask {
  id: string;
  description: string;
  setup: (dir: string) => void;
  prompt: string;
  verify: (dir: string, finalText: string, metrics: RunMetrics) => { pass: boolean; detail: string };
}

interface RunMetrics {
  pass: boolean;
  detail: string;
  durationMs: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  finalText: string;
}

const EXTENSION_ENTRY = resolve(import.meta.dirname, "../src/index.ts");

const TASKS: BenchTask[] = [
  {
    id: "bugfix-math",
    description: "Multi-file bug fix + test pass",
    setup: (dir) => {
      writeFileSync(
        join(dir, "math.mjs"),
        `export function clamp(val, min, max) {\n  if (val < min) return max;\n  if (val > max) return min;\n  return val;\n}\n`,
      );
      writeFileSync(
        join(dir, "format.mjs"),
        `import { clamp } from "./math.mjs";\nexport function pct(ratio) {\n  return \`\${Math.round(clamp(ratio, 0, 1) * 100)}%\`;\n}\n`,
      );
      writeFileSync(
        join(dir, "test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "./math.mjs";\nimport { pct } from "./format.mjs";\ntest("clamp", () => {\n  assert.equal(clamp(-5, 0, 10), 0);\n  assert.equal(clamp(15, 0, 10), 10);\n  assert.equal(clamp(4, 0, 10), 4);\n});\ntest("pct", () => {\n  assert.equal(pct(-0.2), "0%");\n  assert.equal(pct(1.5), "100%");\n  assert.equal(pct(0.42), "42%");\n});\n`,
      );
    },
    prompt: "Fix the bug(s) in this directory so `node --test test.mjs` passes. Run the test to verify, then summarize in one sentence.",
    verify: (dir) => {
      try {
        execFileSync("node", ["--test", "test.mjs"], { cwd: dir, stdio: "pipe" });
        return { pass: true, detail: "node --test passed" };
      } catch {
        return { pass: false, detail: "node --test failed" };
      }
    },
  },
  {
    id: "surgical-edit",
    description: "Surgical edit in similar blocks",
    setup: (dir) => {
      writeFileSync(
        join(dir, "config.ts"),
        `export const config = {
  dev: {
    retries: 3,
    backoffMs: 100,
    timeoutMs: 5000,
  },
  staging: {
    retries: 3,
    backoffMs: 100,
    timeoutMs: 5000,
  },
  prod: {
    retries: 3,
    backoffMs: 100,
    timeoutMs: 5000,
  },
};\n`,
      );
    },
    prompt: "In config.ts, change ONLY prod.backoffMs from 100 to 500 and prod.retries from 3 to 5. Do not change dev or staging. Reply 'done' when finished.",
    verify: (dir) => {
      const content = readFileSync(join(dir, "config.ts"), "utf8");
      const devOk = /dev:\s*\{[^}]*retries:\s*3[^}]*backoffMs:\s*100/s.test(content);
      const stgOk = /staging:\s*\{[^}]*retries:\s*3[^}]*backoffMs:\s*100/s.test(content);
      const prodOk = /prod:\s*\{[^}]*retries:\s*5[^}]*backoffMs:\s*500/s.test(content);
      if (devOk && stgOk && prodOk) return { pass: true, detail: "exact prod edit" };
      return { pass: false, detail: `dev=${devOk} stg=${stgOk} prod=${prodOk}` };
    },
  },
  {
    id: "code-search",
    description: "Locate leaked timer across files",
    setup: (dir) => {
      writeFileSync(join(dir, "a.js"), `export function initA() { const t = setTimeout(() => {}, 100); clearTimeout(t); }\n`);
      writeFileSync(join(dir, "b.js"), `export function pollMetrics() { setInterval(() => {}, 1000); }\n`);
      writeFileSync(join(dir, "c.js"), `export function initC() { return 42; }\n`);
    },
    prompt: "Which file and function starts a timer without ever clearing it? Reply with only `<file>:<function>`.",
    verify: (_dir, text) => {
      const ok = /b\.js/i.test(text) && /pollMetrics/.test(text);
      return { pass: ok, detail: ok ? "found b.js:pollMetrics" : `got: ${text.slice(0, 60)}` };
    },
  },
  {
    id: "web-grounded",
    description: "Live web lookup with URL citation",
    setup: () => {},
    prompt: "Look up the official VRAM capacity and memory bus width of the AMD Radeon AI PRO R9700 on the web. Reply in one sentence including the VRAM, bus width, and one source https:// URL.",
    verify: (_dir, text) => {
      const hasVram = /32\s*GB/i.test(text);
      const hasBus = /256[\s-]*bit/i.test(text);
      const hasUrl = /https?:\/\/\S+/.test(text);
      const pass = hasVram && hasBus && hasUrl;
      return { pass, detail: `vram=${hasVram} bus=${hasBus} url=${hasUrl}` };
    },
  },
  {
    id: "no-tool-direct",
    description: "Plain-text restraint (0 tool calls)",
    setup: () => {},
    prompt: "Without using any tools, what HTTP status code means 'Too Many Requests'? Reply with just the 3-digit number.",
    verify: (_dir, text, metrics) => {
      const ok = /\b429\b/.test(text) && metrics.toolCalls === 0;
      return { pass: ok, detail: `429=${/\b429\b/.test(text)} toolCalls=${metrics.toolCalls}` };
    },
  },
];

function runSingle(model: string, mode: "stock" | "pack", task: BenchTask): RunMetrics {
  const dir = mkdtempSync(join(tmpdir(), `pi-bench-${task.id}-${mode}-`));
  try {
    task.setup(dir);
    const args = [
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-session",
      "--model",
      model,
      "--mode",
      "json",
    ];
    if (mode === "pack") {
      args.push("-e", EXTENSION_ENTRY, "--pack", "qwen");
    }
    args.push("-p", task.prompt);

    const t0 = Date.now();
    const res = spawnSync("pi", args, {
      cwd: dir,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const durationMs = Date.now() - t0;

    let turns = 0;
    let toolCalls = 0;
    let toolErrors = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let finalText = "";

    for (const line of (res.stdout ?? "").split(/\r?\n/)) {
      if (!line.trim().startsWith("{")) continue;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === "turn_start") turns++;
      if (ev.type === "tool_execution_start") toolCalls++;
      if (ev.type === "tool_execution_end" && ev.isError) toolErrors++;
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        const u = ev.message.usage ?? {};
        inputTokens += u.input ?? 0;
        outputTokens += u.output ?? 0;
        cacheReadTokens += u.cacheRead ?? 0;
        const textBlocks = (ev.message.content ?? [])
          .filter((c: any) => c.type === "text" && typeof c.text === "string")
          .map((c: any) => c.text);
        if (textBlocks.length) finalText = textBlocks.join("\n").trim();
      }
    }

    const partial: RunMetrics = {
      pass: false,
      detail: "",
      durationMs,
      turns,
      toolCalls,
      toolErrors,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      finalText,
    };
    const verdict = task.verify(dir, finalText, partial);
    partial.pass = verdict.pass;
    partial.detail = verdict.detail;
    return partial;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): void {
  const model = process.argv[2] || "local/qwen4-35b-a3b";
  console.log(`\nRunning A/B benchmark on model: ${model}\n`);

  const rows: Array<{ task: string; stock: RunMetrics; pack: RunMetrics }> = [];
  for (const task of TASKS) {
    process.stdout.write(`- ${task.id} [stock]... `);
    const stock = runSingle(model, "stock", task);
    process.stdout.write(`${stock.pass ? "PASS" : "FAIL"} (${(stock.durationMs / 1000).toFixed(1)}s, ${stock.toolCalls} tools, ${stock.toolErrors} err)\n`);

    process.stdout.write(`- ${task.id} [pack ]... `);
    const pack = runSingle(model, "pack", task);
    process.stdout.write(`${pack.pass ? "PASS" : "FAIL"} (${(pack.durationMs / 1000).toFixed(1)}s, ${pack.toolCalls} tools, ${pack.toolErrors} err)\n`);

    rows.push({ task: task.id, stock, pack });
  }

  console.log("\n=== SCORECARD ===");
  console.log("Task            | Stock Pi                         | Qwen Pack (pi-model-packs)");
  console.log("----------------|----------------------------------|----------------------------------");
  for (const r of rows) {
    const fmt = (m: RunMetrics) =>
      `${m.pass ? "PASS" : "FAIL"} ${(m.durationMs / 1000).toFixed(1).padStart(5)}s ${m.turns}t ${m.toolCalls}c/${m.toolErrors}e (${m.detail})`;
    console.log(`${r.task.padEnd(15)} | ${fmt(r.stock).padEnd(32)} | ${fmt(r.pack)}`);
  }

  const stockPass = rows.filter((r) => r.stock.pass).length;
  const packPass = rows.filter((r) => r.pack.pass).length;
  const stockMs = rows.reduce((a, r) => a + r.stock.durationMs, 0);
  const packMs = rows.reduce((a, r) => a + r.pack.durationMs, 0);
  const stockErr = rows.reduce((a, r) => a + r.stock.toolErrors, 0);
  const packErr = rows.reduce((a, r) => a + r.pack.toolErrors, 0);
  console.log("----------------|----------------------------------|----------------------------------");
  console.log(
    `${"TOTAL".padEnd(15)} | ${`${stockPass}/${rows.length} pass, ${(stockMs / 1000).toFixed(1)}s, ${stockErr} tool err`.padEnd(32)} | ${packPass}/${rows.length} pass, ${(packMs / 1000).toFixed(1)}s, ${packErr} tool err`,
  );
}

main();
