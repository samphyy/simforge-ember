/**
 * SimForge Express API. The pipeline runs in the background; the frontend
 * polls run status. Every AI call is traced in traces/ember_trace.jsonl.
 */
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { cumulativeSpendFromTrace, getBudgetCapUsd, getMode, TRACE_PATH } from "./emberClient.js";
import { EmberError, EMBER_MODEL } from "./types.js";
import { pipelineManager } from "./pipeline.js";
import { localizeGraph, SUPPORTED_LANGS } from "./localize.js";
import { EmberClient } from "./emberClient.js";
import { exportSimulationHtml } from "./exportHtml.js";

dotenv.config({ path: path.join(process.cwd(), ".env") });

const expressApp = express();
expressApp.use(cors());
expressApp.use(express.json({ limit: "25mb" }));

const SAMPLE_POLICY_PATH = path.join(process.cwd(), "samples", "workplace_ai_policy.md");

function errRes(res: express.Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

function readTraceRecords(): { total: number; liveSpendUsd: number; runs: { totalCalls: number; liveSpendUsd: number; replaySpendUsd: number; cacheHitRatePct: number; totalInput: number; totalCached: number; totalOutput: number; totalReasoning: number; toolCalls: number; byMode: Record<string, number>; byTier: Record<string, number> } } {
  let total = 0;
  let liveSpendUsd = 0;
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let toolCalls = 0;
  const byMode: Record<string, number> = {};
  const byTier: Record<string, number> = {};
  if (fs.existsSync(TRACE_PATH)) {
    for (const line of fs.readFileSync(TRACE_PATH, "utf8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const r = JSON.parse(t) as Record<string, unknown>;
        total += 1;
        const cost = typeof r.costUsd === "number" ? r.costUsd : 0;
        if (r.mode !== "replay") liveSpendUsd += cost;
        totalInput += typeof r.inputTokens === "number" ? r.inputTokens : 0;
        totalCached += typeof r.cachedTokens === "number" ? r.cachedTokens : 0;
        totalOutput += typeof r.outputTokens === "number" ? r.outputTokens : 0;
        totalReasoning += typeof r.reasoningTokens === "number" ? r.reasoningTokens : 0;
        toolCalls += typeof r.toolCallsCount === "number" ? r.toolCallsCount : 0;
        if (typeof r.mode === "string") byMode[r.mode] = (byMode[r.mode] ?? 0) + 1;
        if (typeof r.tier === "string") byTier[r.tier] = (byTier[r.tier] ?? 0) + 1;
      } catch {
        // Skip corrupt trailing lines.
      }
    }
  }
  const replaySpendUsd = 0; // Replay traces always cost $0.00 by construction.
  return {
    total,
    liveSpendUsd,
    runs: {
      totalCalls: total,
      liveSpendUsd,
      replaySpendUsd,
      cacheHitRatePct: totalInput > 0 ? (totalCached / totalInput) * 100 : 0,
      totalInput,
      totalCached,
      totalOutput,
      totalReasoning,
      toolCalls,
      byMode,
      byTier,
    },
  };
}

expressApp.get("/api/health", (_req, res) => {
  let mode = "live";
  let cap = 6.0;
  try {
    mode = getMode();
  } catch {
    // Keep defaults on misconfiguration; smoke surfaces the real error.
  }
  try {
    cap = getBudgetCapUsd();
  } catch {
    // Keep default.
  }
  res.json({
    ok: true,
    model: EMBER_MODEL,
    mode,
    budgetCapUsd: cap,
    liveSpendUsd: cumulativeSpendFromTrace(),
    tracePath: TRACE_PATH,
  });
});

expressApp.get("/api/sample-policy", (_req, res) => {
  try {
    const content = fs.readFileSync(SAMPLE_POLICY_PATH, "utf8");
    res.json({ name: "workplace_ai_policy.md", content });
  } catch {
    errRes(res, 404, "Sample policy not found.");
  }
});

expressApp.get("/api/trace/summary", (_req, res) => {
  const summary = readTraceRecords();
  res.json({
    ...summary.runs,
    totalTraceLines: summary.total,
    capUsd: getBudgetCapUsd(),
    remainingUsd: Math.max(0, getBudgetCapUsd() - summary.liveSpendUsd),
    tracePath: TRACE_PATH,
  });
});

expressApp.get("/api/trace/export", (_req, res) => {
  try {
    const body = fs.existsSync(TRACE_PATH) ? fs.readFileSync(TRACE_PATH) : Buffer.from("", "utf8");
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Content-Disposition", 'attachment; filename="ember_trace.jsonl"');
    res.send(body);
  } catch {
    errRes(res, 500, "Could not read the trace log.");
  }
});

expressApp.get("/api/runs", (_req, res) => {
  res.json({ runs: pipelineManager.listRuns() });
});

expressApp.get("/api/runs/latest", (_req, res) => {
  // 200 with { run: null } on a clean install — the frontend treats that as
  // "no run yet" without an error path.
  res.json({ run: pipelineManager.getLatestRun() });
});

expressApp.get("/api/runs/:runId", (req, res) => {
  const run = pipelineManager.getRun(req.params.runId);
  if (!run) return errRes(res, 404, "Run not found.");
  res.json({ run });
});

expressApp.post("/api/runs", (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const run = pipelineManager.startRun({
      documentText: typeof body.documentText === "string" ? body.documentText : undefined,
      documentBase64: typeof body.documentBase64 === "string" ? body.documentBase64 : undefined,
      documentName: typeof body.documentName === "string" ? body.documentName : undefined,
      documentType:
        body.documentType === "pdf" || body.documentType === "md" || body.documentType === "txt"
          ? body.documentType
          : undefined,
      swarmSize: typeof body.swarmSize === "number" ? body.swarmSize : 25,
      mode: body.mode === "live" || body.mode === "record" || body.mode === "replay" ? body.mode : undefined,
    });
    res.status(202).json({ runId: run.id, run });
  } catch (err) {
    if (err instanceof EmberError) errRes(res, 400, err.message);
    else errRes(res, 500, err instanceof Error ? err.message : String(err));
  }
});

