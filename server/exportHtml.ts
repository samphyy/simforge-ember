/**
 * Export any compiled (or localized) simulation as a standalone,
 * zero-dependency single-file HTML LMS training module.
 */
import type { SimulationGraph } from "./types.js";

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** JSON safe to inline inside a <script> block. */
function jsJson(graph: SimulationGraph): string {
  return JSON.stringify(graph).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

/**
 * Build the standalone module. When `lang` is given and the graph carries
 * localized copy, the player displays it (falling back to English per-field).
 */
export function exportSimulationHtml(graph: SimulationGraph, lang?: string): string {
  const title = esc(graph.title);
  const embedded = jsJson(graph);
  const langAttr = lang ? esc(lang) : "";
  return `<!doctype html>
<html lang="${langAttr || "en"}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title} — SimForge</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0b0e;color:#e5e7eb;margin:0;padding:24px}
.card{max-width:720px;margin:0 auto;background:#121217;border:1px solid #25252f;border-radius:12px;padding:24px}
h1{color:#ff9e4f;font-size:22px}
h2{font-size:18px}
.choice{display:block;width:100%;text-align:left;margin:8px 0;padding:12px;border-radius:8px;background:#1a1a21;color:#e5e7eb;border:1px solid #25252f;cursor:pointer}
.choice:hover{border-color:#ff7a1a}
.feedback{margin-top:12px;padding:12px;border-left:4px solid #ff7a1a;background:#1a1a21}
.score{font-weight:700;color:#ff9e4f}
button.restart{margin-top:16px;padding:8px 14px;border-radius:8px;background:#e85d04;color:#fff;border:0;cursor:pointer}
.meta{color:#9ca3af;font-size:13px}
</style>
</head>
<body>
<div class="card">
<h1>${title}</h1>
<div class="meta">SimForge training simulation · passing score: ${graph.passingScore} / ${graph.maxPossibleScore}</div>
<div id="app"></div>
</div>
<script>
const GRAPH = ${embedded};
const LANG = ${JSON.stringify(lang ?? "")};
const nodeById = Object.fromEntries(GRAPH.nodes.map(n => [n.id, n]));
let cur = GRAPH.startNodeId, score = 0;
function render(){
  const app = document.getElementById('app');
  const node = nodeById[cur];
  const loc = LANG && node.localized && node.localized[LANG];
  const title = (loc && loc.title) || node.title;
  const body = (loc && loc.body) || node.body;
  let html = '<h2>' + escapeHtml(title) + '</h2><p>' + escapeHtml(body) + '</p>';
  if(node.isEnding){
    const pass = score >= GRAPH.passingScore;
    html += '<div class="feedback">Finished: ' + escapeHtml(node.endingResult || (pass ? 'Passed' : 'Not passed')) +
      ' · <span class="score">Score ' + score + ' / ' + GRAPH.maxPossibleScore + '</span></div>' +
      '<button class="restart" onclick="restart()">Restart</button>';
  } else {
    node.choices.forEach(ch => {
      const cloc = LANG && ch.localized && ch.localized[LANG];
      const label = (cloc && cloc.label) || ch.label;
      html += '<button class="choice" data-id="' + escapeHtml(ch.id) + '">' + escapeHtml(label) + '</button>';
    });
    html += '<div class="meta">Score so far: ' + score + '</div>';
  }
  app.innerHTML = html;
  app.querySelectorAll('.choice').forEach(btn => btn.addEventListener('click', () => {
    const node = nodeById[cur];
    const ch = node.choices.find(x => x.id === btn.dataset.id);
    const cloc = LANG && ch.localized && ch.localized[LANG];
    if(ch.scoreDelta) score += ch.scoreDelta; else if(ch.isCorrect) score += 1;
    cur = ch.nextNodeId;
    const feedback = (cloc && cloc.feedback) || ch.feedback;
    render();
    if(feedback){ const app2 = document.getElementById('app'); app2.insertAdjacentHTML('beforeend', '<div class="feedback">' + escapeHtml(feedback) + '</div>'); }
  }));
}
function restart(){ cur = GRAPH.startNodeId; score = 0; render(); }
function escapeHtml(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
render();
</script>
</body>
</html>
`;
}
