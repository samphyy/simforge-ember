/**
 * SimForge 4-stage agentic pipeline with async polling + disk persistence.
 * Every AI call goes through EmberClient (tool_choice "auto", explicit
 * reasoning_effort, full traces). Swarm agents share a byte-identical prefix
 * for Meta's KV cache and play test paths are simulated deterministically.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import OpenAI from "openai";
import {
  EmberClient,
  MAX_TOKENS,
  buildSwarmMessages,
  costForUsage,
} from "./emberClient.js";
import type {
  ChatResult,
  EmberMode,
  PolicyRuleSet,
  SimulationGraph,
  TokenUsage,
} from "./types.js";
import { EmberError } from "./types.js";
import { validateGraph, type ValidationResult } from "./validator.js";
import { expandPersonas, personaSuffixFor, type SwarmAgentAssignment } from "./personas.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RunStatus = "queued" | "running" | "completed" | "failed";
export type RunStage = "queued" | "extract" | "compile" | "swarm" | "patch" | "done";

export interface RunInput {
  documentText?: string;
  documentBase64?: string;
  documentName?: string;
  documentType?: "pdf" | "md" | "txt";
  swarmSize: number;
  mode?: EmberMode;
}

export interface PlaytestBug {
  nodeId?: string;
  choiceId?: string;
  category: string;
  severity: "critical" | "major" | "minor";
  title: string;
  description: string;
}

export interface SwarmAgentResult {
  agentIndex: number;
  personaId: string;
  personaName: string;
  wave: number;
  choiceIds: string[];
  /** Deterministic simulation against the real graph (never trusted from the model). */
  nodePath: string[];
  endingId: string | null;
  score: number;
  reachedEnding: boolean;
  invalidChoiceId: string | null;
  bugs: PlaytestBug[];
  summary: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  toolCallsCount: number;
}

export interface RunMetrics {
  runSpendUsd: number;
  frontierEquivalentUsd: number;
  costSavingsMultiple: number;
  runCacheHitRatePct: number;
  costPerSwarmAgentUsd: number;
  runToolCalls: number;
  elapsedMs: number;
  /** Token accumulators backing the derived metrics above. */
  totalInputTokens: number;
  totalCachedTokens: number;
  totalUncachedInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  swarmSpendUsd: number;
  swarmAgentCount: number;
}

export interface RunRecord {
  id: string;
  status: RunStatus;
  currentStage: RunStage;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  error?: string;
  input: RunInput;
  policyRuleSet?: PolicyRuleSet;
  /** Pre-patch graph (Before) and post-patch graph (After). */
  originalGraph?: SimulationGraph;
  patchedGraph?: SimulationGraph;
  patchesApplied: import("./types.js").Patch[];
  validation: { original?: ValidationResult; patched?: ValidationResult };
  swarm?: {
    agentCount: number;
    agents: SwarmAgentResult[];
    nodeVisits: Record<string, number>;
    nodeBugCounts: Record<string, number>;
    edgeChoiceCounts: Record<string, number>;
  };
  verification: SwarmAgentResult[];
  localizedGraphs: Record<string, SimulationGraph>;
  metrics: RunMetrics;
}

/** Frontier-model reference prices for the savings multiple ($/1M tokens). */
export const FRONTIER_PRICES = { cached: 0.4, uncached: 4.0, output: 20.0 } as const;

export const RUNS_DIR = path.join(process.cwd(), "traces", "runs");
export const LATEST_RUN_PATH = path.join(process.cwd(), "traces", "latest_run.json");

// ---------------------------------------------------------------------------
// Tool schemas (tool_choice is always "auto"; the model picks these)
// ---------------------------------------------------------------------------

function fnTool(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
): OpenAI.Chat.Completions.ChatCompletionTool {
  return { type: "function", function: { name, description, parameters } };
}

