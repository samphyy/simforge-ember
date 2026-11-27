/**
 * Ember budget client — the ONLY place that talks to the Meta Model API.
 *
 * Hackathon rules enforced here:
 * - model is always "muse-ember-1.0" via https://api.meta.ai/v1 (openai SDK)
 * - tool_choice is ALWAYS "auto" (Meta rejects "required"/"none"/named)
 * - reasoning_effort is ALWAYS explicit ("minimal" | "low" | "medium")
 * - generous max_tokens (reasoning tokens count toward it)
 * - prompts estimated >190K input tokens are blocked before any call
 * - every call is appended to traces/ember_trace.jsonl with full prompts
 *   and responses; live spend is circuit-broken at EMBER_BUDGET_CAP_USD
 * - EMBER_MODE=live|record|replay with fixtures in traces/replay_cache/
 *
 * Pricing used for the ledger (Meta Muse Ember):
 *   cached input $0.004 / 1M, uncached input $0.10 / 1M, output $0.50 / 1M.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dotenv from "dotenv";
import OpenAI from "openai";
import {
  BudgetExceededError,
  ChatMessage,
  ChatResult,
  EmberError,
  EmberMode,
  EMBER_BASE_URL,
  EMBER_MODEL,
  PromptTooLargeError,
  ReplayMissError,
  ReasoningEffort,
  ToolCall,
  ToolChoiceError,
  TokenUsage,
  TraceRecord,
} from "./types.js";

dotenv.config({ path: path.join(process.cwd(), ".env") });

// ---------------------------------------------------------------------------
// Pricing + limits (Meta Muse Ember list prices)
// ---------------------------------------------------------------------------

export const PRICE_CACHED_PER_MILLION_USD = 0.004;
export const PRICE_UNCACHED_PER_MILLION_USD = 0.1;
export const PRICE_OUTPUT_PER_MILLION_USD = 0.5;

/** Hard input ceiling; requests estimated above the block threshold never run. */
export const MAX_INPUT_TOKENS = 200_000;
export const BLOCK_INPUT_TOKENS = 190_000;

export const DEFAULT_BUDGET_CAP_USD = 6.0;

const VALID_EFFORTS: readonly ReasoningEffort[] = ["minimal", "low", "medium"];
const VALID_MODES: readonly EmberMode[] = ["live", "record", "replay"];

/** Suggested max_tokens by stage class (reasoning tokens count toward it).
 *  These are ceilings only — cost is on actual tokens generated — so stay
 *  generous to avoid truncation. */
export const MAX_TOKENS = {
  /** smoke tests + high-volume swarm agents */
  swarm: 3500,
  /** policy extractor / surgical patcher / localizer */
  pipeline: 8000,
  /** simulation compiler / patcher (full graph) / localizer */
  compiler: 12000,
} as const;

export const TRACE_PATH = path.join(process.cwd(), "traces", "ember_trace.jsonl");
export const REPLAY_DIR = path.join(process.cwd(), "traces", "replay_cache");

// ---------------------------------------------------------------------------
// Pure helpers (exported for smoke tests + later reuse)
// ---------------------------------------------------------------------------

export function getMode(): EmberMode {
  const raw = (process.env.EMBER_MODE ?? "live").trim().toLowerCase();
  if ((VALID_MODES as readonly string[]).includes(raw)) return raw as EmberMode;
  throw new EmberError(
    `Invalid EMBER_MODE "${raw}". Expected one of: ${VALID_MODES.join(", ")}.`,
  );
}

export function getBudgetCapUsd(): number {
  const raw = process.env.EMBER_BUDGET_CAP_USD?.trim();
  const cap = raw ? Number(raw) : DEFAULT_BUDGET_CAP_USD;
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new EmberError(
      `Invalid EMBER_BUDGET_CAP_USD "${raw}". Expected a positive number (default ${DEFAULT_BUDGET_CAP_USD}).`,
    );
  }
  return cap;
}

/** Crude but safe token estimate: ~4 chars/token. Used only for the >190K block. */
export function estimateInputTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === "string") {
      chars += m.content.length;
    } else {
      for (const part of m.content) {
        chars += part.type === "text" ? part.text.length : part.file.file_data.length;
      }
    }
    chars += m.role.length;
  }
  return Math.ceil(chars / 4);
}

