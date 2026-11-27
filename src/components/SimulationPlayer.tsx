import { useEffect, useState } from "react";
import { Download, FileText, Languages, RotateCcw } from "lucide-react";
import { downloadBlob } from "../api";
import type { PolicyRuleSet, SimNode, SimulationGraph } from "../types";

export const LANGS = ["es", "km", "fr", "vi", "zh"] as const;
export type UiLang = "en" | (typeof LANGS)[number];

interface Props {
  graph: SimulationGraph;
  ruleSet?: PolicyRuleSet;
  lang: UiLang;
  onSelectLang: (lang: UiLang) => void;
  localizing: boolean;
  localizedLangs: string[];
  localizeCosts: Record<string, number>;
  graphVariant: "original" | "patched";
  onVariantChange: (v: "original" | "patched") => void;
  canShowPatched: boolean;
  onExportHtml: () => Promise<Blob>;
  exporting: boolean;
}

function nodeText(node: SimNode, lang: UiLang): { title: string; body: string } {
  if (lang !== "en") {
    const loc = node.localized?.[lang];
    if (loc) return { title: loc.title ?? node.title, body: loc.body ?? node.body };
  }
  return { title: node.title, body: node.body };
}

export default function SimulationPlayer(props: Props): React.JSX.Element {
  const { graph, ruleSet, lang } = props;
  const [cur, setCur] = useState(graph.startNodeId);
  const [score, setScore] = useState(0);
  const [lastFeedback, setLastFeedback] = useState<string | null>(null);
  const [openRuleId, setOpenRuleId] = useState<string | null>(null);

  useEffect(() => {
    setCur(graph.startNodeId);
    setScore(0);
    setLastFeedback(null);
    setOpenRuleId(null);
  }, [graph]);

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const node = nodeById.get(cur) ?? graph.nodes[0];
  if (!node) {
    return <div className="p-6 text-slate-400">No playable nodes.</div>;
  }
  const text = nodeText(node, lang);
  const rulesById = new Map((ruleSet?.rules ?? []).map((r) => [r.id, r]));
  const citations = node.ruleCitations ?? [];
  const openRule = openRuleId ? rulesById.get(openRuleId) : undefined;
  const passed = score >= graph.passingScore;

  function choose(choiceId: string): void {
    const choice = node.choices.find((c) => c.id === choiceId);
    if (!choice) return;
    const delta = choice.scoreDelta ?? (choice.isCorrect ? 1 : 0);
    setScore((s) => s + delta);
    let fb = choice.feedback ?? null;
    if (lang !== "en") {
      const loc = choice.localized?.[lang];
      if (loc?.feedback) fb = loc.feedback;
    }
    setLastFeedback(fb);
    if (nodeById.has(choice.nextNodeId)) setCur(choice.nextNodeId);
  }

  return (
    <div className="flex h-full flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-md border border-obsidian-700 p-1">
          <button
            className={`rounded px-3 py-1 text-xs ${props.graphVariant === "original" ? "bg-ember-600 text-white" : "text-slate-300"}`}
            onClick={() => props.onVariantChange("original")}
          >
            Original Draft
          </button>
          <button
            className={`rounded px-3 py-1 text-xs ${props.graphVariant === "patched" ? "bg-ember-600 text-white" : "text-slate-300"}`}
            onClick={() => props.canShowPatched && props.onVariantChange("patched")}
            disabled={!props.canShowPatched}
          >
            QA-Patched
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1 rounded-md border border-obsidian-700 p-1">
          <Languages className="ml-1 h-4 w-4 text-ember-400" />
          <button
            className={`rounded px-2 py-1 text-xs ${lang === "en" ? "bg-ember-600 text-white" : "text-slate-300"}`}
            onClick={() => props.onSelectLang("en")}
          >
            EN
          </button>
          {LANGS.map((l) => {
            const cost = props.localizeCosts[l];
            const showCost = lang === l && typeof cost === "number";
            return (
              <button
                key={l}
                className={`rounded px-2 py-1 text-xs uppercase ${
                  lang === l ? "bg-ember-600 text-white" : "text-slate-300"
                }`}
                onClick={() => props.onSelectLang(l)}
                disabled={props.localizing}
              >
                {l}
                {props.localizedLangs.includes(l) ? " ✓" : ""}
                {showCost ? ` · $${cost.toFixed(3)}` : ""}
              </button>
            );
          })}
          {props.localizing && <span className="px-2 text-xs text-ember-400">Translating…</span>}
        </div>
        <button
          className="ml-auto flex items-center gap-1 rounded bg-ember-600 px-3 py-1.5 text-xs text-white disabled:opacity-50"
          onClick={() => {
            void props
              .onExportHtml()
              .then((blob) =>
                downloadBlob(blob, `simforge-${graph.id}${lang !== "en" ? `-${lang}` : ""}.html`),
              );
          }}
          disabled={props.exporting}
        >
          <Download className="h-4 w-4" />
          {props.exporting ? "Exporting…" : "Export LMS HTML"}
        </button>
      </div>

      <div className="flex-1 overflow-auto rounded-lg border border-obsidian-700 bg-obsidian-900 p-5">
        <div className="mb-2 flex items-center justify-between text-xs text-slate-400">
          <span>
            Score <span className="font-bold text-ember-400">{score}</span> / {graph.maxPossibleScore} ·
            Passing: {graph.passingScore}
          </span>
          <button
            className="flex items-center gap-1 rounded border border-obsidian-700 px-2 py-1 text-slate-300"
            onClick={() => {
              setCur(graph.startNodeId);
              setScore(0);
              setLastFeedback(null);
            }}
          >
            <RotateCcw className="h-3 w-3" /> Restart
          </button>
        </div>
        <h2 className="text-lg font-semibold text-slate-100">{text.title}</h2>
        <p className="mt-2 whitespace-pre-wrap text-sm text-slate-300">{text.body}</p>

        {lastFeedback && (
          <div className="mt-3 rounded border-l-4 border-ember-500 bg-obsidian-800 p-3 text-sm text-slate-200">
            {lastFeedback}
          </div>
        )}

        {node.isEnding ? (
          <div className="mt-4 rounded bg-obsidian-800 p-4">
            <p className="text-sm text-slate-200">
              {node.endingResult ?? (passed ? "Passed the simulation." : "Did not pass — try again.")}
            </p>
            <p className="mt-1 text-sm">
              Final score: <b className="text-ember-400">{score}</b> / {graph.maxPossibleScore}{" "}
              {passed ? "(Passed)" : "(Not passed)"}
            </p>
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {node.choices.map((c) => {
              const label =
                lang !== "en" && c.localized?.[lang]?.label ? c.localized[lang].label! : c.label;
              return (
                <button
                  key={c.id}
                  className="rounded border border-obsidian-700 bg-obsidian-800 px-4 py-2 text-left text-sm text-slate-100 hover:border-ember-500"
                  onClick={() => choose(c.id)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}

        {citations.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-1">
            <span className="text-xs text-slate-400">Policy citations:</span>
            {citations.map((id) => (
              <button
                key={id}
                className="flex items-center gap-1 rounded bg-obsidian-700 px-2 py-0.5 text-xs text-ember-400"
                onClick={() => setOpenRuleId(openRuleId === id ? null : id)}
              >
                <FileText className="h-3 w-3" /> {id}
              </button>
            ))}
          </div>
        )}
        {openRule && (
          <div className="mt-2 rounded border border-obsidian-700 bg-obsidian-800 p-3 text-sm">
            <p className="font-semibold text-slate-100">
              {openRule.id} — {openRule.title}
            </p>
            <p className="mt-1 text-slate-300">{openRule.summary}</p>
            {openRule.details && <p className="mt-1 text-slate-400">{openRule.details}</p>}
            {openRule.exceptions && openRule.exceptions.length > 0 && (
              <ul className="mt-1 list-disc pl-5 text-slate-400">
                {openRule.exceptions.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
