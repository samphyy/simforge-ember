import type { RunRecord, SimulationGraph, TraceSummary } from "./types";

async function jsonErr(res: Response): Promise<never> {
  let message = `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { error?: string };
    if (body.error) message = body.error;
  } catch {
    // Non-JSON error body — keep the status message.
  }
  throw new Error(message);
}

export async function fetchSamplePolicy(): Promise<{ name: string; content: string }> {
  const res = await fetch("/api/sample-policy");
  if (!res.ok) await jsonErr(res);
  return (await res.json()) as { name: string; content: string };
}

export interface StartRunPayload {
  documentText?: string;
  documentBase64?: string;
  documentName?: string;
  documentType?: "pdf" | "md" | "txt";
  swarmSize: number;
  mode?: "live" | "replay";
}

export async function startRun(payload: StartRunPayload): Promise<{ runId: string; run: RunRecord }> {
  const res = await fetch("/api/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) await jsonErr(res);
  return (await res.json()) as { runId: string; run: RunRecord };
}

export async function fetchRun(runId: string): Promise<RunRecord> {
  const res = await fetch(`/api/runs/${runId}`);
  if (!res.ok) await jsonErr(res);
  const body = (await res.json()) as { run: RunRecord };
  return body.run;
}

export async function fetchLatestRun(): Promise<RunRecord | null> {
  const res = await fetch("/api/runs/latest");
  if (res.status === 404) return null;
  if (!res.ok) await jsonErr(res);
  const body = (await res.json()) as { run: RunRecord | null };
  return body.run;
}

export async function fetchTraceSummary(): Promise<TraceSummary> {
  const res = await fetch("/api/trace/summary");
  if (!res.ok) await jsonErr(res);
  return (await res.json()) as TraceSummary;
}

export async function localizeRun(
  runId: string,
  lang: string,
): Promise<{ lang: string; graph: SimulationGraph; costUsd: number; run: RunRecord }> {
  const res = await fetch(`/api/runs/${runId}/localize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lang }),
  });
  if (!res.ok) await jsonErr(res);
  return (await res.json()) as { lang: string; graph: SimulationGraph; costUsd: number; run: RunRecord };
}

export async function exportHtmlBlob(runId: string, lang?: string): Promise<Blob> {
  const res = await fetch(`/api/runs/${runId}/export-html`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(lang ? { lang } : {}),
  });
  if (!res.ok) await jsonErr(res);
  return await res.blob();
}

export async function exportTraceBlob(): Promise<Blob> {
  const res = await fetch("/api/trace/export");
  if (!res.ok) await jsonErr(res);
  return await res.blob();
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