export function costForUsage(usage: Pick<TokenUsage, "cachedTokens" | "uncachedInputTokens" | "outputTokens">): number {
  return (
    (usage.cachedTokens / 1_000_000) * PRICE_CACHED_PER_MILLION_USD +
    (usage.uncachedInputTokens / 1_000_000) * PRICE_UNCACHED_PER_MILLION_USD +
    (usage.outputTokens / 1_000_000) * PRICE_OUTPUT_PER_MILLION_USD
  );
}

/** sha256 hex of a string — used for prefix hashes and replay fixture keys. */
export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Build swarm messages with a BYTE-IDENTICAL prefix.
 * `prefix` (system prompt + PolicyRuleSet JSON + SimulationGraph JSON) must be
 * exactly equal for every agent; only the persona suffix differs. That makes
 * the shared prefix hit Meta's automatic KV cache.
 */
export function buildSwarmMessages(prefix: string, personaSuffix: string): ChatMessage[] {
  if (!prefix || !personaSuffix) {
    throw new EmberError("buildSwarmMessages requires a non-empty prefix and persona suffix.");
  }
  return [
    { role: "system", content: prefix },
    { role: "user", content: personaSuffix },
  ];
}

// ---------------------------------------------------------------------------
// Replay fixtures
// ---------------------------------------------------------------------------

interface ReplayFixture {
  key: string;
  createdAt: string;
  request: {
    model: typeof EMBER_MODEL;
    messages: ChatMessage[];
    tools: unknown;
    reasoningEffort: ReasoningEffort;
  };
  response: {
    content: string;
    toolCalls: ToolCall[];
    usage: TokenUsage;
  };
}

/** Canonical request used for the fixture key (stage/max_tokens excluded so a
 *  fixture replays for any stage that sends the identical messages). */
export function replayFixtureKey(input: {
  messages: ChatMessage[];
  tools?: unknown;
  reasoningEffort: ReasoningEffort;
}): string {
  const canonical = JSON.stringify({
    model: EMBER_MODEL,
    messages: input.messages,
    tools: input.tools ?? null,
    reasoningEffort: input.reasoningEffort,
  });
  return sha256Hex(canonical);
}

export function fixturePathFor(key: string, dir: string = REPLAY_DIR): string {
  return path.join(dir, `${key}.json`);
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface ChatParams {
  stage: string;
  messages: ChatMessage[];
  reasoningEffort: ReasoningEffort;
  maxTokens: number;
  tools?: OpenAI.Chat.Completions.ChatCompletionTool[];
  temperature?: number;
  /** Shared prefix for the KV cache; recorded (hashed) in the trace. */
  prefix?: string;
  /** Caller-supplied tool_choice is rejected unless it is "auto". */
  toolChoice?: string;
  /** Test overrides: custom mode/cap/trace/fixture locations. */
  mode?: EmberMode;
  budgetCapUsd?: number;
  tracePath?: string;
  replayDir?: string;
}

let openaiClient: OpenAI | null = null;

function getOpenAI(): OpenAI {
  const apiKey = process.env.MODEL_API_KEY?.trim();
  if (!apiKey) {
    throw new EmberError(
      "MODEL_API_KEY is not set. Copy .env.example to .env and add your Meta Model API key, or run in replay mode (EMBER_MODE=replay).",
    );
  }
  if (!openaiClient) {
    // The openai SDK defaults to node-fetch, which ignores HTTP_PROXY and
    // fails with EACCES behind proxies. globalThis.fetch (undici) honours
    // the proxy env vars, so hand it to the SDK explicitly.
    openaiClient = new OpenAI({ apiKey, baseURL: EMBER_BASE_URL, fetch: globalThis.fetch });
  }
  return openaiClient;
}

/** Sum of live/record spend already recorded in the trace log. */
export function cumulativeSpendFromTrace(tracePath: string = TRACE_PATH): number {
  if (!fs.existsSync(tracePath)) return 0;
  const raw = fs.readFileSync(tracePath, "utf8");
  let total = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as TraceRecord;
      if (rec.mode !== "replay" && Number.isFinite(rec.costUsd)) total += rec.costUsd;
    } catch {
      // Ignore a corrupt trailing line rather than crashing the run.
    }
  }
  return total;
}

