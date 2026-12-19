import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ReplayTask {
  id: string;
  repo: string;
  baseCommit: string; // checkout commit^ (pre-fix)
  targetCommit: string; // reference commit (for ground-truth test files)
  workdirSubpath?: string;
  description: string;
  prompt: string;
  setupExtra?: (repoDir: string) => void;
  verify: (repoDir: string, finalText: string) => { pass: boolean; detail: string };
}

interface RunMetrics {
  pass: boolean;
  timedOut: boolean;
  detail: string;
  durationMs: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  outTokPerSec: number;
}

const EXTENSION_ENTRY = resolve(import.meta.dirname, "../src/index.ts");
const SHARED_CARGO_TARGET = "/tmp/neon-replay-cargo-target";

function gitShowFile(repo: string, commit: string, filePath: string): string {
  return execFileSync("git", ["-C", repo, "show", `${commit}:${filePath}`], { encoding: "utf8" });
}

function runCargoTest(dir: string): { ok: boolean; tail: string } {
  const res = spawnSync("cargo", ["test", "--quiet"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET },
  });
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
  return { ok: res.status === 0, tail: out.split(/\r?\n/).slice(-3).join(" | ").slice(0, 120) };
}

const TASKS: ReplayTask[] = [
  // 1. Real Neon Rust bugfix: llmgw fe8946c (SSE stream killed after 30s)
  {
    id: "llmgw-sse-timeout",
    repo: "/data/src/llmgw",
    baseCommit: "fe8946c^",
    targetCommit: "fe8946c",
    description: "Fix reqwest .timeout() killing active SSE streams in Rust llmgw proxy",
    prompt: `Production bug report in this Rust repo (llmgw):
\`first_byte_timeout_secs = 30\` is killing active SSE streams mid-generation after exactly 30 seconds total (llama-server streaming at ~115 tok/s gets cancelled at 29.95s every time).
Diagnose the root cause in \`src/proxy.rs\`, fix it so \`first_byte_timeout_secs\` applies ONLY to waiting for response headers / time-to-first-byte (not total SSE stream duration), ensure timeout failures still trip the circuit breaker and fail over cleanly, and verify with \`cargo test\`.`,
    verify: (dir) => {
      const proxy = readFileSync(join(dir, "src/proxy.rs"), "utf8");
      const noReqwestTimeout = !/\.timeout\s*\(\s*Duration::from_secs\s*\(\s*bcfg\.first_byte_timeout_secs\s*\)\s*\)/.test(proxy);
      const hasTokioTimeout = /tokio::time::timeout/.test(proxy);
      const ct = runCargoTest(dir);
      const pass = ct.ok && noReqwestTimeout && hasTokioTimeout;
      return { pass, detail: `cargo=${ct.ok} noReqTimeout=${noReqwestTimeout} tokioTimeout=${hasTokioTimeout}` };
    },
  },

  // 2. Real Neon Rust feature: llmgw 51705bf (cached_tokens + cache_hit_pct)
  {
    id: "llmgw-cached-tokens",
    repo: "/data/src/llmgw",
    baseCommit: "51705bf^",
    targetCommit: "51705bf",
    description: "Track cached_tokens & cache_hit_pct across OpenAI/Anthropic/SSE in Rust",
    prompt: `Add prompt-cache token tracking to \`llmgw stats\`:
1. In \`src/stats.rs\` and \`src/proxy.rs\`, extract \`cached_tokens\` from OpenAI responses (\`usage.prompt_tokens_details.cached_tokens\`) and Anthropic responses (\`usage.cache_read_input_tokens\`), both non-streaming and SSE streaming.
2. Persist \`cached_tokens\` on \`RequestEvent\` (with \`#[serde(default)]\` for backwards compatibility with older JSONL lines), aggregate \`cached_tokens\` and \`cache_hit_pct\` (\`cached_tokens / prompt_tokens * 100\`, 0 if prompt_tokens == 0) in overall \`StatsReport\` and per-backend/model/protocol rows.
3. Display \`cached_tokens\` and \`cache_hit_pct\` in the \`llmgw stats\` CLI output in \`src/main.rs\`.
4. Add unit tests covering OpenAI + Anthropic cached token extraction and aggregation, and verify \`cargo test\` passes.`,
    verify: (dir) => {
      const stats = readFileSync(join(dir, "src/stats.rs"), "utf8");
      const hasOpenAi = /prompt_tokens_details/.test(stats) && /cached_tokens/.test(stats);
      const hasAnthropic = /cache_read_input_tokens/.test(stats);
      const hasHitPct = /cache_hit_pct/.test(stats);
      const ct = runCargoTest(dir);
      const pass = ct.ok && hasOpenAi && hasAnthropic && hasHitPct;
      return { pass, detail: `cargo=${ct.ok} openai=${hasOpenAi} anth=${hasAnthropic} hitPct=${hasHitPct}` };
    },
  },

  // 3. Real Neon Rust large feature: llmgw 64e9839 (+771 LOC persistent stats & CLI)
  {
    id: "llmgw-stats-feature",
    repo: "/data/src/llmgw",
    baseCommit: "64e9839^",
    targetCommit: "64e9839",
    description: "Build persistent aggregate stats (GET /admin/stats + llmgw stats CLI) in Rust",
    prompt: `Implement persistent aggregate usage stats for \`llmgw\`:
1. Create \`src/stats.rs\` with a \`StatsStore\` that appends completed request events asynchronously to a JSONL file (default \`~/.local/state/llmgw/events.jsonl\`), loads recent history on startup, and computes windowed aggregates (\`1h\`, \`24h\`, \`7d\`, \`30d\`, \`all\`) including: total/success/error/failover counts, local vs cloud counts & %, prompt/completion tokens, p50/p95 TTFB & duration ms, and breakdowns by backend, model, and protocol.
2. Wire \`StatsStore\` into \`AppState\` (\`src/state.rs\`) and record events from \`src/proxy.rs\`.
3. Add loopback-only \`GET /admin/stats?window=24h\` in \`src/proxy.rs\` (or router) and \`llmgw stats [-w 24h] [--json]\` CLI subcommand in \`src/main.rs\`.
4. Add unit tests for stats aggregation/windowing and ensure \`cargo test\` passes cleanly.`,
    verify: (dir) => {
      const hasStatsRs = existsSync(join(dir, "src/stats.rs"));
      const mainRs = readFileSync(join(dir, "src/main.rs"), "utf8");
      const proxyRs = readFileSync(join(dir, "src/proxy.rs"), "utf8");
      const hasAdminRoute = /\/admin\/stats/.test(proxyRs) || /\/admin\/stats/.test(mainRs);
      const hasCliSubcmd = /Stats\s*\{/.test(mainRs) || /Stats\b/.test(mainRs);
      const ct = runCargoTest(dir);
      const pass = ct.ok && hasStatsRs && hasAdminRoute && hasCliSubcmd;
      return { pass, detail: `cargo=${ct.ok} stats.rs=${hasStatsRs} route=${hasAdminRoute} cli=${hasCliSubcmd}` };
    },
  },

  // 4. Real Neon TypeScript bugfix: pi-model-packs 1fede11
  {
    id: "pi-packs-tool-policy",
    repo: "/data/src/pi-model-packs",
    baseCommit: "1fede11^",
    targetCommit: "1fede11",
    description: "Fix applyToolPolicy stripping plain-named BB-injected tools in TypeScript",
    prompt: `Real bug in \`pi-model-packs\`:
When running inside BB Studio, host-injected tools with plain names like \`memex_search\`, \`pages_read\`, and \`studio_tool_search\` (no \`mcp_\` prefix or \`__\` separator) are being stripped by \`applyToolPolicy\` in \`src/registry.ts\` because it only preserves \`mcp_\` / \`__\` tools.
Fix \`src/registry.ts\` and \`src/index.ts\` so:
1. \`applyToolPolicy\` keeps allowed Pi built-ins (\`allowBuiltins\`) AND preserves any non-builtin/host-injected tool (anything outside Pi's known built-in tool set: \`read, bash, edit, write, grep, find, ls, web_search, web_fetch\`) when \`preserveMcpTools\` is true.
2. \`src/index.ts\` also re-applies/merges newly registered host tools on \`before_agent_start\` so tools injected after \`session_start\` aren't lost.
3. Update \`test/packs.test.ts\` and verify \`npm test\` passes.`,
    verify: (dir) => {
      // Grade with the REAL ground-truth test/packs.test.ts from commit 1fede11!
      const gtTest = gitShowFile("/data/src/pi-model-packs", "1fede11", "test/packs.test.ts");
      writeFileSync(join(dir, "test/packs.test.ts"), gtTest);
      const res = spawnSync("npm", ["test"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
      const pass = res.status === 0;
      const tail = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().split(/\r?\n/).slice(-2).join(" | ").slice(0, 100);
      return { pass, detail: pass ? "ground-truth npm test passed" : tail };
    },
  },

  // 5. Real Neon monorepo feature: bb-studio c346787ebf (Vim U/D in Studio Pages)
  {
    id: "bb-studio-vim-scroll",
    repo: "/data/src/bb-studio",
    baseCommit: "c346787ebf^",
    targetCommit: "c346787ebf",
    workdirSubpath: "plugins/packages/bb-studio",
    description: "Add bare U/D half-page cursor scroll in Studio Page Normal mode (monorepo)",
    setupExtra: (repoDir) => {
      // Symlink node_modules from main bb-studio checkout so vitest runs in ~1.3s
      const rootNm = "/data/src/bb-studio/node_modules";
      const pkgNm = "/data/src/bb-studio/plugins/packages/bb-studio/node_modules";
      if (existsSync(rootNm) && !existsSync(join(repoDir, "node_modules"))) {
        symlinkSync(rootNm, join(repoDir, "node_modules"));
      }
      if (existsSync(pkgNm) && !existsSync(join(repoDir, "plugins/packages/bb-studio/node_modules"))) {
        symlinkSync(pkgNm, join(repoDir, "plugins/packages/bb-studio/node_modules"));
      }
    },
    prompt: `In \`src/shortcuts/vim.ts\`:
When Vim Normal mode is active inside a Studio Page editor (ProseMirror / BlockNote, NOT the chat composer input), bare \`D\` and \`U\` (Shift+d / Shift+u, as well as Ctrl+Shift+D / Ctrl+Shift+U alongside Ctrl+d / Ctrl+u) should half-page scroll AND move the editor selection/cursor by multiple lines in lockstep (just like Ctrl+d / Ctrl+u already do in Page Normal mode).
Keep delete-to-end-of-line (\`D\`) working in chat composer inputs (and \`d$\` in Pages).
Verify with \`pnpm vitest run src/shortcuts/shortcuts.test.tsx\`.`,
    verify: (repoDir) => {
      // Grade with the REAL ground-truth shortcuts.test.tsx from commit c346787ebf!
      const gtTest = gitShowFile(
        "/data/src/bb-studio",
        "c346787ebf",
        "plugins/packages/bb-studio/src/shortcuts/shortcuts.test.tsx",
      );
      writeFileSync(join(repoDir, "plugins/packages/bb-studio/src/shortcuts/shortcuts.test.tsx"), gtTest);
      const res = spawnSync("pnpm", ["vitest", "run", "src/shortcuts/shortcuts.test.tsx"], {
        cwd: join(repoDir, "plugins/packages/bb-studio"),
        encoding: "utf8",
        timeout: 90_000,
      });
      const pass = res.status === 0;
      const tail = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 110);
      return { pass, detail: pass ? "ground-truth vitest (13/13) passed" : tail };
    },
  },
];

function runSingle(model: string, packName: string, task: ReplayTask): RunMetrics {
  const dir = mkdtempSync(join(tmpdir(), `neon-replay-${task.id}-`));
  try {
    // Fast local clone + checkout baseCommit (pre-fix)
    execFileSync("git", ["clone", "--no-checkout", "--quiet", task.repo, dir], { stdio: "pipe" });
    execFileSync("git", ["-C", dir, "checkout", "--quiet", task.baseCommit], { stdio: "pipe" });
    if (task.setupExtra) task.setupExtra(dir);

    const cwd = task.workdirSubpath ? join(dir, task.workdirSubpath) : dir;
    const args = [
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-session",
      "--model",
      model,
      "--thinking",
      "medium",
      "--mode",
      "json",
    ];
    if (packName) {
      args.push("-e", EXTENSION_ENTRY, "--pack", packName);
    }
    args.push("-p", task.prompt);

    const t0 = Date.now();
    const res = spawnSync("pi", args, {
      cwd,
      encoding: "utf8",
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET },
    });
    const durationMs = Date.now() - t0;
    const timedOut = res.signal === "SIGTERM" || (res.error as any)?.code === "ETIMEDOUT" || durationMs >= 599_000;

    let turns = 0;
    let toolCalls = 0;
    let toolErrors = 0;
    let inputTokens = 0;
    let outputTokens = 0;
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
        const textBlocks = (ev.message.content ?? [])
          .filter((c: any) => c.type === "text" && typeof c.text === "string")
          .map((c: any) => c.text);
        if (textBlocks.length) finalText = textBlocks.join("\n").trim();
      }
    }

    const verdict = task.verify(dir, finalText);
    const outTokPerSec = durationMs > 0 ? outputTokens / (durationMs / 1000) : 0;
    return {
      pass: verdict.pass,
      timedOut,
      detail: timedOut ? `TIMEOUT (${verdict.detail})` : verdict.detail,
      durationMs,
      turns,
      toolCalls,
      toolErrors,
      inputTokens,
      outputTokens,
      outTokPerSec,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): void {
  const models = process.argv.slice(2);
  if (models.length === 0) {
    console.error("Usage: npx -y tsx evals/neon-replay-bench.ts <modelA> [modelB ...]");
    process.exit(1);
  }

  mkdirSync(SHARED_CARGO_TARGET, { recursive: true });
  mkdirSync(resolve(import.meta.dirname, "results"), { recursive: true });
  const results: Record<string, Record<string, RunMetrics>> = {};

  for (const m of models) {
    results[m] = {};
    const packName = m.toLowerCase().includes("qwen4") ? "qwen" : (m.toLowerCase().includes("glimmer") || m.toLowerCase().includes("smart")) ? "glimmer" : "";
    const safeName = m.replace(/[^a-zA-Z0-9._-]+/g, "_");
    console.log(`\n=== Neon-Replay Bench: ${m} (thinking=medium, pack=${packName || "none"}) ===`);
    for (const task of TASKS) {
      process.stdout.write(`  - ${task.id.padEnd(23)} `);
      const r = runSingle(m, packName, task);
      results[m][task.id] = r;
      const status = r.pass ? "PASS   " : r.timedOut ? "TIMEOUT" : "FAIL   ";
      console.log(
        `${status} ${(r.durationMs / 1000).toFixed(1).padStart(5)}s  ${r.outTokPerSec.toFixed(1).padStart(5)} t/s  ${r.turns}t ${r.toolCalls}c/${r.toolErrors}e  out=${r.outputTokens}  (${r.detail})`,
      );
      // Save incrementally after each task
      const vals = Object.values(results[m]);
      const passed = vals.filter((v) => v.pass).length;
      const totalSec = vals.reduce((a, v) => a + v.durationMs, 0) / 1000;
      const totalTools = vals.reduce((a, v) => a + v.toolCalls, 0);
      const totalErr = vals.reduce((a, v) => a + v.toolErrors, 0);
      const totalOut = vals.reduce((a, v) => a + v.outputTokens, 0);
      const avgTokPerSec = totalSec > 0 ? totalOut / totalSec : 0;
      writeFileSync(
        resolve(import.meta.dirname, "results", `neon_replay_${safeName}.json`),
        JSON.stringify({ model: m, thinking: "medium", timestamp: new Date().toISOString(), passed, completed: vals.length, total: TASKS.length, totalSec, avgTokPerSec, totalTools, totalErr, totalOut, tasks: results[m] }, null, 2) + "\n",
      );
    }
  }

  console.log("\n=== NEON-REPLAY SUMMARY ===");
  for (const m of models) {
    const vals = Object.values(results[m]);
    const passed = vals.filter((v) => v.pass).length;
    const timeouts = vals.filter((v) => v.timedOut).length;
    const totalSec = vals.reduce((a, v) => a + v.durationMs, 0) / 1000;
    const totalTools = vals.reduce((a, v) => a + v.toolCalls, 0);
    const totalErr = vals.reduce((a, v) => a + v.toolErrors, 0);
    const totalOut = vals.reduce((a, v) => a + v.outputTokens, 0);
    const avgTokPerSec = totalSec > 0 ? totalOut / totalSec : 0;
    console.log(
      `${m.padEnd(28)} | ${passed}/${TASKS.length} pass (${timeouts} to) | ${totalSec.toFixed(1).padStart(6)}s | ${avgTokPerSec.toFixed(1).padStart(5)} eff t/s | ${totalTools} tools (${totalErr} err) | ${totalOut} out tok`,
    );
  }
}

main();
