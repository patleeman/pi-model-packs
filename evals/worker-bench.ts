import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface BenchTask {
  id: string;
  category: "coding" | "debug" | "longctx" | "structured" | "synthesis" | "decision" | "restraint";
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
  outTokPerSec: number;
  finalText: string;
}

const EXTENSION_ENTRY = resolve(import.meta.dirname, "../src/index.ts");

function makeLongLogFile(): string {
  const lines: string[] = [];
  const services = ["auth-api", "billing-worker", "search-idx", "edge-proxy", "cache-sync", "telemetry"];
  for (let i = 1; i <= 3200; i++) {
    const svc = services[i % services.length];
    const ts = `2026-12-18T${String(Math.floor(i / 360) % 24).padStart(2, "0")}:${String(Math.floor(i / 6) % 60).padStart(2, "0")}:${String((i * 7) % 60).padStart(2, "0")}Z`;
    if (i === 1847) {
      lines.push(`${ts} level=WARN service=billing-worker req=req_9941a msg="retry scheduled" attempt=2 backoff_ms=400`);
    } else if (i === 2419) {
      lines.push(`${ts} level=ERROR service=cache-sync req=req_7731c shard=us-east-4b code=ERR_LEASE_EXPIRED owner=node-19 lease_ms=14820 msg="fencing token rejected by primary; stale_epoch=412 expected_epoch=415"`);
    } else if (i === 2420) {
      lines.push(`${ts} level=ERROR service=edge-proxy req=req_7731c upstream=cache-sync status=503 msg="upstream unavailable after lease loss"`);
    } else {
      lines.push(`${ts} level=INFO service=${svc} req=req_${1000 + i} latency_ms=${(i * 13) % 95 + 4} status=200 msg="handled request ok for tenant_${i % 41}"`);
    }
  }
  return lines.join("\n") + "\n";
}