function appendTrace(record: TraceRecord, tracePath: string): void {
  fs.mkdirSync(path.dirname(tracePath), { recursive: true });
  fs.appendFileSync(tracePath, `${JSON.stringify(record)}\n`, "utf8");
}

/**
 * Totally offline stand-in for a live response. Used by the smoke test so
 * `npm run smoke:replay` passes with no API key and $0.00 spend. Never
 * called in live/record mode — those paths hit the real API.
 */
export function writeSyntheticFixture(input: {
  messages: ChatMessage[];
  tools?: unknown;
  reasoningEffort: ReasoningEffort;
  replayDir?: string;
}): { key: string; path: string } {
  const key = replayFixtureKey({
    messages: input.messages,
    tools: input.tools,
    reasoningEffort: input.reasoningEffort,
  });
  const dir = input.replayDir ?? REPLAY_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const fixture: ReplayFixture = {
    key,
    createdAt: new Date().toISOString(),
    request: {
      model: EMBER_MODEL,
      messages: input.messages,
      tools: input.tools ?? null,
      reasoningEffort: input.reasoningEffort,
    },
    response: {
      content: JSON.stringify({ ok: true, synthetic: true, message: "replay smoke fixture" }),
      toolCalls: [],
      usage: {
        inputTokens: estimateInputTokens(input.messages),
        cachedTokens: 0,
        uncachedInputTokens: estimateInputTokens(input.messages),
        outputTokens: 14,
        reasoningTokens: 0,
        totalTokens: estimateInputTokens(input.messages) + 14,
      },
    },
  };
  fs.writeFileSync(fixturePathFor(key, dir), JSON.stringify(fixture, null, 2), "utf8");
  return { key, path: fixturePathFor(key, dir) };
}

function readFixture(key: string, dir: string): ReplayFixture | null {
  const p = fixturePathFor(key, dir);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as ReplayFixture;
}

function writeFixtureFromLive(params: {
  key: string;
  messages: ChatMessage[];
  tools?: unknown;
  reasoningEffort: ReasoningEffort;
  content: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  replayDir: string;
}): void {
  fs.mkdirSync(params.replayDir, { recursive: true });
  const fixture: ReplayFixture = {
    key: params.key,
    createdAt: new Date().toISOString(),
    request: {
      model: EMBER_MODEL,
      messages: params.messages,
      tools: params.tools ?? null,
      reasoningEffort: params.reasoningEffort,
    },
    response: {
      content: params.content,
      toolCalls: params.toolCalls,
      usage: params.usage,
    },
  };
  fs.writeFileSync(fixturePathFor(params.key, params.replayDir), JSON.stringify(fixture, null, 2), "utf8");
}

/** Normalise the OpenAI SDK completion into our TokenUsage + ToolCall shape. */
function toUsage(completion: OpenAI.Chat.Completions.ChatCompletion): TokenUsage {
  const usage = completion.usage;
  const inputTokens = usage?.prompt_tokens ?? 0;
  const outputTokens = usage?.completion_tokens ?? 0;
  const totalTokens = usage?.total_tokens ?? inputTokens + outputTokens;
  // Meta reports cached input via prompt_tokens_details (OpenAI-compatible);
  // fall back to 0 when the provider does not report it.
  const details = (usage as unknown as { prompt_tokens_details?: { cached_tokens?: number } } | undefined)
    ?.prompt_tokens_details;
  const cachedTokens = details?.cached_tokens ?? 0;
  const reasoningTokens =
    (usage as unknown as { completion_tokens_details?: { reasoning_tokens?: number } } | undefined)
      ?.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    inputTokens,
    cachedTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedTokens),
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

function toToolCalls(completion: OpenAI.Chat.Completions.ChatCompletion): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const choice of completion.choices ?? []) {
    for (const tc of choice.message?.tool_calls ?? []) {
      if (tc.type !== "function") continue;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = { _raw: tc.function.arguments };
      }
      calls.push({ id: tc.id, name: tc.function.name, arguments: args });
    }
  }
  return calls;
}

