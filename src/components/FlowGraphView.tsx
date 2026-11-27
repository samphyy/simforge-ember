import { useMemo } from "react";
import type { SimulationGraph, SimNode } from "../types";

interface Props {
  graph: SimulationGraph;
  nodeVisits: Record<string, number>;
  nodeBugCounts: Record<string, number>;
  edgeChoiceCounts: Record<string, number>;
  patched: boolean;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
}

// Sized for the ~430px center column: 210px cards with 16px inter-card gaps
// fit exactly two side by side, and the container scrolls horizontally past
// that instead of shrinking cards below readable width.
const NODE_W = 210;
const NODE_H = 58;
const ROW_GAP = 64; // vertical space between depth layers (edges live here)
const COL_GAP = 16; // horizontal space between cards in the same layer
const PAD = 20;

interface Placed {
  node: SimNode;
  depth: number;
  x: number;
  y: number;
}

/** BFS depth layers from the start node, laid out top-to-bottom. */
function layout(graph: SimulationGraph): { placed: Placed[]; width: number; height: number } {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const queue: string[] = [];
  if (byId.has(graph.startNodeId)) {
    depth.set(graph.startNodeId, 0);
    queue.push(graph.startNodeId);
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const d = depth.get(cur) ?? 0;
    const node = byId.get(cur)!;
    for (const c of node.choices) {
      if (!depth.has(c.nextNodeId) && byId.has(c.nextNodeId)) {
        depth.set(c.nextNodeId, d + 1);
        queue.push(c.nextNodeId);
      }
    }
  }
  const columns = new Map<number, SimNode[]>();
  const unreachable: SimNode[] = [];
  for (const n of graph.nodes) {
    const d = depth.get(n.id);
    if (d === undefined) unreachable.push(n);
    else {
      const list = columns.get(d) ?? [];
      list.push(n);
      columns.set(d, list);
    }
  }
  const placed: Placed[] = [];
  let maxWidth = NODE_W;
  for (const [d, nodes] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
    const y = PAD + d * (NODE_H + ROW_GAP);
    nodes.forEach((node, i) => {
      const x = PAD + i * (NODE_W + COL_GAP);
      maxWidth = Math.max(maxWidth, x + NODE_W);
      placed.push({ node, depth: d, x, y });
    });
  }
  const maxDepth = Math.max(0, ...columns.keys());
  if (unreachable.length > 0) {
    const y = PAD + (maxDepth + 1) * (NODE_H + ROW_GAP);
    unreachable.forEach((node, i) => {
      const x = PAD + i * (NODE_W + COL_GAP);
      maxWidth = Math.max(maxWidth, x + NODE_W);
      placed.push({ node, depth: maxDepth + 1, x, y });
    });
  }
  const maxY = placed.reduce((m, p) => Math.max(m, p.y + NODE_H), NODE_H);
  return { placed, width: maxWidth + PAD, height: maxY + PAD };
}

function edgeColor(count: number, max: number, patched: boolean): string {
  if (patched) return "#34d399";
  if (max === 0) return "#4b5563";
  const t = count / max;
  if (t > 0.66) return "#ff7a1a";
  if (t > 0.33) return "#fb923c";
  return "#9ca3af";
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export default function FlowGraphView(props: Props): React.JSX.Element {
  const { graph } = props;
  const { placed, width, height } = useMemo(() => layout(graph), [graph]);
  const pos = new Map(placed.map((p) => [p.node.id, p]));
  const maxEdge = Math.max(0, ...Object.values(props.edgeChoiceCounts));

  const selected = props.selectedNodeId ? placed.find((p) => p.node.id === props.selectedNodeId) : undefined;

  return (
    <div className="flex h-full flex-col">
      <div className="mb-2 flex flex-wrap items-center gap-4 text-xs text-slate-400">
        <span>
          <span className="text-ember-400">■</span> visitor heat (edge brightness = swarm choices)
        </span>
        <span>
          <span style={{ color: "#fb7185" }}>■</span> rose = bug hotspot
        </span>
        <span>
          <span style={{ color: "#34d399" }}>■</span> emerald = patched-clean
        </span>
        <span>Depth 0 at top; scroll sideways if a layer overflows. Click a node to inspect.</span>
      </div>
      <div className="min-h-0 flex-1 overflow-x-auto overflow-y-auto rounded border border-obsidian-700 bg-obsidian-900">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img">
          {placed.flatMap((p) =>
            p.node.choices.map((c) => {
              const target = pos.get(c.nextNodeId);
              if (!target) return null;
              // Vertical curved edge: bottom-center -> top-center.
              const x1 = p.x + NODE_W / 2;
              const y1 = p.y + NODE_H;
              const x2 = target.x + NODE_W / 2;
              const y2 = target.y;
              const my = (y1 + y2) / 2;
              const count = props.edgeChoiceCounts[c.id] ?? 0;
              return (
                <path
                  key={`${p.node.id}:${c.id}`}
                  d={`M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`}
                  fill="none"
                  stroke={edgeColor(count, maxEdge, props.patched)}
                  strokeWidth={0.5 + (maxEdge > 0 ? (count / maxEdge) * 2.5 : 0)}
                  opacity={0.45}
                />
              );
            }),
          )}
          {placed.map((p) => {
            const bugs = props.nodeBugCounts[p.node.id] ?? 0;
            const visits = props.nodeVisits[p.node.id] ?? 0;
            const stroke = bugs > 0 ? "#fb7185" : props.patched ? "#34d399" : p.node.isEnding ? "#fbbf24" : "#4b5563";
            const selectedHere = props.selectedNodeId === p.node.id;
            return (
              <g
                key={p.node.id}
                transform={`translate(${p.x},${p.y})`}
                onClick={() => props.onSelectNode(p.node.id)}
                style={{ cursor: "pointer" }}
              >
                {bugs > 0 && <rect x={-3} y={-3} width={NODE_W + 6} height={NODE_H + 6} rx={8} fill="#fb7185" opacity={0.18} />}
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  rx={6}
                  fill={selectedHere ? "#25252f" : "#1a1a21"}
                  stroke={stroke}
                  strokeWidth={selectedHere ? 2.5 : 1.5}
                />
                <text x={10} y={20} fill="#e5e7eb" fontSize={13} fontWeight={600}>
                  {truncate(p.node.id, 24)}
                </text>
                <text x={10} y={36} fill="#9ca3af" fontSize={12}>
                  {truncate(p.node.title, 30)}
                </text>
                <text x={10} y={50} fill="#6b7280" fontSize={11}>
                  {p.node.isEnding ? "ENDING" : `${p.node.choices.length} choices`} · visits {visits}
                  {bugs > 0 ? ` · bugs ${bugs}` : ""}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      {selected && (
        <div className="mt-2 rounded border border-obsidian-700 bg-obsidian-900 p-3 text-sm">
          <p className="font-semibold text-slate-100">
            {selected.node.id} — {selected.node.title} {selected.node.isEnding ? "(ending)" : ""}
          </p>
          <p className="mt-1 whitespace-pre-wrap text-slate-300">{selected.node.body}</p>
          <p className="mt-1 text-xs text-slate-400">
            Visits {props.nodeVisits[selected.node.id] ?? 0} · Bugs{" "}
            {props.nodeBugCounts[selected.node.id] ?? 0} · Depth {selected.depth}
          </p>
          {!selected.node.isEnding && (
            <ul className="mt-1 list-disc pl-5 text-xs text-slate-400">
              {selected.node.choices.map((c) => (
                <li key={c.id}>
                  {c.id} → {c.nextNodeId} (picked {props.edgeChoiceCounts[c.id] ?? 0}×)
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
