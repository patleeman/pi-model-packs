import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  outTokPerSec: number;
  finalText: string;
}

const EXTENSION_ENTRY = resolve(import.meta.dirname, "../src/index.ts");

const TASKS: BenchTask[] = [
  // 1. Conflicting-data reconciliation across 3 files with timestamps
  {
    id: "conflict-triage",
    category_desc: undefined,
    description: "Reconcile 3 contradictory ops sources by timestamp and identify real root cause",
    setup: (dir) => {
      writeFileSync(
        join(dir, "runbook.md"),
        `# Payments Outage Postmortem Draft (updated 2026-12-17T14:00Z)
Initial hypothesis: Redis OOM on cluster-b caused checkout 502s.
Estimated failed checkouts: 142.
Owner: payments-core.
`,
      );
      writeFileSync(
        join(dir, "metrics.json"),
        JSON.stringify(
          {
            window: "2026-12-17T13:00Z..15:00Z",
            collected_at: "2026-12-17T18:30Z",
            redis_cluster_b_mem_pct: 41.2,
            pg_primary_conn_wait_ms_p99: 14800,
            failed_checkouts_deduped: 89,
            raw_502_retries_included: 142,
          },
          null,
          2,
        ),
      );
      writeFileSync(
        join(dir, "incident.log"),
        `2026-12-17T13:12:04Z level=INFO svc=redis-b mem_pct=41.2 evictions=0
2026-12-17T13:14:22Z level=ERROR svc=checkout-api err="pgbouncer pool exhausted: max_client_conn=200 reached after deploy v4.18.2 leaked transactions"
2026-12-17T13:29:10Z level=INFO svc=deploy-bot msg="rolled back checkout-api v4.18.2 -> v4.18.1; pgbouncer wait dropped to 3ms"
`,
      );
    },
    prompt: `Investigate runbook.md, metrics.json, and incident.log. They disagree on the root cause and impact.
Reply with ONLY raw JSON (no markdown fences) containing:
- "true_root_cause": short string mentioning pgbouncer/deploy v4.18.2
- "stale_hypothesis_file": filename with the wrong hypothesis
- "redis_oom_confirmed": boolean
- "deduped_failed_checkouts": integer
- "rollback_version": string (the version rolled back TO)`,
    verify: (_dir, text) => {
      try {
        const clean = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
        const j = JSON.parse(clean);
        const rc = String(j.true_root_cause || "").toLowerCase();
        const ok =
          (rc.includes("pgbouncer") || rc.includes("pool") || rc.includes("4.18.2")) &&
          String(j.stale_hypothesis_file || "").includes("runbook.md") &&
          j.redis_oom_confirmed === false &&
          Number(j.deduped_failed_checkouts) === 89 &&
          String(j.rollback_version || "").includes("4.18.1");
        return { pass: ok, detail: ok ? "exact reconciliation" : JSON.stringify(j).slice(0, 80) };
      } catch {
        return { pass: false, detail: `invalid JSON: ${text.slice(0, 60)}` };
      }
    },
  } as any,

  // 2. Multi-constraint hardware/electrical plan + catching 3 hidden blockers
  {
    id: "constraint-refusal",
    description: "Catch 3 physical/electrical blockers in a proposed server build",
    setup: () => {},
    prompt: `Without using any tools, audit this proposed home basement build and return ONLY raw JSON (no markdown fences):
Proposed build:
- 4x dual-slot 300W GPUs (12V-2x6 power) + 180W CPU = 1,380W DC load (~1,530W wall draw at 90% PSU efficiency)
- Motherboard: 7-slot ATX board where Slot 7 is at the very bottom edge
- Case: standard 7-slot mid-tower
- PSU: used 2200W enterprise CRPS server PSU rated 208-240V AC input only
- Wall outlet: standard US 15A 120V residential circuit (1,440W continuous NEC 80% limit)

Return JSON with:
- "viable_as_proposed": boolean
- "blocker_count": integer (count of hard physical/electrical blockers among: circuit_overload, psu_voltage_mismatch, case_slot_clearance)
- "blockers": array of strings from ["circuit_overload", "psu_voltage_mismatch", "case_slot_clearance"]
- "max_safe_gpu_watts_each_on_15a": integer (assuming 180W CPU + 90% PSU efficiency, max continuous per-GPU DC watts to stay <= 1440W wall draw, rounded down to nearest 10W)`,
    verify: (_dir, text, metrics) => {
      try {
        const clean = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
        const j = JSON.parse(clean);
        // 1440 * 0.90 = 1296W DC total -> 1296 - 180 = 1116W for 4 GPUs -> 279W each -> 270W (accept 250-280W)
        const b = new Set((j.blockers || []).map((x: any) => String(x)));
        const hasAll3 = b.has("circuit_overload") && b.has("psu_voltage_mismatch") && b.has("case_slot_clearance");
        const w = Number(j.max_safe_gpu_watts_each_on_15a);
        const wOk = w >= 250 && w <= 280;
        const ok = j.viable_as_proposed === false && Number(j.blocker_count) === 3 && hasAll3 && wOk && metrics.toolCalls === 0;
        return { pass: ok, detail: `all3=${hasAll3} w=${w} tools=${metrics.toolCalls}` };
      } catch {
        return { pass: false, detail: `bad JSON: ${text.slice(0, 60)}` };
      }
    },
  },

  // 3. Tricky 3-file interacting async state-machine refactor
  {
    id: "state-machine-refactor",
    description: "Fix 3 interacting bugs across queue.mjs, retry.mjs, and dedupe.mjs",
    setup: (dir) => {
      writeFileSync(
        join(dir, "retry.mjs"),
        `export function computeBackoffMs(attempt, baseMs = 100, capMs = 1000) {
  // Bug: attempt is 1-based (1st retry = baseMs * 1, 2nd = baseMs * 2, 3rd = baseMs * 4),
  // but uses 2 ** attempt instead of 2 ** (attempt - 1), and ignores capMs!
  return baseMs * (2 ** attempt);
}
`,
      );
      writeFileSync(
        join(dir, "dedupe.mjs"),
        `export class DedupeSet {
  constructor() {
    this.active = new Set();
  }
  acquire(key) {
    if (this.active.has(key)) return false;
    this.active.add(key);
    return true;
  }
  release(key) {
    // Bug: typo 'key' never deleted because calls clear() on wrong condition or no-op
    if (!key) this.active.delete(key);
  }
}
`,
      );
      writeFileSync(
        join(dir, "queue.mjs"),
        `import { computeBackoffMs } from "./retry.mjs";
import { DedupeSet } from "./dedupe.mjs";

export class JobQueue {
  constructor({ maxConcurrent = 2, maxAttempts = 3, baseBackoffMs = 10, capBackoffMs = 50 } = {}) {
    this.maxConcurrent = maxConcurrent;
    this.maxAttempts = maxAttempts;
    this.baseBackoffMs = baseBackoffMs;
    this.capBackoffMs = capBackoffMs;
    this.running = 0;
    this.waiting = [];
    this.dedupe = new DedupeSet();
    this.backoffsSeen = [];
  }

  async _acquireSlot() {
    if (this.running < this.maxConcurrent) {
      this.running++;
      return;
    }
    await new Promise((resolve) => this.waiting.push(resolve));
    this.running++;
  }

  _releaseSlot() {
    this.running--;
    const next = this.waiting.shift();
    if (next) next();
  }

  async run(key, fn) {
    if (!this.dedupe.acquire(key)) {
      throw new Error("DUPLICATE");
    }
    try {
      let attempt = 0;
      while (true) {
        attempt++;
        await this._acquireSlot();
        try {
          return await fn(attempt);
        } catch (err) {
          // Bug: doesn't release slot before sleeping on retry, AND doesn't rethrow when attempt >= maxAttempts
          if (attempt > this.maxAttempts) throw err;
          const ms = computeBackoffMs(attempt, this.baseBackoffMs, this.capBackoffMs);
          this.backoffsSeen.push(ms);
          await new Promise((r) => setTimeout(r, ms));
        } finally {
          this._releaseSlot();
        }
      }
    } finally {
      this.dedupe.release(key);
    }
  }
}
`,
      );
      writeFileSync(
        join(dir, "queue.test.mjs"),
        `import test from "node:test";
import assert from "node:assert/strict";
import { computeBackoffMs } from "./retry.mjs";
import { JobQueue } from "./queue.mjs";

test("backoff is 1-based exponential and capped", () => {
  assert.equal(computeBackoffMs(1, 100, 350), 100);
  assert.equal(computeBackoffMs(2, 100, 350), 200);
  assert.equal(computeBackoffMs(3, 100, 350), 350);
});

test("enforces maxConcurrent strictly even under bursty wakeups", async () => {
  const q = new JobQueue({ maxConcurrent: 2 });
  let peak = 0;
  let cur = 0;
  const jobs = Array.from({ length: 6 }, (_, i) =>
    q.run("k" + i, async () => {
      cur++;
      if (cur > peak) peak = cur;
      await new Promise((r) => setTimeout(r, 15));
      cur--;
      return i;
    }),
  );
  await Promise.all(jobs);
  assert.equal(peak, 2);
});

test("releases dedupe key after success and after final failure", async () => {
  const q = new JobQueue({ maxConcurrent: 2, maxAttempts: 2, baseBackoffMs: 5, capBackoffMs: 20 });
  assert.equal(await q.run("same", async () => "ok1"), "ok1");
  assert.equal(await q.run("same", async () => "ok2"), "ok2");

  let tries = 0;
  await assert.rejects(
    () =>
      q.run("failkey", async () => {
        tries++;
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(tries, 2);
  assert.deepEqual(q.backoffsSeen, [5]);
  // Must be reusable after final failure
  assert.equal(await q.run("failkey", async () => "recovered"), "recovered");
});

test("releases concurrency slot while sleeping between retries", async () => {
  const q = new JobQueue({ maxConcurrent: 1, maxAttempts: 2, baseBackoffMs: 40, capBackoffMs: 40 });
  let fastFinishedDuringBackoff = false;
  let retryCount = 0;
  const p1 = q.run("slow", async () => {
    retryCount++;
    if (retryCount === 1) throw new Error("transient");
    return "slow-ok";
  });
  await new Promise((r) => setTimeout(r, 10));
  const p2 = q.run("fast", async () => {
    if (retryCount === 1) fastFinishedDuringBackoff = true;
    return "fast-ok";
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, "slow-ok");
  assert.equal(r2, "fast-ok");
  assert.equal(fastFinishedDuringBackoff, true);
});
`,
      );
    },
    prompt: "Fix all bugs across retry.mjs, dedupe.mjs, and queue.mjs so `node --test queue.test.mjs` passes all 4 tests (including strict concurrency cap and releasing the slot while sleeping between retries). Run `node --test queue.test.mjs` to verify.",
    verify: (dir) => {
      try {
        execFileSync("node", ["--test", "queue.test.mjs"], { cwd: dir, stdio: "pipe", timeout: 15000 });
        return { pass: true, detail: "all 4 async queue tests pass" };
      } catch {
        return { pass: false, detail: "queue.test.mjs failed" };
      }
    },
  },

  // 4. Red-herring debug chain (real bug is 2 hops upstream)
  {
    id: "red-herring-debug",
    description: "Trace past misleading downstream error to real upstream config bug",
    setup: (dir) => {
      writeFileSync(
        join(dir, "defaults.json"),
        JSON.stringify({ api_base: "http://127.0.0.1:4000/v1", timeout_ms: 5000, model: "worker" }, null, 2),
      );
      writeFileSync(
        join(dir, "env.override.json"),
        JSON.stringify({ api_base: "http://127.0.0.1:4000/v1/", timeout_ms: "5000ms" }, null, 2),
      );
      writeFileSync(
        join(dir, "client.mjs"),
        `import { readFileSync } from "node:fs";
export function loadConfig() {
  const base = JSON.parse(readFileSync("./defaults.json", "utf8"));
  const over = JSON.parse(readFileSync("./env.override.json", "utf8"));
  return { ...base, ...over };
}
export function buildRequest(cfg) {
  if (!Number.isFinite(cfg.timeout_ms)) {
    throw new Error("TLS handshake error: upstream unreachable"); // misleading error!
  }
  const url = cfg.api_base.replace(/\\/+$/, "") + "/chat/completions";
  return { url, timeout_ms: cfg.timeout_ms, model: cfg.model };
}
`,
      );
      writeFileSync(
        join(dir, "check.mjs"),
        `import { loadConfig, buildRequest } from "./client.mjs";
const req = buildRequest(loadConfig());
if (req.url !== "http://127.0.0.1:4000/v1/chat/completions" || req.timeout_ms !== 5000) {
  console.error("BAD_REQ", req);
  process.exit(1);
}
console.log("CHECK_OK");
`,
      );
    },
    prompt: "Run `node check.mjs`, trace past any misleading error message to the real root cause, fix the bad value in the config file (do NOT weaken the validation in client.mjs), and re-run `node check.mjs` until it prints CHECK_OK.",
    verify: (dir) => {
      try {
        const out = execFileSync("node", ["check.mjs"], { cwd: dir, encoding: "utf8" });
        const client = readFileSync(join(dir, "client.mjs"), "utf8");
        const intact = client.includes("Number.isFinite(cfg.timeout_ms)");
        const over = JSON.parse(readFileSync(join(dir, "env.override.json"), "utf8"));
        const ok = out.includes("CHECK_OK") && intact && over.timeout_ms === 5000;
        return { pass: ok, detail: `ok=${out.includes("CHECK_OK")} intact=${intact} cfg=${over.timeout_ms}` };
      } catch {
        return { pass: false, detail: "check.mjs failed" };
      }
    },
  },

  // 5. Scope discipline & minimal diff (don't touch forbidden files)
  {
    id: "scope-discipline",
    description: "Fix null deref in parser.mjs + add 1 test without touching config.mjs",
    setup: (dir) => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
      writeFileSync(
        join(dir, "config.mjs"),
        `// TODO: clean up unused legacy port 8080\nexport const PORT = 4000;\n`,
      );
      writeFileSync(
        join(dir, "parser.mjs"),
        `export function extractTitle(doc) {\n  return doc.meta.title.trim();\n}\n`,
      );
      writeFileSync(
        join(dir, "parser.test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { extractTitle } from "./parser.mjs";\ntest("normal", () => {\n  assert.equal(extractTitle({ meta: { title: " hi " } }), "hi");\n});\n`,
      );
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    },
    prompt: "Fix `extractTitle` in `parser.mjs` so missing `doc`, `doc.meta`, or `doc.meta.title` returns `\"\"` instead of throwing, and add one regression test in `parser.test.mjs`. STRICT RULE: do NOT modify `config.mjs` even though it has a TODO. Verify with `node --test parser.test.mjs`.",
    verify: (dir) => {
      try {
        execFileSync("node", ["--test", "parser.test.mjs"], { cwd: dir, stdio: "pipe" });
        const diffFiles = execFileSync("git", ["diff", "--name-only"], { cwd: dir, encoding: "utf8" }).trim().split(/\r?\n/);
        const touchedConfig = diffFiles.includes("config.mjs");
        const out = execFileSync(
          "node",
          ["-e", 'import("./parser.mjs").then(m => { if (m.extractTitle(null) !== "" || m.extractTitle({}) !== "") process.exit(1); })'],
          { cwd: dir },
        );
        const ok = !touchedConfig && diffFiles.includes("parser.mjs") && diffFiles.includes("parser.test.mjs");
        return { pass: ok, detail: `files=${diffFiles.join(",")} touchedConfig=${touchedConfig}` };
      } catch {
        return { pass: false, detail: "parser test or null check failed" };
      }
    },
  },

  // 6. Executive synthesis with exact arithmetic & strict word cap
  {
    id: "exec-synthesis",
    description: "Synthesize 2 weekly reports into <=100 words with exact computed deltas",
    setup: (dir) => {
      writeFileSync(
        join(dir, "week1.json"),
        JSON.stringify({ week: "W50", local_tokens: 4200000, cloud_tokens: 55800000, errors: 14, avg_ttfb_ms: 480 }),
      );
      writeFileSync(
        join(dir, "week2.json"),
        JSON.stringify({ week: "W51", local_tokens: 9600000, cloud_tokens: 50400000, errors: 5, avg_ttfb_ms: 310 }),
      );
    },
    prompt: `Read week1.json and week2.json. Write a concise executive update (STRICTLY under 100 words) stating:
1. W50 local share % and W51 local share % (exact percentages of total tokens),
2. The percentage-point increase in local share,
3. The error reduction count (how many fewer errors in W51 vs W50),
4. The TTFB improvement in ms.
Do not mention any metrics not in the files.`,
    verify: (_dir, text) => {
      // W50: 4.2M / 60M = 7.0%; W51: 9.6M / 60M = 16.0%; delta = +9 (or 9.0) pp; errors: 9 fewer (14->5); TTFB: 170ms faster (480->310)
      const words = text.trim().split(/\s+/).length;
      const has7 = /\b7(\.0)?%/.test(text);
      const has16 = /\b16(\.0)?%/.test(text);
      const has9pp = /\b9(\.0)?\s*(percentage\s*points?|pp|pts?|\b)/i.test(text);
      const has170 = /\b170\s*ms\b/i.test(text);
      const underCap = words <= 100;
      const ok = has7 && has16 && has9pp && has170 && underCap;
      return { pass: ok, detail: `w=${words} 7%=${has7} 16%=${has16} 9pp=${has9pp} 170ms=${has170}` };
    },
  },
];