const GRAPH_PROPS: Record<string, unknown> = {
  id: { type: "string" },
  title: { type: "string" },
  startNodeId: { type: "string" },
  passingScore: { type: "number" },
  maxPossibleScore: { type: "number" },
  nodes: {
    type: "array",
    items: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        ruleCitations: { type: "array", items: { type: "string" } },
        isEnding: { type: "boolean" },
        endingResult: { type: "string" },
        choices: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              nextNodeId: { type: "string" },
              scoreDelta: { type: "number" },
              isCorrect: { type: "boolean" },
              feedback: { type: "string" },
              ruleCitationIds: { type: "array", items: { type: "string" } },
            },
            required: ["id", "label", "nextNodeId"],
          },
        },
      },
      required: ["id", "title", "body", "choices"],
    },
  },
};

const GRAPH_REQUIRED = ["id", "title", "startNodeId", "passingScore", "maxPossibleScore", "nodes"];

export const EXTRACT_TOOL = fnTool(
  "submit_policy_ruleset",
  "Submit the extracted, authoritative policy rules from the compliance document.",
  {
    type: "object",
    properties: {
      documentTitle: { type: "string" },
      rules: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            summary: { type: "string" },
            details: { type: "string" },
            exceptions: { type: "array", items: { type: "string" } },
            severity: { type: "string", enum: ["critical", "major", "minor"] },
            sourceCitation: { type: "string" },
          },
          required: ["id", "title", "summary"],
        },
      },
    },
    required: ["rules"],
  },
);

export const COMPILE_TOOL = fnTool(
  "submit_simulation_graph",
  "Submit an 8-10 node branching training simulation compiled from the policy rules.",
  { type: "object", properties: GRAPH_PROPS, required: GRAPH_REQUIRED },
);

export const REPORT_TOOL = fnTool(
  "submit_playtest_report",
  "Submit a synthetic learner's playtest: chosen path, defects found, and summary.",
  {
    type: "object",
    properties: {
      choiceIds: { type: "array", items: { type: "string" } },
      bugs: {
        type: "array",
        items: {
          type: "object",
          properties: {
            nodeId: { type: "string" },
            choiceId: { type: "string" },
            category: { type: "string" },
            severity: { type: "string", enum: ["critical", "major", "minor"] },
            title: { type: "string" },
            description: { type: "string" },
          },
          required: ["category", "severity", "title", "description"],
        },
      },
      summary: { type: "string" },
    },
    required: ["choiceIds", "bugs"],
  },
);

export const PATCH_TOOL = fnTool(
  "apply_simulation_patches",
  "Submit the patched simulation graph plus the list of surgical patches applied.",
  {
    type: "object",
    properties: {
      patchedGraph: { type: "object", properties: GRAPH_PROPS, required: GRAPH_REQUIRED },
      patchesApplied: {
        type: "array",
        items: {
          type: "object",
          properties: {
            nodeId: { type: "string" },
            choiceId: { type: "string" },
            kind: { type: "string", enum: ["node", "choice", "graph"] },
            summary: { type: "string" },
            before: { type: "string" },
            after: { type: "string" },
          },
          required: ["nodeId", "kind", "summary"],
        },
      },
    },
    required: ["patchedGraph", "patchesApplied"],
  },
);

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

/** Deterministically walk the real graph with the agent's choiceIds. */
export function simulatePath(
  graph: SimulationGraph,
  choiceIds: string[],
): { nodePath: string[]; score: number; endingId: string | null; reachedEnding: boolean; invalidChoiceId: string | null } {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const nodePath: string[] = [graph.startNodeId];
  let score = 0;
  let invalidChoiceId: string | null = null;
  let cur = graph.startNodeId;
  for (const choiceId of choiceIds) {
    const node = byId.get(cur);
    if (!node || node.isEnding) break;
    const choice = node.choices.find((c) => c.id === choiceId);
    if (!choice) {
      invalidChoiceId = choiceId;
      break;
    }
    score += choice.scoreDelta ?? (choice.isCorrect ? 1 : 0);
    cur = choice.nextNodeId;
    nodePath.push(cur);
    if (!byId.has(cur)) break;
    if (byId.get(cur)?.isEnding) break;
  }
  const last = byId.get(cur);
  const reachedEnding = Boolean(last?.isEnding);
  return { nodePath, score, endingId: reachedEnding ? cur : null, reachedEnding, invalidChoiceId };
}