export class EmberClient {
  private readonly mode: EmberMode;
  private readonly budgetCapUsd: number;
  private readonly tracePath: string;
  private readonly replayDir: string;
  private cumulativeLiveSpendUsd: number;

  constructor(opts?: Partial<Pick<ChatParams, "mode" | "budgetCapUsd" | "tracePath" | "replayDir">>) {
    this.mode = opts?.mode ?? getMode();
    this.budgetCapUsd = opts?.budgetCapUsd ?? getBudgetCapUsd();
    this.tracePath = opts?.tracePath ?? TRACE_PATH;
    this.replayDir = opts?.replayDir ?? REPLAY_DIR;
    // Persist the circuit-breaker across restarts by reading the trace ledger.
    this.cumulativeLiveSpendUsd = cumulativeSpendFromTrace(this.tracePath);
  }

  getMode(): EmberMode {
    return this.mode;
  }

  budgetState(): { capUsd: number; cumulativeLiveSpendUsd: number; remainingUsd: number } {
    return {
      capUsd: this.budgetCapUsd,
      cumulativeLiveSpendUsd: this.cumulativeLiveSpendUsd,
      remainingUsd: Math.max(0, this.budgetCapUsd - this.cumulativeLiveSpendUsd),
    };
  }

  async chat(params: ChatParams): Promise<ChatResult> {
    const mode = params.mode ?? this.mode;
    const tracePath = params.tracePath ?? this.tracePath;
    const replayDir = params.replayDir ?? this.replayDir;
    const cap = params.budgetCapUsd ?? this.budgetCapUsd;

    // --- Guardrails (before any network or spend) ---
    if (!params.messages || params.messages.length === 0) {
      throw new EmberError("chat() requires at least one message.");
    }
    if (!VALID_EFFORTS.includes(params.reasoningEffort)) {
      throw new EmberError(
        `reasoning_effort is required and must be one of ${VALID_EFFORTS.join(", ")} — Meta defaults ` +
          `"muse-ember-1.0" to "max" reasoning when it is omitted. Got: ${String(params.reasoningEffort)}.`,
      );
    }
    if (params.toolChoice !== undefined && params.toolChoice !== "auto") {
      throw new ToolChoiceError(
        `tool_choice must be "auto" — the Meta API rejects "${params.toolChoice}" with HTTP 400.`,
      );
    }
    if (!Number.isFinite(params.maxTokens) || params.maxTokens <= 0) {
      throw new EmberError(`max_tokens must be a positive number. Got: ${String(params.maxTokens)}.`);
    }
    const estimated = estimateInputTokens(params.messages);
    if (estimated > BLOCK_INPUT_TOKENS) {
      throw new PromptTooLargeError(
        `Estimated ${estimated} input tokens exceeds the ${BLOCK_INPUT_TOKENS} block threshold (hard max ${MAX_INPUT_TOKENS}); ` +
          `aborting before any API spend to avoid the 3x long-context pricing cliff.`,
      );
    }
    if (mode !== "replay" && this.cumulativeLiveSpendUsd >= cap) {
      throw new BudgetExceededError(
        `Spend circuit-breaker: cumulative live spend $${this.cumulativeLiveSpendUsd.toFixed(4)} USD ` +
          `has reached the $${cap.toFixed(2)} cap. Increase EMBER_BUDGET_CAP_USD or switch to replay mode.`,
      );
    }

    const prefixHash = params.prefix ? sha256Hex(params.prefix) : undefined;
    const key = replayFixtureKey({
      messages: params.messages,
      tools: params.tools,
      reasoningEffort: params.reasoningEffort,
    });
    const started = Date.now();

    // --- Replay path: $0.00, no API call ---
    if (mode === "replay") {
      const fixture = readFixture(key, replayDir);
      if (!fixture) {
        throw new ReplayMissError(
          `No replay fixture for request hash ${key} (stage "${params.stage}"). ` +
            `Run once in live/record mode first, or regenerate UI fixtures with record mode.`,
        );
      }
      const latencyMs = Date.now() - started;
      const usage = fixture.response.usage;
      const record: TraceRecord = {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        mode,
        stage: params.stage,
        model: EMBER_MODEL,
        messages: params.messages,
        response: { content: fixture.response.content, toolCalls: fixture.response.toolCalls },
        inputTokens: usage.inputTokens,
        cachedTokens: usage.cachedTokens,
        uncachedInputTokens: usage.uncachedInputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: usage.reasoningTokens,
        totalTokens: usage.totalTokens,
        tier: params.reasoningEffort,
        costUsd: 0,
        cumulativeLiveSpendUsd: this.cumulativeLiveSpendUsd,
        latencyMs,
        toolCallsCount: fixture.response.toolCalls.length,
        prefixHash,
        fromReplay: true,
      };
      appendTrace(record, tracePath);
      return {
        content: fixture.response.content,
        toolCalls: fixture.response.toolCalls,
        usage,
        latencyMs,
        fromReplay: true,
        traceId: record.id,
      };
    }

    // --- Live / record path ---
    const client = getOpenAI();
    const completion = await client.chat.completions.create({
      model: EMBER_MODEL,
      messages: params.messages as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
      tools: params.tools,
      tool_choice: "auto",
      reasoning_effort: params.reasoningEffort,
      // Meta counts internal reasoning_tokens toward max_tokens — stay generous.
      max_tokens: params.maxTokens,
      temperature: params.temperature,
    } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming);

    const latencyMs = Date.now() - started;
    const usage = toUsage(completion);
    const costUsd = costForUsage(usage);
    this.cumulativeLiveSpendUsd += costUsd;
    if (this.cumulativeLiveSpendUsd > cap) {
      // The call already happened and is logged below; the breaker stops the NEXT call.
      appendTrace(
        this.trace({ mode, stage: params.stage, messages: params.messages, completion, usage, costUsd, latencyMs, prefixHash, fromReplay: false, tier: params.reasoningEffort }),
        tracePath,
      );
      throw new BudgetExceededError(
        `Spend circuit-breaker tripped after this call: cumulative live spend ` +
          `$${this.cumulativeLiveSpendUsd.toFixed(4)} USD exceeded the $${cap.toFixed(2)} cap. Subsequent live calls are blocked.`,
      );
    }

    const content = completion.choices[0]?.message?.content ?? "";
    const toolCalls = toToolCalls(completion);

    if (mode === "record") {
      writeFixtureFromLive({
        key,
        messages: params.messages,
        tools: params.tools,
        reasoningEffort: params.reasoningEffort,
        content,
        toolCalls,
        usage,
        replayDir,
      });
    }

    const record = this.trace({ mode, stage: params.stage, messages: params.messages, completion, usage, costUsd, latencyMs, prefixHash, fromReplay: false, tier: params.reasoningEffort });
    appendTrace(record, tracePath);
    return { content, toolCalls, usage, latencyMs, fromReplay: false, traceId: record.id };
  }

