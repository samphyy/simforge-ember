/**
 * Step 1 smoke test for the Ember budget client.
 *
 *   npm run smoke        — live: one minimal-effort Meta API call (needs MODEL_API_KEY)
 *   npm run smoke:replay — offline: $0.00, no key. Verifies pricing math, the
 *                          >190K token block, tool_choice guard, replay
 *                          fixtures, prefix hashing, and the budget breaker.
 *
 * Exit code 0 means every check passed.
 */

import fs from "node:fs";
import path from "node:path";
import {
  BLOCK_INPUT_TOKENS,
  EmberClient,
  MAX_TOKENS,
  buildSwarmMessages,
  costForUsage,
  cumulativeSpendFromTrace,
  estimateInputTokens,
  getBudgetCapUsd,
  getMode,
  sha256Hex,
  writeSyntheticFixture,
} from "./emberClient.js";
import type { TraceRecord } from "./types.js";

const replayArg = process.argv.includes("--replay");
if (replayArg) process.env.EMBER_MODE = "replay";

function assert(cond: boolean, message: string): void {
  if (!cond) throw new Error(`ASSERT FAILED: ${message}`);
}

function pass(name: string): void {
  console.log(`  PASS  ${name}`);
}

// ---------------------------------------------------------------------------
// Offline checks (run in both modes)
// ---------------------------------------------------------------------------

function checkSamplePolicy(): void {
  const samplePath = path.join(process.cwd(), "samples", "workplace_ai_policy.md");
  assert(fs.existsSync(samplePath), "samples/workplace_ai_policy.md must exist");
  const text = fs.readFileSync(samplePath, "utf8").toLowerCase();
  for (const topic of [
    "pii",
    "4-hour",
    "off-the-clock",
    "meal break",
    "overtime",
    "hiring",
    "accommodation",
    "anti-retaliation",
  ]) {
    assert(text.includes(topic), `sample policy must cover "${topic}"`);
  }
  pass("sample policy covers all 8 required topics");
}

function checkPricing(): void {
  const cost = costForUsage({ cachedTokens: 1_000_000, uncachedInputTokens: 0, outputTokens: 0 });
  assert(Math.abs(cost - 0.004) < 1e-9, `cached price: got ${cost}, want 0.004`);
  const cost2 = costForUsage({ cachedTokens: 0, uncachedInputTokens: 1_000_000, outputTokens: 1_000_000 });
  assert(Math.abs(cost2 - 0.6) < 1e-9, `uncached+output price: got ${cost2}, want 0.6`);
  pass("pricing: $0.004/1M cached, $0.10/1M uncached, $0.50/1M output");
}

function checkPrefixHelper(): void {
  const prefix = "SYSTEM\nPOLICY\nGRAPH";
  const a = buildSwarmMessages(prefix, "You are the Rushed Ops Manager.");
  const b = buildSwarmMessages(prefix, "You are the Literal Rule-Follower.");
  assert(
    typeof a[0].content === "string" && a[0].content === prefix,
    "swarm system message must equal the byte-identical prefix",
  );
  assert(
    typeof b[0].content === "string" && b[0].content === prefix,
    "every agent must share the same byte-identical prefix",
  );
  assert(sha256Hex(prefix) === sha256Hex(prefix), "prefix hash must be deterministic");
  pass("prefix helper: byte-identical prefix across personas");
}

// ---------------------------------------------------------------------------
// Replay checks (offline, $0.00)
// ---------------------------------------------------------------------------