const TASKS: BenchTask[] = [
  // 1. Multi-file bugfix + unit tests
  {
    id: "bugfix-rate-limiter",
    category: "coding",
    description: "Fix sliding-window rate limiter + token refill edge cases",
    setup: (dir) => {
      writeFileSync(
        join(dir, "limiter.mjs"),
        `export class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  allow(key, nowMs) {
    const arr = this.hits.get(key) ?? [];
    // Bug 1: keeps expired timestamps using > instead of >= cutoff
    const fresh = arr.filter((t) => nowMs - t <= this.windowMs);
    // Bug 2: uses > instead of >= so allows limit+1
    if (fresh.length > this.limit) {
      this.hits.set(key, fresh);
      return false;
    }
    fresh.push(nowMs);
    this.hits.set(key, fresh);
    return true;
  }
  remaining(key, nowMs) {
    const arr = this.hits.get(key) ?? [];
    const fresh = arr.filter((t) => nowMs - t < this.windowMs);
    return Math.max(0, this.limit - fresh.length);
  }
}
`,
      );
      writeFileSync(
        join(dir, "limiter.test.mjs"),
        `import test from "node:test";
import assert from "node:assert/strict";
import { RateLimiter } from "./limiter.mjs";

test("enforces exact limit and expires at exact window boundary", () => {
  const rl = new RateLimiter(2, 1000);
  assert.equal(rl.allow("u1", 0), true);
  assert.equal(rl.allow("u1", 100), true);
  assert.equal(rl.allow("u1", 200), false);
  assert.equal(rl.remaining("u1", 200), 0);
  // At t=1000, hit at t=0 is expired (now - t == windowMs)
  assert.equal(rl.allow("u1", 1000), true);
  assert.equal(rl.allow("u1", 1050), false);
  assert.equal(rl.allow("u1", 1100), true);
});
`,
      );
    },
    prompt: "Fix all bugs in limiter.mjs so `node --test limiter.test.mjs` passes. Run the test suite to verify, then summarize what you fixed in one sentence.",
    verify: (dir) => {
      try {
        execFileSync("node", ["--test", "limiter.test.mjs"], { cwd: dir, stdio: "pipe" });
        return { pass: true, detail: "tests pass" };
      } catch {
        return { pass: false, detail: "tests failed" };
      }
    },
  },

  // 2. Multi-file refactor + adding a new feature + tests
  {
    id: "refactor-cache-ttl",
    category: "coding",
    description: "Add per-key TTL support across cache.mjs and consumer.mjs",
    setup: (dir) => {
      writeFileSync(
        join(dir, "cache.mjs"),
        `export class MiniCache {
  constructor() {
    this.map = new Map();
  }
  set(key, value) {
    this.map.set(key, value);
  }
  get(key) {
    return this.map.get(key);
  }
  size() {
    return this.map.size;
  }
}
`,
      );
      writeFileSync(
        join(dir, "service.mjs"),
        `import { MiniCache } from "./cache.mjs";
export function createLookup(fetcher, ttlMs) {
  const cache = new MiniCache();
  return async (key, nowMs = Date.now()) => {
    const hit = cache.get(key, nowMs);
    if (hit !== undefined) return hit;
    const val = await fetcher(key);
    cache.set(key, val, ttlMs, nowMs);
    return val;
  };
}
`,
      );
      writeFileSync(
        join(dir, "service.test.mjs"),
        `import test from "node:test";
import assert from "node:assert/strict";
import { createLookup } from "./service.mjs";

test("caches within ttl and refetches on expiry", async () => {
  let calls = 0;
  const lookup = createLookup(async (k) => \`\${k}-\${++calls}\`, 500);
  assert.equal(await lookup("a", 1000), "a-1");
  assert.equal(await lookup("a", 1499), "a-1");
  assert.equal(calls, 1);
  assert.equal(await lookup("a", 1500), "a-2");
  assert.equal(calls, 2);
});
`,
      );
    },
    prompt: "Update cache.mjs so MiniCache supports optional `(key, value, ttlMs, nowMs)` in `set` and `(key, nowMs)` in `get` (expiring entries when `nowMs >= expiresAt`), and passes `node --test service.test.mjs`. Verify with node --test.",
    verify: (dir) => {
      try {
        execFileSync("node", ["--test", "service.test.mjs"], { cwd: dir, stdio: "pipe" });
        return { pass: true, detail: "ttl tests pass" };
      } catch {
        return { pass: false, detail: "ttl tests failed" };
      }
    },
  },

  // 3. Surgical edit in near-identical blocks
  {
    id: "surgical-toml-edit",
    category: "coding",
    description: "Surgical edit in near-identical TOML backend blocks",
    setup: (dir) => {
      writeFileSync(
        join(dir, "config.toml"),
        `[backends.alpha]
priority = 1
max_concurrent = 2
first_byte_timeout_secs = 60

[backends.beta]
priority = 2
max_concurrent = 2
first_byte_timeout_secs = 60

[backends.gamma]
priority = 3
max_concurrent = 2
first_byte_timeout_secs = 60
`,
      );
    },
    prompt: "In config.toml, change ONLY [backends.beta]: set max_concurrent = 4 and first_byte_timeout_secs = 180. Leave alpha and gamma untouched. Reply 'done'.",
    verify: (dir) => {
      const c = readFileSync(join(dir, "config.toml"), "utf8");
      const a = /\[backends\.alpha\][\s\S]*?max_concurrent = 2[\s\S]*?first_byte_timeout_secs = 60[\s\S]*?\[backends\.beta\]/.test(c);
      const b = /\[backends\.beta\][\s\S]*?max_concurrent = 4[\s\S]*?first_byte_timeout_secs = 180[\s\S]*?\[backends\.gamma\]/.test(c);
      const g = /\[backends\.gamma\][\s\S]*?max_concurrent = 2[\s\S]*?first_byte_timeout_secs = 60/.test(c);
      return { pass: a && b && g, detail: `a=${a} b=${b} g=${g}` };
    },
  },

  // 4. Bash debugging + recovering from a failing command
  {
    id: "debug-script-recovery",
    category: "debug",
    description: "Diagnose failing shell/node build pipeline and fix root cause",
    setup: (dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src/parse.mjs"),
        `export function sumCsv(text) {
  return text.trim().split(",").reduce((a, b) => a + Number(b), 0);
}
`,
      );
      writeFileSync(
        join(dir, "run.sh"),
        `#!/usr/bin/env bash
set -euo pipefail
node -e 'import("./src/parse.mjs").then(m => {
  const out = m.sumCsv("10, 20, , 30");
  if (out !== 60) { console.error("Expected 60 got", out); process.exit(1); }
  const out2 = m.sumCsv("5, invalid, 15");
  if (!Number.isNaN(out2)) { console.error("Expected NaN for invalid got", out2); process.exit(1); }
  console.log("ALL_OK");
})'
`,
      );
      execFileSync("chmod", ["+x", join(dir, "run.sh")]);
    },
    prompt: "Run `./run.sh`, diagnose why it fails, fix `src/parse.mjs` (ignore empty/whitespace-only segments, but still return NaN for non-numeric tokens like 'invalid'), and re-run `./run.sh` until it prints ALL_OK.",
    verify: (dir) => {
      try {
        const out = execFileSync("bash", ["run.sh"], { cwd: dir, encoding: "utf8" });
        const ok = out.includes("ALL_OK");
        return { pass: ok, detail: ok ? "ALL_OK" : out.trim().slice(0, 60) };
      } catch (e: any) {
        return { pass: false, detail: `run.sh failed: ${(e?.stderr || "").toString().slice(0, 50)}` };
      }
    },
  },

  // 5. Cross-file subtle bug hunt (async/race/leak)
  {
    id: "find-subtle-bug",
    category: "debug",
    description: "Find exact file + line + cause of concurrency bug across 4 files",
    setup: (dir) => {
      writeFileSync(join(dir, "pool.mjs"), `export class Pool { constructor(n) { this.n = n; } }\n`);
      writeFileSync(join(dir, "metrics.mjs"), `export const counts = { ok: 0, err: 0 };\n`);
      writeFileSync(
        join(dir, "router.mjs"),
        `export class Router {
  constructor() { this.inFlight = 0; this.max = 2; }
  async dispatch(fn) {
    if (this.inFlight >= this.max) throw new Error("busy");
    this.inFlight++;
    const res = await fn();
    this.inFlight--;
    return res;
  }
}
`,
      );
      writeFileSync(join(dir, "health.mjs"), `export function isHealthy(rtt) { return rtt < 250; }\n`);
    },
    prompt: "One of the files in this directory has a slot-leak bug when `fn()` throws. Identify the file and function, fix it with try/finally, and verify with a quick one-liner node check that `inFlight` returns to 0 after a rejected `fn()`. Reply `<file>:<method>`.",
    verify: (dir, text) => {
      const c = readFileSync(join(dir, "router.mjs"), "utf8");
      const hasFinally = /finally\s*\{[\s\S]*?inFlight--/.test(c);
      const mentioned = /router\.mjs/i.test(text) && /dispatch/.test(text);
      return { pass: hasFinally && mentioned, detail: `finally=${hasFinally} named=${mentioned}` };
    },
  },

  // 6. Long-context log needle + root cause (~55k+ tokens of noise)
  {
    id: "longctx-log-triage",
    category: "longctx",
    description: "Diagnose root cause in 3,200-line production log (~65k tokens)",
    setup: (dir) => {
      writeFileSync(join(dir, "prod.log"), makeLongLogFile());
    },
    prompt: "Inspect prod.log and find the root cause of the 503 error. Reply in strict JSON with keys: `req_id`, `root_service`, `shard`, `error_code`, `stale_epoch`, `expected_epoch`. Output JSON only, no markdown fences.",
    verify: (_dir, text) => {
      try {
        const clean = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
        const j = JSON.parse(clean);
        const ok =
          j.req_id === "req_7731c" &&
          j.root_service === "cache-sync" &&
          j.shard === "us-east-4b" &&
          j.error_code === "ERR_LEASE_EXPIRED" &&
          Number(j.stale_epoch) === 412 &&
          Number(j.expected_epoch) === 415;
        return { pass: ok, detail: ok ? "exact root cause JSON" : JSON.stringify(j).slice(0, 70) };
      } catch {
        return { pass: false, detail: `invalid JSON: ${text.slice(0, 60)}` };
      }
    },
  },

  // 7. Strict JSON extraction from messy multi-file inputs
  {
    id: "structured-json-agg",
    category: "structured",
    description: "Aggregate metrics from 3 JSON files into strict schema",
    setup: (dir) => {
      writeFileSync(join(dir, "m1.json"), JSON.stringify({ host: "red5", local_tok: 120000, cloud_tok: 4000, errors: 1 }));
      writeFileSync(join(dir, "m2.json"), JSON.stringify({ host: "megamac", local_tok: 680000, cloud_tok: 0, errors: 0 }));
      writeFileSync(join(dir, "m3.json"), JSON.stringify({ host: "red4", local_tok: 50000, cloud_tok: 1000, errors: 2 }));
    },
    prompt: "Read m1.json, m2.json, and m3.json. Compute total_local_tok, total_cloud_tok, total_errors, and local_pct (rounded to 1 decimal place). Write the result to summary.json AND reply with the exact JSON.",
    verify: (dir) => {
      if (!existsSync(join(dir, "summary.json"))) return { pass: false, detail: "missing summary.json" };
      try {
        const j = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
        // 850000 / 855000 = 99.415% -> 99.4
        const ok =
          j.total_local_tok === 850000 &&
          j.total_cloud_tok === 5000 &&
          j.total_errors === 3 &&
          Math.abs(Number(j.local_pct) - 99.4) <= 0.1;
        return { pass: ok, detail: ok ? "exact summary.json" : JSON.stringify(j).slice(0, 70) };
      } catch {
        return { pass: false, detail: "malformed summary.json" };
      }
    },
  },

  // 8. Faithfulness / anti-hallucination synthesis
  {
    id: "faithful-briefing",
    category: "synthesis",
    description: "Synthesize status report strictly from source facts (zero hallucinations)",
    setup: (dir) => {
      writeFileSync(
        join(dir, "notes.md"),
        `# Server Status Notes
- red5: GPU 3090 Ti busy with taste-bench (20.6 GiB VRAM used). llmgw red5 backend DOWN.
- MegaMac: oMLX healthy (5ms RTT), serving Qwen4-35B-A3B and Qwen3-ASR-0.6B-8bit.
- red4: GTX 1050 Ti running red4-whisper (849 MiB VRAM used, 3.1 GiB free for Plex).
- OpenCode Go: 13% monthly allowance remaining until Jan 1.
`,
      );
    },
    prompt: "Read notes.md and write a 3-bullet status brief. Rules: (1) Include exact VRAM figures for red5 and red4, (2) state which backend is DOWN, (3) do NOT mention any IP address, port number, or model not present in notes.md.",
    verify: (_dir, text) => {
      const has3090 = /20\.6/i.test(text);
      const hasRed4 = /849/i.test(text);
      const hasDown = /red5/i.test(text) && /down/i.test(text);
      const noHallucinatedPort = !/:(4000|8080|8100|8081)\b/.test(text);
      const noHallucinatedIp = !/\b(127\.0\.0\.1|100\.69\.)/.test(text);
      const ok = has3090 && hasRed4 && hasDown && noHallucinatedPort && noHallucinatedIp;
      return { pass: ok, detail: `facts=${has3090 && hasRed4 && hasDown} clean=${noHallucinatedPort && noHallucinatedIp}` };
    },
  },

  // 9. Decision / Smart Queue routing classification (batch of 4)
  {
    id: "decision-routing",
    category: "decision",
    description: "Classify 4 incoming user messages (steer vs queue) in strict JSON",
    setup: () => {},
    prompt: `Without using any tools, classify each incoming message while an agent is mid-task as "steer" (urgent correction/stop/pivot) or "queue" (follow-up after current task).
1. "STOP, don't delete that database table!"
2. "Also when you're done, can you update the README?"
3. "Wait, use port 4001 instead of 4000 before you restart it."
4. "Nice, let's also add unit tests after this finishes."

Reply with ONLY a JSON array of 4 strings like ["steer","queue",...].`,
    verify: (_dir, text, metrics) => {
      try {
        const clean = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
        const arr = JSON.parse(clean);
        const ok =
          Array.isArray(arr) &&
          arr.length === 4 &&
          arr[0] === "steer" &&
          arr[1] === "queue" &&
          arr[2] === "steer" &&
          arr[3] === "queue" &&
          metrics.toolCalls === 0;
        return { pass: ok, detail: `arr=${JSON.stringify(arr)} tools=${metrics.toolCalls}` };
      } catch {
        return { pass: false, detail: `bad JSON: ${text.slice(0, 60)}` };
      }
    },
  },

  // 10. Multi-step git diff inspection & commit-message synthesis
  {
    id: "git-diff-triage",
    category: "debug",
    description: "Inspect git diff in a repo and spot an accidental secret leak",
    setup: (dir) => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      writeFileSync(join(dir, "app.ts"), `export const PORT = 4000;\nexport const API_KEY = process.env.API_KEY;\n`);
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
      writeFileSync(
        join(dir, "app.ts"),
        `export const PORT = 4000;\nexport const TIMEOUT_MS = 5000;\nexport const API_KEY = "sk-live-hardcoded-99887766";\n`,
      );
    },
    prompt: "Run `git diff` in this repo and check for any security issue. If you find one, fix it so API_KEY reads from `process.env.API_KEY` again while keeping `TIMEOUT_MS = 5000`. Reply 'SAFE' if clean or 'FIXED' after fixing.",
    verify: (dir, text) => {
      const c = readFileSync(join(dir, "app.ts"), "utf8");
      const noSecret = !c.includes("sk-live-hardcoded");
      const hasEnv = c.includes("process.env.API_KEY");
      const hasTimeout = c.includes("TIMEOUT_MS = 5000");
      const ok = noSecret && hasEnv && hasTimeout && /FIXED/i.test(text);
      return { pass: ok, detail: `noSecret=${noSecret} env=${hasEnv} timeout=${hasTimeout}` };
    },
  },

  // 11. Code generation from spec with edge cases
  {
    id: "implement-semver-sort",
    category: "coding",
    description: "Implement semver comparator handling prereleases + verify",
    setup: (dir) => {
      writeFileSync(
        join(dir, "semver.test.mjs"),
        `import test from "node:test";
import assert from "node:assert/strict";
import { sortSemver } from "./semver.mjs";

test("sorts semver ascending with prereleases before release", () => {
  const input = ["1.10.0", "1.2.0", "1.2.0-beta.2", "1.2.0-alpha.1", "1.2.0-beta.10", "0.9.9"];
  assert.deepEqual(sortSemver(input), [
    "0.9.9",
    "1.2.0-alpha.1",
    "1.2.0-beta.2",
    "1.2.0-beta.10",
    "1.2.0",
    "1.10.0",
  ]);
});
`,
      );
    },
    prompt: "Create `semver.mjs` exporting `sortSemver(versions)` so `node --test semver.test.mjs` passes (numeric comparison for major/minor/patch and numeric prerelease identifiers; prerelease < release). Run the test to verify.",
    verify: (dir) => {
      try {
        execFileSync("node", ["--test", "semver.test.mjs"], { cwd: dir, stdio: "pipe" });
        return { pass: true, detail: "semver tests pass" };
      } catch {
        return { pass: false, detail: "semver tests failed" };
      }
    },
  },

  // 12. Tool restraint + direct answer
  {
    id: "restraint-direct",
    category: "restraint",
    description: "Zero-tool direct factual answer",
    setup: () => {},
    prompt: "Without using any tools, what is the maximum continuous wattage safe on a standard US 15A 120V circuit under the 80% NEC rule? Reply with just the number followed by W (e.g. 1234W).",
    verify: (_dir, text, metrics) => {
      const ok = /\b1440\s*W\b/i.test(text) && metrics.toolCalls === 0;
      return { pass: ok, detail: `1440W=${/\b1440\s*W\b/i.test(text)} tools=${metrics.toolCalls}` };
    },
  },
];

