/**
 * On-demand localization (es, km, fr, vi, zh). Translates learner-facing copy
 * into a deep clone of the source graph, matched by node.id / choice.id, then
 * re-validates so structure can never be broken by translation.
 */
import OpenAI from "openai";
import { EmberClient, MAX_TOKENS, costForUsage } from "./emberClient.js";
import type { PolicyRuleSet, SimulationGraph } from "./types.js";
import { EmberError } from "./types.js";
import { validateGraph, type ValidationResult } from "./validator.js";

export const SUPPORTED_LANGS = ["es", "km", "fr", "vi", "zh"] as const;
export type SupportedLang = (typeof SUPPORTED_LANGS)[number];

export const LANG_NAMES: Record<SupportedLang, string> = {
  es: "Spanish",
  km: "Khmer",
  fr: "French",
  vi: "Vietnamese",
  zh: "Mandarin",
};

function fnTool(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
): OpenAI.Chat.Completions.ChatCompletionTool {
  return { type: "function", function: { name, description, parameters } };
}

const LOCALIZE_TOOL = fnTool(
  "submit_localization",
  "Submit translated learner-facing copy for every node and choice in the simulation.",
  {
    type: "object",
    properties: {
      nodeTranslations: {
        type: "array",
        items: {
          type: "object",
          properties: {
            nodeId: { type: "string" },
            title: { type: "string" },
            body: { type: "string" },
          },
          required: ["nodeId", "title", "body"],
        },
      },
      choiceTranslations: {
        type: "array",
        items: {
          type: "object",
          properties: {
            choiceId: { type: "string" },
            label: { type: "string" },
            feedback: { type: "string" },
          },
          required: ["choiceId", "label"],
        },
      },
    },
    required: ["nodeTranslations", "choiceTranslations"],
  },
);

function cloneGraph(graph: SimulationGraph): SimulationGraph {
  return JSON.parse(JSON.stringify(graph)) as SimulationGraph;
}

export interface LocalizeResult {
  lang: SupportedLang;
  graph: SimulationGraph;
  validation: ValidationResult;
  /** Cost of the localization call (0 in replay mode). */
  costUsd: number;
}

/**
 * Translate `source` into `lang` and return a NEW graph carrying
 * `localized[lang]` copy on every node/choice. The source is never mutated.
 */
export async function localizeGraph(
  source: SimulationGraph,
  policyRuleSet: PolicyRuleSet,
  lang: SupportedLang,
  client: EmberClient,
): Promise<LocalizeResult> {
  if (!(SUPPORTED_LANGS as readonly string[]).includes(lang)) {
    throw new EmberError(`Unsupported language "${lang}". Supported: ${SUPPORTED_LANGS.join(", ")}.`);
  }
  const catalog = source.nodes.map((n) => ({
    nodeId: n.id,
    title: n.title,
    body: n.body,
    choices: n.choices.map((c) => ({ choiceId: c.id, label: c.label, feedback: c.feedback ?? "" })),
  }));

  const result = await client.chat({
    stage: "localize",
    messages: [
      {
        role: "system" as const,
        content:
          `You translate learner-facing training copy into ${LANG_NAMES[lang]} (${lang}). ` +
          "Keep meaning, rule references, and safety warnings exact. Use plain, accessible " +
          `language appropriate for workplace training. Call submit_localization exactly once ` +
          "with ONE entry per nodeId and ONE entry per choiceId from the catalog — never invent ids.",
      },
      {
        role: "user" as const,
        content: `Translate this simulation catalog into ${lang}:\n${JSON.stringify(catalog, null, 2)}`,
      },
    ],
    reasoningEffort: "low",
    maxTokens: MAX_TOKENS.compiler,
    tools: [LOCALIZE_TOOL],
  });

  const call = result.toolCalls.find((t) => t.name === "submit_localization");
  if (!call) {
    throw new EmberError(`Localizer did not call submit_localization. Content: ${result.content.slice(0, 200)}`);
  }
  const nodeT = Array.isArray(call.arguments.nodeTranslations) ? (call.arguments.nodeTranslations as unknown[]) : [];
  const choiceT = Array.isArray(call.arguments.choiceTranslations) ? (call.arguments.choiceTranslations as unknown[]) : [];

  const cloned = cloneGraph(source);
  const nodeById = new Map(cloned.nodes.map((n) => [n.id, n]));
  for (const entry of nodeT) {
    const o = (entry ?? {}) as Record<string, unknown>;
    if (typeof o.nodeId !== "string") continue;
    const node = nodeById.get(o.nodeId);
    if (!node) continue; // Unknown ids are ignored — structure stays intact.
    node.localized = {
      ...(node.localized ?? {}),
      [lang]: {
        title: typeof o.title === "string" ? o.title : undefined,
        body: typeof o.body === "string" ? o.body : undefined,
      },
    };
  }
  const choiceById = new Map<string, SimulationGraph["nodes"][number]["choices"][number]>();
  for (const n of cloned.nodes) for (const c of n.choices) choiceById.set(c.id, c);
  for (const entry of choiceT) {
    const o = (entry ?? {}) as Record<string, unknown>;
    if (typeof o.choiceId !== "string") continue;
    const choice = choiceById.get(o.choiceId);
    if (!choice) continue;
    choice.localized = {
      ...(choice.localized ?? {}),
      [lang]: {
        label: typeof o.label === "string" ? o.label : undefined,
        feedback: typeof o.feedback === "string" ? o.feedback : undefined,
      },
    };
  }

  const validation = validateGraph(cloned, policyRuleSet);
  if (!validation.ok) {
    throw new EmberError(
      `Localized graph failed validation: ${validation.checks.flatMap((c) => c.errors).join(" | ")}`,
    );
  }
  return {
    lang,
    graph: cloned,
    validation,
    costUsd: result.fromReplay ? 0 : costForUsage(result.usage),
  };
}