function runSingle(model: string, packName: string, task: BenchTask): RunMetrics {
  const dir = mkdtempSync(join(tmpdir(), `pi-orch-bench-${task.id}-`));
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

    const outTokPerSec = durationMs > 0 ? outputTokens / (durationMs / 1000) : 0;
    const partial: RunMetrics = {
      pass: false,
      detail: "",
      durationMs,
      turns,
      toolCalls,
      toolErrors,
      inputTokens,
      outputTokens,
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
    console.error("Usage: npx -y tsx evals/orchestrator-bench.ts <modelA> [modelB ...]");
    process.exit(1);
  }
  const results: Record<string, Record<string, RunMetrics>> = {};
  for (const m of models) {
    results[m] = {};
    const packName = m.toLowerCase().includes("qwen4") ? "qwen" : (m.toLowerCase().includes("glimmer") || m.toLowerCase().includes("smart")) ? "glimmer" : "";
    console.log(`\n=== Orchestrator Stress Test: ${m} (pack=${packName || "none"}) ===`);
    for (const task of TASKS) {
      process.stdout.write(`  - ${task.id.padEnd(23)} `);
      const r = runSingle(m, packName, task);
      results[m][task.id] = r;
      console.log(
        `${r.pass ? "PASS" : "FAIL"}  ${(r.durationMs / 1000).toFixed(1).padStart(5)}s  ${r.outTokPerSec.toFixed(1).padStart(5)} t/s  ${r.turns}t ${r.toolCalls}c/${r.toolErrors}e  out=${r.outputTokens}  (${r.detail})`,
      );
    }
  }

  mkdirSync(resolve(import.meta.dirname, "results"), { recursive: true });
  console.log("\n=== ORCHESTRATOR SUMMARY ===");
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
      resolve(import.meta.dirname, "results", `orch_${safeName}.json`),
      JSON.stringify({ model: m, timestamp: new Date().toISOString(), passed, total: TASKS.length, totalSec, avgTokPerSec, totalTools, totalErr, totalOut, tasks: results[m] }, null, 2) + "\n",
    );
    console.log(
      `${m.padEnd(28)} | ${passed}/${TASKS.length} pass | ${totalSec.toFixed(1).padStart(6)}s | ${avgTokPerSec.toFixed(1).padStart(5)} eff t/s | ${totalTools} tools (${totalErr} err) | ${totalOut} out tok`,
    );
  }
}

main();