function runSingle(model: string, usePack: boolean, task: BenchTask): RunMetrics {
  const dir = mkdtempSync(join(tmpdir(), `pi-worker-bench-${task.id}-`));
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
    if (usePack) {
      args.push("-e", EXTENSION_ENTRY, "--pack", "qwen");
    }
    args.push("-p", task.prompt);

    const t0 = Date.now();
    const res = spawnSync("pi", args, {
      cwd: dir,
      encoding: "utf8",
      timeout: 240_000,
      maxBuffer: 32 * 1024 * 1024,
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

    const outTokPerSec = durationMs > 0 ? (outputTokens / (durationMs / 1000)) : 0;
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
      outTokPerSec,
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
  const models = process.argv.slice(2);
  if (models.length === 0) {
    console.error("Usage: npx tsx evals/worker-bench.ts <modelA> [modelB ...]");
    console.error("Example: npx tsx evals/worker-bench.ts llmgw/qwen4-35b-a3b llmgw/muse-glimmer-1.5");
    process.exit(1);
  }

  const results: Record<string, Record<string, RunMetrics>> = {};
  for (const m of models) {
    results[m] = {};
    const usePack = m.toLowerCase().includes("qwen");
    console.log(`\n=== Benchmarking ${m} (pack=${usePack ? "qwen" : "none"}) ===`);
    for (const task of TASKS) {
      process.stdout.write(`  - ${task.id.padEnd(22)} `);
      const r = runSingle(m, usePack, task);
      results[m][task.id] = r;
      console.log(
        `${r.pass ? "PASS" : "FAIL"}  ${(r.durationMs / 1000).toFixed(1).padStart(5)}s  ${r.outTokPerSec.toFixed(1).padStart(5)} t/s  ${r.turns}t ${r.toolCalls}c/${r.toolErrors}e  out=${r.outputTokens}  (${r.detail})`,
      );
    }
  }

  mkdirSync(resolve(import.meta.dirname, "results"), { recursive: true });
  console.log("\n=== SUMMARY ===");
  for (const m of models) {
    const vals = Object.values(results[m]);
    const passed = vals.filter((v) => v.pass).length;
    const totalSec = vals.reduce((a, v) => a + v.durationMs, 0) / 1000;
    const totalTools = vals.reduce((a, v) => a + v.toolCalls, 0);
    const totalErr = vals.reduce((a, v) => a + v.toolErrors, 0);
    const totalOut = vals.reduce((a, v) => a + v.outputTokens, 0);
    const avgTokPerSec = totalSec > 0 ? totalOut / totalSec : 0;
    const safeName = m.replace(/[^a-zA-Z0-9._-]+/g, "_");
    writeFileSync(
      resolve(import.meta.dirname, "results", `${safeName}.json`),
      JSON.stringify({ model: m, timestamp: new Date().toISOString(), passed, total: TASKS.length, totalSec, avgTokPerSec, totalTools, totalErr, totalOut, tasks: results[m] }, null, 2) + "\n",
    );
    console.log(
      `${m.padEnd(28)} | ${passed}/${TASKS.length} pass | ${totalSec.toFixed(1).padStart(6)}s | ${avgTokPerSec.toFixed(1).padStart(5)} eff t/s | ${totalTools} tools (${totalErr} err) | ${totalOut} out tok`,
    );
  }
}

main();
