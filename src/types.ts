// Client-side mirrors of the server RunRecord shape (kept local so the
// browser bundle never imports Node server code at runtime).

export interface PolicyRule {
  id: string;
  title: string;
  summary: string;
  details?: string;
  exceptions?: string[];
  severity?: "critical" | "major" | "minor";
  sourceCitation?: string;
}

export interface PolicyRuleSet {
  rules: PolicyRule[];
  documentTitle?: string;
}

export interface SimChoice {
  id: string;
  label: string;
  nextNodeId: string;
  scoreDelta?: number;
  isCorrect?: boolean;
  feedback?: string;
  ruleCitationIds?: string[];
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
  status: "queued" | "running" | "completed" | "failed";
  currentStage: "queued" | "extract" | "compile" | "swarm" | "patch" | "done";
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  error?: string;
  input: {
    documentText?: string;
    documentBase64?: string;
    documentName?: string;
    documentType?: "pdf" | "md" | "txt";
    swarmSize: number;
    mode?: "live" | "record" | "replay";
  };
  policyRuleSet?: PolicyRuleSet;
  originalGraph?: SimulationGraph;
  patchedGraph?: SimulationGraph;
  patchesApplied: Patch[];
  validation?: {
    original?: { ok: boolean; checks: { name: string; ok: boolean; errors: string[] }[] };
    patched?: { ok: boolean; checks: { name: string; ok: boolean; errors: string[] }[] };
  };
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

export interface TraceSummary {
  totalCalls: number;
  liveSpendUsd: number;
  replaySpendUsd: number;
  cacheHitRatePct: number;
  totalInput: number;
  totalCached: number;
  totalOutput: number;
  totalReasoning: number;
  toolCalls: number;
  byMode: Record<string, number>;
  byTier: Record<string, number>;
  capUsd: number;
  remainingUsd: number;
  tracePath: string;
}