function requireToolCall(result: ChatResult, name: string): Record<string, unknown> {
  const call = result.toolCalls.find((t) => t.name === name);
  if (!call) {
    throw new EmberError(
      `Model did not call ${name} (stage context: expected tool use). Content: ${result.content.slice(0, 200)}`,
    );
  }
  return call.arguments;
}

function asRuleset(args: Record<string, unknown>): PolicyRuleSet {
  const rules = Array.isArray(args.rules) ? args.rules : [];
  if (rules.length === 0) throw new EmberError("Extractor returned no rules.");
  return {
    documentTitle: typeof args.documentTitle === "string" ? args.documentTitle : undefined,
    rules: rules.map((r, i) => {
      const o = (r ?? {}) as Record<string, unknown>;
      return {
        id: typeof o.id === "string" && o.id ? o.id : `R${i + 1}`,
        title: typeof o.title === "string" ? o.title : `Rule ${i + 1}`,
        summary: typeof o.summary === "string" ? o.summary : "",
        details: typeof o.details === "string" ? o.details : undefined,
        exceptions: Array.isArray(o.exceptions) ? o.exceptions.filter((x): x is string => typeof x === "string") : undefined,
        severity: (o.severity === "critical" || o.severity === "major" || o.severity === "minor" ? o.severity : "major") as PolicyRuleSet["rules"][number]["severity"],
        sourceCitation: typeof o.sourceCitation === "string" ? o.sourceCitation : undefined,
      };
    }),
  };
}

function asGraph(args: Record<string, unknown>, key?: string): SimulationGraph {
  const raw = (key ? (args[key] ?? {}) : args) as Record<string, unknown>;
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  if (nodes.length === 0) throw new EmberError("Compiler returned a graph with no nodes.");
  return {
    id: typeof raw.id === "string" ? raw.id : "graph",
    title: typeof raw.title === "string" ? raw.title : "Simulation",
    startNodeId: typeof raw.startNodeId === "string" ? raw.startNodeId : "",
    passingScore: typeof raw.passingScore === "number" ? raw.passingScore : 1,
    maxPossibleScore: typeof raw.maxPossibleScore === "number" ? raw.maxPossibleScore : 100,
    nodes: nodes.map((n) => {
      const o = (n ?? {}) as Record<string, unknown>;
      const choices = Array.isArray(o.choices) ? o.choices : [];
      return {
        id: String(o.id ?? ""),
        title: typeof o.title === "string" ? o.title : "",
        body: typeof o.body === "string" ? o.body : "",
        ruleCitations: Array.isArray(o.ruleCitations) ? o.ruleCitations.filter((x): x is string => typeof x === "string") : undefined,
        isEnding: o.isEnding === true,
        endingResult: typeof o.endingResult === "string" ? o.endingResult : undefined,
        choices: choices.map((c) => {
          const co = (c ?? {}) as Record<string, unknown>;
          return {
            id: String(co.id ?? ""),
            label: typeof co.label === "string" ? co.label : "",
            nextNodeId: typeof co.nextNodeId === "string" ? co.nextNodeId : typeof o.id === "string" ? String(o.id) : "",
            scoreDelta: typeof co.scoreDelta === "number" ? co.scoreDelta : undefined,
            isCorrect: co.isCorrect === true,
            feedback: typeof co.feedback === "string" ? co.feedback : undefined,
            ruleCitationIds: Array.isArray(co.ruleCitationIds) ? co.ruleCitationIds.filter((x): x is string => typeof x === "string") : undefined,
          };
        }),
      };
    }),
  };
}

