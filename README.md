# SimForge

> Repo: https://github.com/samphyy/simforge-ember · Demo video: https://youtu.be/mNr37hmK2P8

Policies go in messy. Playable training comes out compiled — then a swarm of
synthetic learners stress-tests every branch.

SimForge compiles a compliance / HR / labor-law policy document (PDF, Markdown,
or plain text) into an **interactive branching training simulation**, then
spawns a **prefix-cached parallel swarm of 5–100 synthetic learner agents** —
Rushed Ops Manager, Literal Rule-Follower, Adversarial Loophole-Seeker,
Distracted New Hire, Non-Native English Learner, Compliance Auditor, and more —
that playtest every branch via tool calls, surface instructional-design and
policy defects, auto-patch the simulation, re-verify the flagged personas, and
export a standalone single-file LMS-ready HTML module.

Built for the **Meta Muse Ember Hackathon** (solo, $10 total hard cap).
Deadline: **Dec 2, 2026**.

## How it works

Four stages, all on `muse-ember-1.0` via the official `openai` SDK:

1. **Policy Extractor** (`low`, 8000 max_tokens) — text/Markdown or a native
   base64-PDF `file` block → `submit_policy_ruleset` tool.
2. **Simulation Compiler + Repair Loop** (`medium`, 12000) — compiles an 8–10
   node branching graph via `submit_simulation_graph`, then loops
   `validateGraph` + auto-repair (max 2 repairs).
3. **Prefix-Cached QA Swarm** (`minimal`, 3500) — Agent #1 warms the KV
   cache, then Agents 2..N fan out in batches of 10. Every agent shares a
   **byte-identical prefix** (system + PolicyRuleSet JSON + SimulationGraph
   JSON); only the persona assignment differs, hitting Meta's automatic KV
   cache ($0.004/1M cached vs $0.10/1M uncached; $0.50/1M output). Paths,
   scores, and endings are **deterministically simulated** against the real
   graph, never trusted from the model.
4. **Surgical Auto-Patcher + Verification** (`low`, 12000) — dedupes and
   ranks defects, emits `patchedGraph` + `patchesApplied[]` (original kept
   for Before/After), re-validates, and re-tests up to 5 flagged personas.

Extras: 8-check structural validator, 10-persona roster scaled 1–100,
1-click localization (`es`, `km`, `fr`, `vi`, `zh`), standalone single-file
LMS HTML export, and a 3-panel Studio UI (player, SVG heatmap, patch diffs,
rules table, telemetry HUD with swarm matrix).

## Meta Model API rules honored

- **Muse Ember ONLY** — every AI call is `model: "muse-ember-1.0"` against
  `https://api.meta.ai/v1` with `process.env.MODEL_API_KEY`. No other AI,
  transcription, translation, or embedding APIs. The SDK is handed
  `fetch: globalThis.fetch` so it honors proxies (node-fetch ignores them).
- `tool_choice` is **always `"auto"`** (anything else throws before the network).
- `reasoning_effort` is **always explicit** — `minimal` (swarm/smoke), `low`
  (extract/patch/localize), `medium` (compile). Never left `max`.
- Generous `max_tokens` (reasoning tokens count toward it); ceilings are free
  because cost is per actual tokens.
- Prompts estimated **>190K tokens are blocked** before any spend.
- **Full trace** — every call is appended to `traces/ember_trace.jsonl` with
  full messages, response + toolCalls, token breakdown
  (input/cached/uncached/output/reasoning/total), tier, cost, cumulative
  live spend, latency, and tool-call count.
- **Circuit-breaker** — `EMBER_BUDGET_CAP_USD=6.00` (buffer under the $10 cap),
  persisted across restarts from the trace ledger.
- `EMBER_MODE=live|record|replay` — replay uses `traces/replay_cache/`
  fixtures at **$0.00**, no key needed.

## Run it

```powershell
cp .env.example .env   # set MODEL_API_KEY
npm install
npm run server         # API on :3001 (terminal 1)
npm run dev            # Studio on :5173 (terminal 2)
```

Then open **http://localhost:5173**, load the sample policy, pick a swarm
size, and hit **Compile & Stress-Test**.

Other commands:

```powershell
npm run typecheck      # tsc --noEmit
npm run build          # tsc --noEmit && vite build
npm run smoke          # one live minimal-effort call (needs MODEL_API_KEY)
npm run smoke:replay   # offline checks, $0.00
```

The synthetic sample at `samples/workplace_ai_policy.md` covers AI PII
handling, the 4-hour self-reporting safe harbor, off-the-clock wage rules,
meal breaks, unauthorized overtime payment, AI hiring guardrails,
disability/language accommodations, and anti-retaliation.

## Cost ledger (from `traces/ember_trace.jsonl`)

Live calls: **216** · Cumulative live spend: **$0.234497 USD**
(2.3% of the $10.00 hackathon cap; 3.9% of the $6.00 local circuit-breaker)

| Slice | Value |
|---|---|
| Input tokens (total) | 1,535,787 |
| Cached input tokens | 336,052 (**21.9%** hit rate) |
| Output tokens (incl. reasoning) | 226,359 |

**Spot-checked runs**

| Run | Agents | Spend | vs. Frontier |
|---|---|---|---|
| 5-agent QA | 5 | $0.0166 | **40.2x cheaper** ($0.6657 equiv.) |
| 25-agent (record) | 25 | $0.0419 | **40.0x cheaper** ($1.6758 equiv.) |
| 100-agent QA | 100 | $0.0894 | — |

Demo insurance: the 25-agent run was executed in `record` mode, so
`traces/replay_cache/` holds **33 fixtures** — the full run replays at
**$0.00** with no key (see `EMBER_MODE=replay`).
