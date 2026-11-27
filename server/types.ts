/**
 * Shared domain types for SimForge (Step 2+ build on these).
 * Step 1: types + Ember budget client. Keep these stable — validator,
 * pipeline, localizer, and exporter all consume them.
 */

// ---------------------------------------------------------------------------
// Meta Muse Ember API
// ---------------------------------------------------------------------------

export const EMBER_MODEL = "muse-ember-1.0" as const;
export const EMBER_BASE_URL = "https://api.meta.ai/v1" as const;

/** Reasoning tiers the app allows. Always send `reasoning_effort` explicitly —
 *  Meta defaults `muse-ember-1.0` to "max" when it is omitted. */
export type ReasoningEffort = "minimal" | "low" | "medium";

/** live  = call API + log trace
 *  record= call API + log trace + write replay fixture
 *  replay= replay fixtures only, $0.00, no API key needed */
export type EmberMode = "live" | "record" | "replay";

/** The ONLY tool_choice the Meta API accepts in this app. */
export const TOOL_CHOICE_AUTO = "auto" as const;

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface TextPart {
  type: "text";
  text: string;
}

/** Native multimodal PDF block (Stage 1 policy extraction). */
export interface FilePart {
  type: "file";
  file: { filename: string; file_data: string }; // base64 data URL or id
}

export type ContentPart = TextPart | FilePart;

export type ChatMessage = {
  role: ChatRole;
  content: string | ContentPart[];
  /** tool_call_id for role:"tool" messages */
  tool_call_id?: string;
  name?: string;
};

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  cachedTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  latencyMs: number;
  fromReplay: boolean;
  traceId: string;
}

/** One row in traces/ember_trace.jsonl — the submission proof for every call. */
export interface TraceRecord {
  id: string;
  timestamp: string;
  mode: EmberMode;
  stage: string;
  model: typeof EMBER_MODEL;
  messages: ChatMessage[];
  /** Full model output: text content plus any tool calls. */
  response: { content: string; toolCalls: ToolCall[] };
  inputTokens: number;
  cachedTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Reasoning tier used for this call (== reasoning_effort). */
  tier: ReasoningEffort;
  costUsd: number;
  cumulativeLiveSpendUsd: number;
  latencyMs: number;
  toolCallsCount: number;
  /** Present when the prompt used a shared prefix (swarm cache diagnostics). */
  prefixHash?: string;
  fromReplay: boolean;
}

// ---------------------------------------------------------------------------
// Policy + Simulation domain model (Steps 2–3 consume these)
// ---------------------------------------------------------------------------

export type Severity = "critical" | "major" | "minor";

export interface PolicyRule {
  id: string;
  title: string;
  summary: string;
  details?: string;
  exceptions?: string[];
  severity?: Severity;
  sourceCitation?: string;
}

export interface PolicyRuleSet {
  rules: PolicyRule[];
  documentTitle?: string;
  sourceExcerpt?: string;
}

export interface SimChoice {
  id: string;
  label: string;
  nextNodeId: string;
  scoreDelta?: number;
  isCorrect?: boolean;
  feedback?: string;
  /** ruleIds this choice tests (checked against PolicyRuleSet by validator). */
  ruleCitationIds?: string[];
  /** localized learner copy (choice.id matched by localizer: lang -> copy) */
  localized?: Record<string, { label?: string; feedback?: string }>;
}

export interface SimNode {
  id: string;
  title: string;
  body: string;
  choices: SimChoice[];
  ruleCitations?: string[];
  isEnding?: boolean;
  endingResult?: string;
  /** localized learner copy (node.id / choice.id matched by localizer) */
  localized?: Record<string, { title?: string; body?: string }>;
}

export interface SimulationGraph {
  id: string;
  title: string;
  startNodeId: string;
  nodes: SimNode[];
  passingScore: number;
  maxPossibleScore: number;
}

export interface Patch {
  nodeId: string;
  choiceId?: string;
  kind: "node" | "choice" | "graph";
  summary: string;
  before?: string;
  after?: string;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class EmberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Local spend circuit-breaker: cumulative live spend reached the cap. */
export class BudgetExceededError extends EmberError {}

/** Estimated input tokens exceeded the 190K block threshold. */
export class PromptTooLargeError extends EmberError {}

/** Replay mode with no fixture for the request hash. */
export class ReplayMissError extends EmberError {}

/** Caller tried to use a tool_choice other than "auto". */
export class ToolChoiceError extends EmberError {}
