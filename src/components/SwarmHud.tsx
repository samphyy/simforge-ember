import { useMemo, useState } from "react";
import { Activity, Download } from "lucide-react";
import type { RunRecord, SwarmAgentResult, TraceSummary } from "../types";

interface Props {
  run: RunRecord | null;
  summary: TraceSummary | null;
  onExportTrace: () => void;
  exportingTrace: boolean;
}

function usd(n: number): string {
  return `$${n.toFixed(4)} USD`;
}

export default function SwarmHud(props: Props): React.JSX.Element {
  const { run, summary } = props;
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  const agents = run?.swarm?.agents ?? [];
  const selected: SwarmAgentResult | undefined = useMemo(
    () => agents.find((a) => a.agentIndex === selectedIndex),
    [agents, selectedIndex],
  );

  const m = run?.metrics;
  const cumulative = summary?.liveSpendUsd ?? m?.runSpendUsd ?? 0;
  const cap = summary?.capUsd ?? 6;
  const capPct = cap > 0 ? Math.min(100, (cumulative / cap) * 100) : 0;
  const maxPct = Math.min(100, (cumulative / 10) * 100);

  const verif = run?.verification ?? [];
  const origByIndex = new Map((run?.swarm?.agents ?? []).map((a) => [a.agentIndex, a]));

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto">
      <div className="rounded border border-obsidian-700 bg-obsidian-900 p-3">
        <p className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-ember-400">
          <Activity className="h-4 w-4" /> Penny Counter
        </p>
        <div className="mt-2 grid grid-cols-2 gap-2 text-sm">
          <div>
            <p className="text-xs text-slate-500">This Run Spend</p>
            <p className="font-bold text-slate-100">{m ? usd(m.runSpendUsd) : "—"}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Frontier Equivalent</p>
            <p className="font-bold text-slate-100">{m ? usd(m.frontierEquivalentUsd) : "—"}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Cheaper</p>
            <p className={`font-bold ${m && m.costSavingsMultiple > 0 ? "text-emerald-400" : "text-slate-500"}`}>
              {m && m.costSavingsMultiple > 0 ? `${m.costSavingsMultiple.toFixed(1)}x` : "—"}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Cost / Agent</p>
            <p className="font-bold text-slate-100">{m ? usd(m.costPerSwarmAgentUsd) : "—"}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">KV Cache Hit</p>
            <p className="font-bold text-slate-100">{m ? `${m.runCacheHitRatePct.toFixed(1)}%` : "—"}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Tool Calls</p>
            <p className="font-bold text-slate-100">{m ? String(m.runToolCalls) : "—"}</p>
          </div>
        </div>
      </div>

      <div className="rounded border border-obsidian-700 bg-obsidian-900 p-3">
        <p className="text-xs font-semibold uppercase tracking-wide text-ember-400">Hackathon Cap</p>
        <div className="mt-2 h-2 overflow-hidden rounded bg-obsidian-700">
          <div className="h-full bg-ember-500" style={{ width: `${capPct}%` }} />
        </div>
        <p className="mt-1 text-xs text-slate-400">
          {usd(cumulative)} / ${cap.toFixed(2)} cap / $10.00 max
        </p>
        <div className="mt-1 h-1 overflow-hidden rounded bg-obsidian-700">
          <div className="h-full bg-ember-400 opacity-60" style={{ width: `${maxPct}%` }} />
        </div>
      </div>

      <div className="rounded border border-obsidian-700 bg-obsidian-900 p-3">
        <p className="text-xs font-semibold uppercase tracking-wide text-ember-400">
          Swarm Matrix ({agents.length})
        </p>
        {agents.length === 0 ? (
          <p className="mt-2 text-xs text-slate-500">No swarm data yet.</p>
        ) : (
          <>
            <div className="mt-2 grid grid-cols-10 gap-1">
              {agents.map((a) => {
                const hasBugs = a.bugs.length > 0;
                const isSel = a.agentIndex === selectedIndex;
                return (
                  <button
                    key={a.agentIndex}
                    title={`Agent #${a.agentIndex} — ${a.personaName}`}
                    className={`h-6 rounded text-[10px] font-bold ${
                      isSel ? "ring-2 ring-white" : ""
                    } ${hasBugs ? "bg-rose-500/80 text-white" : "bg-emerald-500/40 text-emerald-200"}`}
                    onClick={() => setSelectedIndex(isSel ? null : a.agentIndex)}
                  >
                    {a.agentIndex}
                  </button>
                );
              })}
            </div>
            <div className="mt-1 flex gap-3 text-[10px] text-slate-500">
              <span>
                <span className="text-rose-400">■</span> found defects
              </span>
              <span>
                <span className="text-emerald-400">■</span> clean run
              </span>
            </div>
            {selected && (
              <div className="mt-2 rounded bg-obsidian-800 p-2 text-xs">
                <p className="font-semibold text-slate-100">
                  Agent #{selected.agentIndex} — {selected.personaName} (wave {selected.wave + 1})
                </p>
                <p className="mt-1 text-slate-400">
                  Path: {selected.nodePath.join(" → ") || "—"} · Score {selected.score} · Ending{" "}
                  {selected.endingId ?? "—"} · Cached {selected.cachedTokens} / Input{" "}
                  {selected.inputTokens} tokens
                </p>
                {selected.bugs.length > 0 ? (
                  <ul className="mt-1 list-disc pl-5 text-slate-300">
                    {selected.bugs.map((b, i) => (
                      <li key={i}>
                        [{b.severity}] {b.title} — {b.description}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 text-emerald-400">No defects reported.</p>
                )}
                {selected.summary && <p className="mt-1 italic text-slate-500">{selected.summary}</p>}
              </div>
            )}
          </>
        )}
      </div>

      <div className="rounded border border-obsidian-700 bg-obsidian-900 p-3">
        <p className="text-xs font-semibold uppercase tracking-wide text-ember-400">
          Before / After Verification
        </p>
        {verif.length === 0 ? (
          <p className="mt-2 text-xs text-slate-500">No verification wave yet.</p>
        ) : (
          <table className="mt-2 w-full text-xs text-slate-300">
            <thead>
              <tr className="text-slate-500">
                <th className="text-left">Persona</th>
                <th className="text-right">Before</th>
                <th className="text-right">After</th>
                <th className="text-right">Bugs</th>
              </tr>
            </thead>
            <tbody>
              {verif.map((v) => {
                const before = origByIndex.get(v.agentIndex);
                return (
                  <tr key={v.agentIndex}>
                    <td>
                      {v.personaName} <span className="text-slate-500">#{v.agentIndex}</span>
                    </td>
                    <td className="text-right">{before ? before.score : "—"}</td>
                    <td className="text-right text-emerald-400">{v.score}</td>
                    <td className="text-right">{v.bugs.length}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <button
        className="flex items-center justify-center gap-1 rounded bg-ember-600 px-3 py-2 text-xs text-white disabled:opacity-50"
        onClick={props.onExportTrace}
        disabled={props.exportingTrace}
      >
        <Download className="h-4 w-4" />
        {props.exportingTrace ? "Exporting…" : "Export ember_trace.jsonl"}
      </button>
      {summary && (
        <p className="text-[10px] text-slate-500">
          Trace: {summary.totalCalls} calls · {summary.totalInput.toLocaleString()} in ·{" "}
          {summary.totalCached.toLocaleString()} cached · {summary.totalOutput.toLocaleString()} out
        </p>
      )}
    </div>
  );
}