function asReport(args: Record<string, unknown>): { choiceIds: string[]; bugs: PlaytestBug[]; summary: string } {
  const choiceIds = Array.isArray(args.choiceIds) ? args.choiceIds.filter((x): x is string => typeof x === "string") : [];
  const rawBugs = Array.isArray(args.bugs) ? args.bugs : [];
  const bugs: PlaytestBug[] = rawBugs.map((b) => {
    const o = (b ?? {}) as Record<string, unknown>;
    const sev = o.severity === "critical" || o.severity === "major" || o.severity === "minor" ? o.severity : "minor";
    return {
      nodeId: typeof o.nodeId === "string" ? o.nodeId : undefined,
      choiceId: typeof o.choiceId === "string" ? o.choiceId : undefined,
      category: typeof o.category === "string" ? o.category : "quality",
      severity: sev,
      title: typeof o.title === "string" ? o.title : "Untitled defect",
      description: typeof o.description === "string" ? o.description : "",
    };
  });
  return { choiceIds, bugs, summary: typeof args.summary === "string" ? args.summary : "" };
}

function normalizePdfDataUrl(base64: string): string {
  return base64.startsWith("data:") ? base64 : `data:application/pdf;base64,${base64}`;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface PipelineManagerOpts {
  runsDir?: string;
  latestPath?: string;
}

export class SimForgePipelineManager {
  private readonly runsDir: string;
  private readonly latestPath: string;
  private readonly memory = new Map<string, RunRecord>();

  constructor(opts?: PipelineManagerOpts) {
    this.runsDir = opts?.runsDir ?? RUNS_DIR;
    this.latestPath = opts?.latestPath ?? LATEST_RUN_PATH;
  }

  /** Start a run in the background; poll via getRun()/listRuns(). */
  startRun(input: RunInput): RunRecord {
    if (!Number.isInteger(input.swarmSize) || input.swarmSize < 5 || input.swarmSize > 100) {
      throw new EmberError(`swarmSize must be an integer 5..100. Got: ${String(input.swarmSize)}.`);
    }
    if (!input.documentText?.trim() && !input.documentBase64?.trim()) {
      throw new EmberError("Run requires documentText or documentBase64 (PDF).");
    }
    const now = new Date().toISOString();
    const run: RunRecord = {
      id: crypto.randomUUID(),
      status: "queued",
      currentStage: "queued",
      createdAt: now,
      updatedAt: now,
      input,
      patchesApplied: [],
      validation: {},
      verification: [],
      localizedGraphs: {},
      metrics: {
        runSpendUsd: 0,
        frontierEquivalentUsd: 0,
        costSavingsMultiple: 0,
        runCacheHitRatePct: 0,
        costPerSwarmAgentUsd: 0,
        runToolCalls: 0,
        elapsedMs: 0,
        totalInputTokens: 0,
        totalCachedTokens: 0,
        totalUncachedInputTokens: 0,
        totalOutputTokens: 0,
        totalReasoningTokens: 0,
        swarmSpendUsd: 0,
        swarmAgentCount: 0,
      },
    };
    this.memory.set(run.id, run);
    this.persist(run);
    void this.execute(run).catch((err: unknown) => {
      run.status = "failed";
      run.error = err instanceof Error ? err.message : String(err);
      run.updatedAt = new Date().toISOString();
      this.persist(run);
    });
    return run;
  }

  getRun(runId: string): RunRecord | null {
    if (this.memory.has(runId)) return this.memory.get(runId)!;
    const fromDisk = this.readFromDisk(runId);
    if (fromDisk) this.memory.set(runId, fromDisk);
    return fromDisk;
  }

  listRuns(): RunRecord[] {
    const out: RunRecord[] = [];
    if (fs.existsSync(this.runsDir)) {
      for (const f of fs.readdirSync(this.runsDir)) {
        if (!f.endsWith(".json")) continue;
        try {
          out.push(JSON.parse(fs.readFileSync(path.join(this.runsDir, f), "utf8")) as RunRecord);
        } catch {
          // Skip corrupt/partial writes.
        }
      }
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return out;
  }

  getLatestRun(): RunRecord | null {
    const all = this.listRuns();
    return all[0] ?? null;
  }

  /** Persist a localized graph onto the run (used by the Express layer). */
  saveLocalized(runId: string, lang: string, graph: SimulationGraph): RunRecord | null {
    const run = this.getRun(runId);
    if (!run) return null;
    run.localizedGraphs[lang] = graph;
    run.updatedAt = new Date().toISOString();
    this.persist(run);
    return run;
  }

  private persist(run: RunRecord): void {
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.latestPath), { recursive: true });
    const json = JSON.stringify(run, null, 2);
    fs.writeFileSync(path.join(this.runsDir, `${run.id}.json`), json, "utf8");
    fs.writeFileSync(this.latestPath, json, "utf8");
  }

  private readFromDisk(runId: string): RunRecord | null {
    const p = path.join(this.runsDir, `${runId}.json`);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8")) as RunRecord;
    } catch {
      return null;
    }
  }

  private accrue(run: RunRecord, usage: TokenUsage, toolCallsCount: number, fromReplay: boolean, isSwarm: boolean): void {
    const cost = fromReplay ? 0 : costForUsage(usage);
    const m = run.metrics;
    m.runSpendUsd += cost;
    m.runToolCalls += toolCallsCount;
    m.totalInputTokens += usage.inputTokens;
    m.totalCachedTokens += usage.cachedTokens;
    m.totalUncachedInputTokens += usage.uncachedInputTokens;
    m.totalOutputTokens += usage.outputTokens;
    m.totalReasoningTokens += usage.reasoningTokens;
    if (isSwarm) {
      m.swarmSpendUsd += cost;
      m.swarmAgentCount += 1;
    }
  }

  private async execute(run: RunRecord): Promise<void> {
    const started = Date.now();
    const client = new EmberClient({ mode: run.input.mode });
    try {
      run.status = "running";
      run.currentStage = "extract";
      run.updatedAt = new Date().toISOString();
      this.persist(run);

      const rules = await this.extractRules(run, client);
      run.policyRuleSet = rules;
      this.persist(run);

      run.currentStage = "compile";
      run.updatedAt = new Date().toISOString();
      this.persist(run);

      const graph = await this.compileGraph(run, client);
      run.originalGraph = graph;
      run.validation.original = validateGraph(graph, rules);
      this.persist(run);

      run.currentStage = "swarm";
      run.updatedAt = new Date().toISOString();
      this.persist(run);

      await this.runSwarm(run, client);

      run.currentStage = "patch";
      run.updatedAt = new Date().toISOString();
      this.persist(run);

      await this.runPatcher(run, client);

      run.currentStage = "done";
      run.status = "completed";
      run.completedAt = new Date().toISOString();
      run.updatedAt = run.completedAt;
      this.finalizeMetrics(run, started);
      this.persist(run);
    } catch (err) {
      run.status = "failed";
      run.error = err instanceof Error ? err.message : String(err);
      run.updatedAt = new Date().toISOString();
      this.finalizeMetrics(run, started);
      this.persist(run);
      throw err;
    }
  }

  private finalizeMetrics(run: RunRecord, startedMs: number): void {
    const m = run.metrics;
    m.frontierEquivalentUsd =
      (m.totalCachedTokens / 1_000_000) * FRONTIER_PRICES.cached +
      (m.totalUncachedInputTokens / 1_000_000) * FRONTIER_PRICES.uncached +
      (m.totalOutputTokens / 1_000_000) * FRONTIER_PRICES.output;
    m.costSavingsMultiple = m.runSpendUsd > 0 ? m.frontierEquivalentUsd / m.runSpendUsd : 0;
    m.runCacheHitRatePct = m.totalInputTokens > 0 ? (m.totalCachedTokens / m.totalInputTokens) * 100 : 0;
    m.costPerSwarmAgentUsd = m.swarmAgentCount > 0 ? m.swarmSpendUsd / m.swarmAgentCount : 0;
    m.elapsedMs = Date.now() - startedMs;
  }

  /** Stage 1 — policy extraction (text/MD or base64 PDF file block). */
  private async extractRules(run: RunRecord, client: EmberClient): Promise<PolicyRuleSet> {
    const system =
      "You extract authoritative, testable rules from a compliance/HR document. " +
      "Preserve exceptions, safe harbors, severities, and source citations. " +
      "Keep each rule's summary and details concise (1–2 sentences each). " +
      "Emit NO prose preamble — call submit_policy_ruleset directly, exactly once, " +
      "with every distinct rule.";
    const isPdf = run.input.documentType === "pdf" || run.input.documentName?.endsWith(".pdf");
    const messages = isPdf
      ? [
          { role: "system" as const, content: system },
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "Extract every policy rule from this PDF. Call submit_policy_ruleset once." },
              {
                type: "file" as const,
                file: { filename: run.input.documentName ?? "policy.pdf", file_data: normalizePdfDataUrl(run.input.documentBase64 ?? "") },
              },
            ],
          },
        ]
      : [
          { role: "system" as const, content: system },
          {
            role: "user" as const,
            content: `Extract every policy rule from the document below. Call submit_policy_ruleset once.\n\n${run.input.documentText ?? ""}`,
          },
        ];
    const result = await client.chat({
      stage: "extract",
      messages,
      reasoningEffort: "low",
      maxTokens: MAX_TOKENS.pipeline,
      tools: [EXTRACT_TOOL],
    });
    this.accrue(run, result.usage, result.toolCalls.length, result.fromReplay, false);
    return asRuleset(requireToolCall(result, "submit_policy_ruleset"));
  }

  /** Stage 2 — compile 8–10 node simulation + up to 2 auto-repair loops. */
  private async compileGraph(run: RunRecord, client: EmberClient): Promise<SimulationGraph> {
    const rules = run.policyRuleSet!;
    const rulesJson = JSON.stringify(rules, null, 2);
    let lastErrors: string[] = [];
    let lastGraph: SimulationGraph | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const repair =
        attempt === 0
          ? "Compile the simulation now."
          : `Your previous graph failed validation:\n${lastErrors.join("\n")}\n` +
            (lastGraph ? `Previous graph: ${JSON.stringify(lastGraph)}\n` : "") +
            "Fix every listed error and resubmit the full corrected graph.";
      const result = await client.chat({
        stage: "compile",
        messages: [
          {
            role: "system" as const,
            content:
              "You compile policy rules into an 8–10 node playable branching training simulation. " +
              "Every non-ending node needs >= 2 choices; endings have no choices; every nextNodeId " +
              "must resolve; cite real rule IDs in ruleCitations/ruleCitationIds; " +
              "passingScore <= maxPossibleScore. Call submit_simulation_graph exactly once.",
          },
          {
            role: "user" as const,
            content: `POLICY RULES:\n${rulesJson}\n\n${repair}`,
          },
        ],
        reasoningEffort: "medium",
        maxTokens: MAX_TOKENS.compiler,
        tools: [COMPILE_TOOL],
      });
      this.accrue(run, result.usage, result.toolCalls.length, result.fromReplay, false);
      lastGraph = asGraph(requireToolCall(result, "submit_simulation_graph"));
      const validation = validateGraph(lastGraph, rules);
      if (validation.ok) return lastGraph;
      lastErrors = validation.checks.flatMap((c) => c.errors);
    }
    throw new EmberError(
      `Simulation compiler failed validation after 3 attempts: ${lastErrors.join(" | ")}`,
    );
  }

  /** Byte-identical swarm prefix: system + ruleset JSON + graph JSON. */
  private swarmPrefix(run: RunRecord, graph: SimulationGraph): string {
    return [
      "You are a synthetic learner QA-playtesting a compliance training simulation.",
      'Call submit_playtest_report exactly once. Pick choiceIds starting at the start node; the',
      "harness deterministically simulates your choices against the graph — never invent IDs.",
      "",
      "AUTHORITATIVE POLICY RULE SET:",
      JSON.stringify(run.policyRuleSet!, null, 2),
      "",
      "SIMULATION GRAPH:",
      JSON.stringify(graph, null, 2),
    ].join("\n");
  }

  private async swarmAgent(
    run: RunRecord,
    client: EmberClient,
    prefix: string,
    agent: SwarmAgentAssignment,
    graph: SimulationGraph,
    stage: string,
  ): Promise<SwarmAgentResult> {
    const result = await client.chat({
      stage,
      messages: buildSwarmMessages(prefix, personaSuffixFor(agent)),
      reasoningEffort: "minimal",
      maxTokens: MAX_TOKENS.swarm,
      tools: [REPORT_TOOL],
      prefix,
    });
    this.accrue(run, result.usage, result.toolCalls.length, result.fromReplay, true);
    const report = asReport(requireToolCall(result, "submit_playtest_report"));
    const sim = simulatePath(graph, report.choiceIds);
    return {
      agentIndex: agent.index,
      personaId: agent.personaId,
      personaName: agent.personaName,
      wave: agent.wave,
      choiceIds: report.choiceIds,
      nodePath: sim.nodePath,
      endingId: sim.endingId,
      score: sim.score,
      reachedEnding: sim.reachedEnding,
      invalidChoiceId: sim.invalidChoiceId,
      bugs: report.bugs,
      summary: report.summary,
      inputTokens: result.usage.inputTokens,
      cachedTokens: result.usage.cachedTokens,
      outputTokens: result.usage.outputTokens,
      toolCallsCount: result.toolCalls.length,
    };
  }

  /** Stage 3 — prefix-cached QA swarm (Agent #1 warms the KV cache). */
  private async runSwarm(run: RunRecord, client: EmberClient): Promise<void> {
    const agents = expandPersonas(run.input.swarmSize);
    const graph = run.originalGraph!;
    const prefix = this.swarmPrefix(run, graph);
    const results: SwarmAgentResult[] = [];

    // Agent #1 warms the shared prefix cache, then a 400ms beat before fan-out.
    // (The prefix is byte-identical; how much Meta's KV cache converts it is
    // provider-side — observed hits vary run to run, and parallel batches
    // keep wall-time down. Sequential repeats hit near 99%.)
    results.push(await this.swarmAgent(run, client, prefix, agents[0], graph, "swarm"));
    if (agents.length > 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
    }
    for (let i = 1; i < agents.length; i += 10) {
      const batch = agents.slice(i, i + 10);
      const batchResults = await Promise.all(
        batch.map((a) => this.swarmAgent(run, client, prefix, a, graph, "swarm")),
      );
      results.push(...batchResults);
    }

    const nodeVisits: Record<string, number> = {};
    const nodeBugCounts: Record<string, number> = {};
    const edgeChoiceCounts: Record<string, number> = {};
    for (const r of results) {
      for (const n of r.nodePath) nodeVisits[n] = (nodeVisits[n] ?? 0) + 1;
      for (const c of r.choiceIds) edgeChoiceCounts[c] = (edgeChoiceCounts[c] ?? 0) + 1;
      for (const b of r.bugs) {
        const key = b.nodeId ?? "(graph)";
        nodeBugCounts[key] = (nodeBugCounts[key] ?? 0) + 1;
      }
    }
    run.swarm = {
      agentCount: results.length,
      agents: results,
      nodeVisits,
      nodeBugCounts,
      edgeChoiceCounts,
    };
    this.persist(run);
  }

  /** Stage 4 — surgical auto-patcher + verification wave (up to 5 personas). */
  private async runPatcher(run: RunRecord, client: EmberClient): Promise<void> {
    const original = run.originalGraph!;
    const ranked = rankBugs((run.swarm?.agents ?? []).flatMap((a) => a.bugs.map((b) => ({ ...b, agentIndex: a.agentIndex }))));
    const result = await client.chat({
      stage: "patch",
      messages: [
        {
          role: "system" as const,
          content:
            "You surgically patch a training simulation from ranked playtest defects. " +
            "Preserve the graph structure; change only what fixes a ranked defect. " +
            "Call apply_simulation_patches exactly once with the full patchedGraph and patchesApplied.",
        },
        {
          role: "user" as const,
          content:
            `ORIGINAL GRAPH:\n${JSON.stringify(original, null, 2)}\n\n` +
            `RANKED DEFECTS (top ${Math.min(ranked.length, 25)}):\n${JSON.stringify(ranked.slice(0, 25), null, 2)}`,
        },
      ],
      reasoningEffort: "low",
      maxTokens: MAX_TOKENS.compiler,
      tools: [PATCH_TOOL],
    });
    this.accrue(run, result.usage, result.toolCalls.length, result.fromReplay, false);
    const args = requireToolCall(result, "apply_simulation_patches");
    const patched = asGraph(args, "patchedGraph");
    run.validation.patched = validateGraph(patched, run.policyRuleSet!);
    const patchesRaw = Array.isArray(args.patchesApplied) ? args.patchesApplied : [];

    if (run.validation.patched.ok) {
      run.patchedGraph = patched;
      run.patchesApplied = patchesRaw.map((p) => {
        const o = (p ?? {}) as Record<string, unknown>;
        const kind = o.kind === "choice" || o.kind === "graph" ? o.kind : "node";
        return {
          nodeId: typeof o.nodeId === "string" ? o.nodeId : "",
          choiceId: typeof o.choiceId === "string" ? o.choiceId : undefined,
          kind: kind as import("./types.js").Patch["kind"],
          summary: typeof o.summary === "string" ? o.summary : "",
          before: typeof o.before === "string" ? o.before : undefined,
          after: typeof o.after === "string" ? o.after : undefined,
        };
      });
    } else {
      run.patchedGraph = original;
      run.patchesApplied = [];
      run.error = run.error ?? "Patched graph failed validation; kept original graph as final.";
    }
    this.persist(run);

    // Re-test up to 5 flagged personas against the patched graph.
    const flagged = [...(run.swarm?.agents ?? [])]
      .filter((a) => a.bugs.length > 0)
      .sort((a, b) => b.bugs.length - a.bugs.length)
      .slice(0, 5);
    if (flagged.length > 0) {
      const verifyPrefix = this.swarmPrefix(run, run.patchedGraph!);
      const assignments = expandPersonas(run.input.swarmSize);
      const verification: SwarmAgentResult[] = [];
      for (const f of flagged) {
        verification.push(
          await this.swarmAgent(run, client, verifyPrefix, assignments[f.agentIndex - 1], run.patchedGraph!, "swarm-verify"),
        );
      }
      run.verification = verification;
      this.persist(run);
    }
  }
}

/** Deduplicate and rank defects: severity first, then report frequency. */
export function rankBugs(
  bugs: (PlaytestBug & { agentIndex?: number })[],
): (PlaytestBug & { count: number })[] {
  const weight = { critical: 3, major: 2, minor: 1 } as const;
  const groups = new Map<string, PlaytestBug & { count: number; _weight: number }>();
  for (const b of bugs) {
    const key = [b.nodeId ?? "(graph)", b.choiceId ?? "", b.category, b.title.toLowerCase()].join("|");
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      existing._weight = Math.max(existing._weight, weight[b.severity]);
    } else {
      groups.set(key, { ...b, count: 1, _weight: weight[b.severity] });
    }
  }
  return [...groups.values()]
    .sort((a, b) => b._weight - a._weight || b.count - a.count)
    .map(({ _weight: _ignored, ...rest }) => rest);
}

/** Shared singleton for the server process. */
export const pipelineManager = new SimForgePipelineManager();