  private trace(args: {
    mode: EmberMode;
    stage: string;
    messages: ChatMessage[];
    completion: OpenAI.Chat.Completions.ChatCompletion;
    usage: TokenUsage;
    costUsd: number;
    latencyMs: number;
    prefixHash?: string;
    fromReplay: boolean;
    tier: ReasoningEffort;
  }): TraceRecord {
    const content = args.completion.choices[0]?.message?.content ?? "";
    const toolCalls = toToolCalls(args.completion);
    return {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      mode: args.mode,
      stage: args.stage,
      model: EMBER_MODEL,
      messages: args.messages,
      response: { content, toolCalls },
      inputTokens: args.usage.inputTokens,
      cachedTokens: args.usage.cachedTokens,
      uncachedInputTokens: args.usage.uncachedInputTokens,
      outputTokens: args.usage.outputTokens,
      reasoningTokens: args.usage.reasoningTokens,
      totalTokens: args.usage.totalTokens,
      tier: args.tier,
      costUsd: args.costUsd,
      cumulativeLiveSpendUsd: this.cumulativeLiveSpendUsd,
      latencyMs: args.latencyMs,
      toolCallsCount: toolCalls.length,
      prefixHash: args.prefixHash,
      fromReplay: args.fromReplay,
    };
  }

}

/** Convenience singleton for the server process (respects process.env). */
export function createEmberClient(opts?: ConstructorParameters<typeof EmberClient>[0]): EmberClient {
  return new EmberClient(opts);
}
