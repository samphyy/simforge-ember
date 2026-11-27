import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  FileText,
  Loader2,
  Play,
  Upload,
  XCircle,
} from "lucide-react";
import SimulationPlayer, { type UiLang } from "./components/SimulationPlayer";
import FlowGraphView from "./components/FlowGraphView";
import SwarmHud from "./components/SwarmHud";
import {
  downloadBlob,
  exportHtmlBlob,
  exportTraceBlob,
  fetchLatestRun,
  fetchRun,
  fetchSamplePolicy,
  fetchTraceSummary,
  localizeRun,
  startRun,
} from "./api";
import type { RunRecord, TraceSummary } from "./types";

type Tab = "play" | "heatmap" | "diffs" | "rules";
type GraphVariant = "original" | "patched";

const STAGES = [
  { key: "extract", label: "1 Extract" },
  { key: "compile", label: "2 Compile" },
  { key: "swarm", label: "3 Swarm" },
  { key: "patch", label: "4 Patch+Verify" },
] as const;

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ""));
    r.onerror = reject;
    r.readAsText(file);
  });
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result ?? "");
      resolve(s.includes(",") ? s.split(",")[1] : s);
    };
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

export default function App(): React.JSX.Element {
  const [docText, setDocText] = useState("");
  const [docName, setDocName] = useState("");
  const [docType, setDocType] = useState<"pdf" | "md" | "txt">("txt");
  const [docBase64, setDocBase64] = useState<string | undefined>(undefined);
  const [swarmSize, setSwarmSize] = useState(25);
  const [mode, setMode] = useState<"live" | "replay">("live");
  const [run, setRun] = useState<RunRecord | null>(null);
  const [summary, setSummary] = useState<TraceSummary | null>(null);
  const [tab, setTab] = useState<Tab>("play");
  const [variant, setVariant] = useState<GraphVariant>("patched");
  const [lang, setLang] = useState<UiLang>("en");
  const [localizing, setLocalizing] = useState(false);
  const [localizeCosts, setLocalizeCosts] = useState<Record<string, number>>({});
  const [exporting, setExporting] = useState(false);
  const [exportingTrace, setExportingTrace] = useState(false);
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<number | undefined>(undefined);

  const refreshSummary = useCallback(() => {
    fetchTraceSummary()
      .then(setSummary)
      .catch(() => {
        // Summary is best-effort; run polling is the source of truth.
      });
  }, []);

  useEffect(() => {
    refreshSummary();
    fetchLatestRun()
      .then((latest) => {
        if (latest) setRun(latest);
      })
      .catch(() => {
        // No latest run yet.
      });
  }, [refreshSummary]);

  useEffect(() => {
    return () => {
      if (pollRef.current !== undefined) window.clearInterval(pollRef.current);
    };
  }, []);

  function startPolling(runId: string): void {
    if (pollRef.current !== undefined) window.clearInterval(pollRef.current);
    pollRef.current = window.setInterval(() => {
      fetchRun(runId)
        .then((fresh) => {
          setRun(fresh);
          refreshSummary();
          if (fresh.status === "completed" || fresh.status === "failed") {
            if (pollRef.current !== undefined) window.clearInterval(pollRef.current);
          }
        })
        .catch(() => {
          // Transient poll errors are ignored while the run progresses.
        });
    }, 1500);
  }

  async function handleLaunch(): Promise<void> {
    setError(null);
    try {
      const payload =
        docType === "pdf"
          ? { documentBase64: docBase64 ?? "", documentName: docName || undefined, documentType: "pdf" as const, swarmSize, mode }
          : { documentText: docText, documentName: docName || undefined, documentType: docType, swarmSize, mode };
      const { run: fresh } = await startRun(payload);
      setRun(fresh);
      setTab("play");
      setLang("en");
      setVariant("patched");
      startPolling(fresh.id);
      refreshSummary();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleLoadSample(): Promise<void> {
    setError(null);
    try {
      const sample = await fetchSamplePolicy();
      setDocText(sample.content);
      setDocName(sample.name);
      setDocType("md");
      setDocBase64(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleFile(file: File | undefined): Promise<void> {
    if (!file) return;
    setError(null);
    const lower = file.name.toLowerCase();
    const type: "pdf" | "md" | "txt" = lower.endsWith(".pdf") ? "pdf" : lower.endsWith(".md") ? "md" : "txt";
    setDocName(file.name);
    setDocType(type);
    try {
      if (type === "pdf") {
        setDocBase64(await readFileAsBase64(file));
        setDocText("");
      } else {
        setDocText(await readFileAsText(file));
        setDocBase64(undefined);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSelectLang(next: UiLang): Promise<void> {
    if (!run || next === "en") {
      setLang(next);
      return;
    }
    if (run.localizedGraphs[next]) {
      setLang(next);
      return;
    }
    setLocalizing(true);
    setError(null);
    try {
      const result = await localizeRun(run.id, next);
      setRun(result.run);
      setLang(next);
      setLocalizeCosts((prev) => {
        const c = result.costUsd;
        return typeof c === "number" && c >= 0 ? { ...prev, [next]: c } : prev;
      });
      refreshSummary();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLocalizing(false);
    }
  }

  function displayGraph(): RunRecord["patchedGraph"] | undefined {
    if (!run) return undefined;
    if (lang !== "en" && run.localizedGraphs[lang]) return run.localizedGraphs[lang];
    return variant === "patched" && run.patchedGraph ? run.patchedGraph : run.originalGraph;
  }

  const graph = displayGraph();
  const localizedLangs = run ? Object.keys(run.localizedGraphs) : [];
  const stageIdx = (key: string): number => {
    const order = ["queued", "extract", "compile", "swarm", "patch", "done"];
    const cur = order.indexOf(run?.currentStage ?? "queued");
    const mine = order.indexOf(key) - 1;
    if (!run || run.status === "queued") return -1;
    if (run.status === "failed") {
      // The stage that was running when the run failed is the red-X stage;
      // strictly earlier stages are done, later ones are still pending.
      // (Compare against the step index directly — the old cur-vs-mine
      // comparison marked the failing step green and the next one red.)
      const keys = ["extract", "compile", "swarm", "patch"];
      const curPos = keys.indexOf(run.currentStage);
      const myPos = keys.indexOf(key);
      if (curPos < 0) return 0;
      if (myPos < curPos) return 2;
      if (myPos === curPos) return 3;
      return 0;
    }
    if (run.status === "completed") return 2;
    if (cur > mine) return 2;
    if (cur === mine) return 1;
    return 0;
  };

  return (
    <div className="min-h-screen bg-obsidian-950 text-slate-100">
      <header className="flex items-center gap-3 border-b border-obsidian-700 px-4 py-3">
        <h1 className="text-lg font-bold text-ember-400">SimForge Studio</h1>
        <span className="text-xs text-slate-500">Policy → playable training · prefix-cached QA swarm</span>
        {error && (
          <span className="ml-auto max-h-16 max-w-[40%] overflow-y-auto whitespace-pre-wrap break-words rounded bg-rose-900/40 px-2 py-1 pb-2 text-xs text-rose-300">
            {error}
          </span>
        )}
      </header>

      <div className="grid h-[calc(100vh-57px)] grid-cols-[320px_1fr_300px]">
        {/* Left: controls */}
        <aside className="flex flex-col gap-3 overflow-auto border-r border-obsidian-700 p-4">
          <section className="rounded border border-obsidian-700 bg-obsidian-900 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-ember-400">Policy Source</p>
            <label className="mt-2 flex cursor-pointer items-center justify-center gap-2 rounded border border-dashed border-obsidian-700 py-3 text-sm text-slate-300 hover:border-ember-500">
              <Upload className="h-4 w-4" />
              Upload .pdf / .md / .txt
              <input
                type="file"
                accept=".pdf,.md,.txt"
                className="hidden"
                onChange={(e) => {
                  void handleFile(e.target.files?.[0]);
                }}
              />
            </label>
            {docName && <p className="mt-1 truncate text-xs text-slate-500">{docName}</p>}
            {docType === "pdf" ? (
              <p className="mt-2 rounded bg-obsidian-800 p-2 text-xs text-slate-400">
                PDF loaded ({Math.round((docBase64?.length ?? 0) / 1024)} KB base64). Sent as a native
                file block.
              </p>
            ) : (
              <textarea
                className="mt-2 h-32 w-full rounded border border-obsidian-700 bg-obsidian-800 p-2 text-xs text-slate-200"
                value={docText}
                onChange={(e) => setDocText(e.target.value)}
                placeholder="Paste Markdown or plain-text policy here…"
              />
            )}
            <button
              className="mt-2 w-full rounded border border-obsidian-700 py-1.5 text-xs text-slate-300 hover:border-ember-500"
              onClick={() => {
                void handleLoadSample();
              }}
            >
              <FileText className="mr-1 inline h-3 w-3" /> Load Sample Policy
            </button>
          </section>

          <section className="rounded border border-obsidian-700 bg-obsidian-900 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-ember-400">
              Swarm Size: {swarmSize}
            </p>
            <input
              type="range"
              min={5}
              max={100}
              value={swarmSize}
              onChange={(e) => setSwarmSize(Number(e.target.value))}
              className="mt-2 w-full accent-ember-500"
            />
            <div className="mt-1 flex gap-1">
              {[5, 25, 50, 100].map((n) => (
                <button
                  key={n}
                  className={`flex-1 rounded border py-1 text-xs ${
                    swarmSize === n ? "border-ember-500 text-ember-400" : "border-obsidian-700 text-slate-300"
                  }`}
                  onClick={() => setSwarmSize(n)}
                >
                  {n}
                </button>
              ))}
            </div>
            <div className="mt-3 flex rounded border border-obsidian-700 p-1">
              <button
                className={`flex-1 rounded px-2 py-1 text-xs ${mode === "live" ? "bg-ember-600 text-white" : "text-slate-300"}`}
                onClick={() => setMode("live")}
              >
                Live
              </button>
              <button
                className={`flex-1 rounded px-2 py-1 text-xs ${mode === "replay" ? "bg-ember-600 text-white" : "text-slate-300"}`}
                onClick={() => setMode("replay")}
              >
                Replay ($0)
              </button>
            </div>
            <button
              className="mt-3 flex w-full items-center justify-center gap-2 rounded bg-ember-600 py-2 text-sm font-semibold text-white disabled:opacity-50"
              onClick={() => {
                void handleLaunch();
              }}
              disabled={run?.status === "running" || run?.status === "queued"}
            >
              <Play className="h-4 w-4" /> Compile &amp; Stress-Test
            </button>
          </section>

          <section className="rounded border border-obsidian-700 bg-obsidian-900 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-ember-400">Pipeline</p>
            <div className="mt-2 flex flex-col gap-1">
              {STAGES.map((s) => {
                const st = stageIdx(s.key);
                return (
                  <div key={s.key} className="flex items-center gap-2 text-xs">
                    {st === 2 ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                    ) : st === 1 ? (
                      <Loader2 className="h-4 w-4 animate-spin text-ember-400" />
                    ) : st === 3 ? (
                      <XCircle className="h-4 w-4 text-rose-400" />
                    ) : (
                      <span className="h-4 w-4 rounded-full border border-obsidian-700" />
                    )}
                    <span className={st === 0 ? "text-slate-600" : "text-slate-200"}>{s.label}</span>
                  </div>
                );
              })}
            </div>
            {run?.status === "failed" && run.error && (
              <p className="mt-2 text-xs text-rose-300">{run.error}</p>
            )}
          </section>
        </aside>

        {/* Center: tabs */}
        <main className="flex flex-col overflow-hidden p-4">
          <div className="mb-3 flex gap-1">
            {(
              [
                ["play", "Play Simulation"],
                ["heatmap", "Flowchart Heatmap"],
                ["diffs", "QA Patch Diffs"],
                ["rules", "Policy Rules"],
              ] as [Tab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                className={`rounded px-3 py-1.5 text-xs ${
                  tab === key ? "bg-ember-600 text-white" : "bg-obsidian-900 text-slate-300"
                }`}
                onClick={() => setTab(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="min-h-0 flex-1">
            {tab === "play" &&
              (graph ? (
                <SimulationPlayer
                  key={`${graph.id}-${lang}-${variant}`}
                  graph={graph}
                  ruleSet={run?.policyRuleSet}
                  lang={lang}
                  onSelectLang={(l) => {
                    void handleSelectLang(l);
                  }}
                  localizing={localizing}
                  localizedLangs={localizedLangs}
                  localizeCosts={localizeCosts}
                  graphVariant={variant}
                  onVariantChange={setVariant}
                  canShowPatched={Boolean(run?.patchedGraph)}
                  onExportHtml={() => {
                    if (!run) return Promise.reject(new Error("No run"));
                    setExporting(true);
                    return exportHtmlBlob(run.id, lang === "en" ? undefined : lang).finally(() =>
                      setExporting(false),
                    );
                  }}
                  exporting={exporting}
                />
              ) : (
                <Placeholder text="Play Simulation appears after Compile. Load the sample policy and hit Compile & Stress-Test." />
              ))}

            {tab === "heatmap" &&
              (graph && run?.swarm ? (
                <FlowGraphView
                  graph={graph}
                  nodeVisits={run.swarm.nodeVisits}
                  nodeBugCounts={run.swarm.nodeBugCounts}
                  edgeChoiceCounts={run.swarm.edgeChoiceCounts}
                  patched={variant === "patched"}
                  selectedNodeId={selectedNode}
                  onSelectNode={setSelectedNode}
                />
              ) : (
                <Placeholder text="Swarm heatmap appears after the QA swarm runs." />
              ))}

            {tab === "diffs" &&
              (run ? (
                run.patchesApplied.length > 0 ? (
                  <div className="grid gap-2 overflow-auto">
                    {run.patchesApplied.map((p, i) => (
                      <div key={i} className="rounded border border-obsidian-700 bg-obsidian-900 p-3 text-sm">
                        <p className="text-xs text-slate-500">
                          {p.kind} · {p.nodeId}
                          {p.choiceId ? ` · choice ${p.choiceId}` : ""}
                        </p>
                        <p className="mt-1 text-slate-100">{p.summary}</p>
                        {p.before && (
                          <p className="mt-1 rounded bg-rose-900/30 p-2 text-xs text-rose-200">
                            <b>Before:</b> {p.before}
                          </p>
                        )}
                        {p.after && (
                          <p className="mt-1 rounded bg-emerald-900/30 p-2 text-xs text-emerald-200">
                            <b>After:</b> {p.after}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <Placeholder text="No patches were needed — the swarm found no ranked defects (or the patch failed validation; see run error)." />
                )
              ) : (
                <Placeholder text="Patch diffs appear after the auto-patcher runs." />
              ))}

            {tab === "rules" &&
              (run?.policyRuleSet ? (
                <div className="h-full overflow-x-auto overflow-y-auto rounded border border-obsidian-700">
                  <table className="min-w-[720px] w-full text-left text-xs">
                    <colgroup>
                      <col style={{ width: 56 }} />
                      <col style={{ width: 160 }} />
                      <col style={{ width: 260 }} />
                      <col style={{ width: 160 }} />
                      <col style={{ width: 90 }} />
                      <col style={{ width: 120 }} />
                    </colgroup>
                    <thead className="bg-obsidian-900 text-slate-400">
                      <tr>
                        <th className="p-2">ID</th>
                        <th className="p-2">Title</th>
                        <th className="p-2">Summary</th>
                        <th className="p-2">Exceptions</th>
                        <th className="p-2">Severity</th>
                        <th className="p-2">Citation</th>
                      </tr>
                    </thead>
                    <tbody className="bg-obsidian-950">
                      {run.policyRuleSet.rules.map((r) => (
                        <tr key={r.id} className="border-t border-obsidian-700">
                          <td className="p-2 text-ember-400">{r.id}</td>
                          <td className="p-2 text-slate-100">{r.title}</td>
                          <td className="p-2 text-slate-300">{r.summary}</td>
                          <td className="p-2 text-slate-400">{(r.exceptions ?? []).join("; ")}</td>
                          <td className="p-2 text-slate-300">{r.severity ?? "—"}</td>
                          <td className="p-2 text-slate-500">{r.sourceCitation ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Placeholder text="Extracted rules appear after Stage 1." />
              ))}
          </div>
        </main>

        {/* Right: HUD */}
        <aside className="border-l border-obsidian-700 bg-obsidian-900 p-4">
          <SwarmHud
            run={run}
            summary={summary}
            onExportTrace={() => {
              setExportingTrace(true);
              exportTraceBlob()
                .then((blob) => downloadBlob(blob, "ember_trace.jsonl"))
                .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                .finally(() => setExportingTrace(false));
            }}
            exportingTrace={exportingTrace}
          />
        </aside>
      </div>

    </div>
  );
}

function Placeholder({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="flex h-full items-center justify-center rounded border border-dashed border-obsidian-700 p-8 text-center text-sm text-slate-500">
      {text}
    </div>
  );
}