async function checkReplay(): Promise<void> {
  // Temp files live under traces/ (sandbox-writable) and are always removed.
  const tracesDir = path.join(process.cwd(), "traces");
  fs.mkdirSync(tracesDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(tracesDir, "smoke-tmp-"));
  try {
    await runReplayChecks(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function runReplayChecks(tmp: string): Promise<void> {
  const tracePath = path.join(tmp, "trace.jsonl");
  const replayDir = path.join(tmp, "replay");
  const cap = getBudgetCapUsd();

  const smokeMessages = [
    { role: "system" as const, content: "You are the SimForge smoke test. Reply tersely." },
    { role: "user" as const, content: "Ping." },
  ];

  // 1. Bootstrap a $0 fixture, then replay it through the real client.
  const { key } = writeSyntheticFixture({
    messages: smokeMessages,
    reasoningEffort: "minimal",
    replayDir,
  });
  assert(key.length === 64, "fixture key must be a sha256 hex string");

  const client = new EmberClient({ mode: "replay", budgetCapUsd: cap, tracePath, replayDir });
  const before = cumulativeSpendFromTrace(tracePath);
  const result = await client.chat({
    stage: "smoke",
    messages: smokeMessages,
    reasoningEffort: "minimal",
    maxTokens: MAX_TOKENS.swarm,
  });
  assert(result.fromReplay, "replay call must report fromReplay=true");
  assert(result.content.includes("synthetic"), "replay call must return the fixture content");
  assert(cumulativeSpendFromTrace(tracePath) === before, "replay must not increase live spend");
  pass("replay: fixture hit, $0.00 spend, no API key needed");

  // 2. Trace file must contain the full-fidelity record.
  const lines = fs.readFileSync(tracePath, "utf8").split("\n").filter(Boolean);
  assert(lines.length === 1, `expected 1 trace line, got ${lines.length}`);
  const rec = JSON.parse(lines[0]) as TraceRecord;
  for (const field of [
    "id",
    "timestamp",
    "mode",
    "stage",
    "model",
    "messages",
    "response",
    "inputTokens",
    "cachedTokens",
    "uncachedInputTokens",
    "outputTokens",
    "reasoningTokens",
    "totalTokens",
    "tier",
    "costUsd",
    "cumulativeLiveSpendUsd",
    "latencyMs",
    "toolCallsCount",
  ] as const) {
    assert(field in rec, `trace record missing field "${field}"`);
  }
  assert(rec.model === "muse-ember-1.0", "trace model must be muse-ember-1.0");
  assert(rec.tier === "minimal", "trace tier must echo reasoning_effort");
  assert(rec.costUsd === 0, "replay traces cost $0.00");
  pass("trace: full-fidelity JSONL record written");

  // 3. Replay miss is a clear error, not a silent network call.
  let missed = false;
  try {
    await client.chat({
      stage: "smoke-miss",
      messages: [{ role: "user", content: "No fixture exists for this prompt." }],
      reasoningEffort: "minimal",
      maxTokens: MAX_TOKENS.swarm,
    });
  } catch (err) {
    missed = err instanceof Error && err.name === "ReplayMissError";
  }
  assert(missed, "unknown replay request must throw ReplayMissError");
  pass("replay miss: throws ReplayMissError");

  // 4. Tool-choice guard: anything but "auto" is rejected before the network.
  let rejected = false;
  try {
    await client.chat({
      stage: "smoke-guard",
      messages: smokeMessages,
      reasoningEffort: "minimal",
      maxTokens: 100,
      toolChoice: "required",
    });
  } catch (err) {
    rejected = err instanceof Error && err.name === "ToolChoiceError";
  }
  assert(rejected, 'tool_choice "required" must throw ToolChoiceError');
  pass('guard: tool_choice "required" rejected (only "auto" allowed)');

  // 5. Token guard: >190K estimated input tokens blocked before any call.
  let blocked = false;
  try {
    await client.chat({
      stage: "smoke-guard",
      messages: [{ role: "user", content: "x".repeat(BLOCK_INPUT_TOKENS * 4 + 100) }],
      reasoningEffort: "minimal",
      maxTokens: 100,
    });
  } catch (err) {
    blocked = err instanceof Error && err.name === "PromptTooLargeError";
  }
  assert(blocked, ">190K estimated tokens must throw PromptTooLargeError");
  const est = estimateInputTokens([{ role: "user", content: "x".repeat(400) }]);
  assert(est === Math.ceil((400 + "user".length) / 4), `estimate sanity: got ${est}`);
  pass(">190K token block enforced before spend");

  // 6. Budget breaker: prior live spend at the cap blocks live calls offline.
  const hotTrace = path.join(tmp, "hot.jsonl");
  fs.writeFileSync(
    hotTrace,
    `${JSON.stringify({ mode: "live", costUsd: cap + 1, stage: "prior-run" })}\n`,
    "utf8",
  );
  const hot = new EmberClient({ mode: "live", budgetCapUsd: cap, tracePath: hotTrace, replayDir });
  let tripped = false;
  try {
    await hot.chat({
      stage: "smoke-budget",
      messages: [{ role: "user", content: "Must never reach the network." }],
      reasoningEffort: "minimal",
      maxTokens: 100,
    });
  } catch (err) {
    tripped = err instanceof Error && err.name === "BudgetExceededError";
  }
  assert(tripped, "over-cap client must throw BudgetExceededError before the network");
  pass("budget breaker: over-cap live calls blocked");

  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Live check (needs MODEL_API_KEY)
// ---------------------------------------------------------------------------

async function checkLive(): Promise<void> {
  assert(Boolean(process.env.MODEL_API_KEY?.trim()), "MODEL_API_KEY must be set for live smoke");
  const traceBefore = fs.existsSync("traces/ember_trace.jsonl")
    ? fs.readFileSync("traces/ember_trace.jsonl", "utf8").split("\n").filter(Boolean).length
    : 0;
  const client = new EmberClient();
  const result = await client.chat({
    stage: "smoke",
    messages: [
      { role: "system", content: "You are the SimForge smoke test. Reply with one short line." },
      { role: "user", content: "Reply with exactly: SIMFORGE_OK" },
    ],
    reasoningEffort: "minimal",
    maxTokens: MAX_TOKENS.swarm,
  });
  assert(result.content.includes("SIMFORGE_OK"), `live reply must include SIMFORGE_OK, got: ${result.content}`);
  const state = client.budgetState();
  console.log(
    `  INFO  live ok: input=${result.usage.inputTokens} cached=${result.usage.cachedTokens} ` +
      `output=${result.usage.outputTokens} latency=${result.latencyMs}ms ` +
      `runSpend=$${state.cumulativeLiveSpendUsd.toFixed(4)} cap=$${state.capUsd.toFixed(2)}`,
  );
  const traceAfter = fs.readFileSync("traces/ember_trace.jsonl", "utf8").split("\n").filter(Boolean).length;
  assert(traceAfter === traceBefore + 1, "live call must append exactly one trace line");
  pass("live: single minimal-effort call traced to traces/ember_trace.jsonl");
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const mode = getMode();
  console.log(`SimForge Step 1 smoke — mode=${mode} cap=$${getBudgetCapUsd().toFixed(2)}`);
  checkSamplePolicy();
  checkPricing();
  checkPrefixHelper();
  if (mode === "replay") {
    await checkReplay();
    console.log("Smoke (replay): all checks passed, $0.00 spent.");
  } else {
    await checkLive();
    console.log("Smoke (live): all checks passed.");
  }
}

main().catch((err: unknown) => {
  console.error(`Smoke FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