expressApp.post("/api/runs/:runId/localize", async (req, res) => {
  try {
    const run = pipelineManager.getRun(req.params.runId);
    if (!run) return errRes(res, 404, "Run not found.");
    const lang = String((req.body as Record<string, unknown>)?.lang ?? "");
    if (!(SUPPORTED_LANGS as readonly string[]).includes(lang)) {
      return errRes(res, 400, `Unsupported language "${lang}". Supported: ${SUPPORTED_LANGS.join(", ")}.`);
    }
    const source = run.patchedGraph ?? run.originalGraph;
    if (!source) return errRes(res, 400, "Run has no compiled graph yet.");
    if (!run.policyRuleSet) return errRes(res, 400, "Run has no extracted policy rules yet.");
    const client = new EmberClient({ mode: run.input.mode });
    const localized = await localizeGraph(
      source,
      run.policyRuleSet,
      lang as (typeof SUPPORTED_LANGS)[number],
      client,
    );
    const updated = pipelineManager.saveLocalized(run.id, lang, localized.graph);
    res.json({
      lang,
      graph: localized.graph,
      validation: localized.validation,
      costUsd: localized.costUsd,
      run: updated,
    });
  } catch (err) {
    if (err instanceof EmberError) errRes(res, 400, err.message);
    else errRes(res, 500, err instanceof Error ? err.message : String(err));
  }
});

expressApp.post("/api/runs/:runId/export-html", (req, res) => {
  try {
    const run = pipelineManager.getRun(req.params.runId);
    if (!run) return errRes(res, 404, "Run not found.");
    const lang = (req.body as Record<string, unknown>)?.lang;
    let graph = run.patchedGraph ?? run.originalGraph;
    if (!graph) return errRes(res, 400, "Run has no compiled graph yet.");
    if (lang !== undefined && lang !== null && lang !== "") {
      const langStr = String(lang);
      if (!run.localizedGraphs[langStr]) {
        return errRes(res, 400, `Language "${langStr}" has not been localized for this run yet.`);
      }
      graph = run.localizedGraphs[langStr];
    }
    const html = exportSimulationHtml(graph, typeof lang === "string" && lang ? lang : undefined);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const safeId = run.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8) || "sim";
    const suffix = typeof lang === "string" && lang ? `-${lang}` : "";
    res.setHeader("Content-Disposition", `attachment; filename="simforge-${safeId}${suffix}.html"`);
    res.send(html);
  } catch (err) {
    errRes(res, 500, err instanceof Error ? err.message : String(err));
  }
});

const PORT = Number(process.env.PORT ?? "3001");
expressApp.listen(PORT, () => {
  console.log(`SimForge API listening on http://localhost:${PORT}`);
});
