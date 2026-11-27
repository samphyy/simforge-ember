/**
 * Deterministic structural validator for simulation graphs.
 * Eight named checks; `ok` is true only when every check passes.
 */
import type { PolicyRuleSet, SimulationGraph } from "./types.js";

export type CheckName =
  | "startNodeExists"
  | "endingsWellFormed"
  | "nonEndingsHaveChoices"
  | "noDanglingNextNode"
  | "allNodesReachable"
  | "noInfiniteCyclesWithoutExit"
  | "citationsMatchRules"
  | "passingScoreWithinMax";

export interface ValidationCheck {
  name: CheckName;
  ok: boolean;
  errors: string[];
}

export interface ValidationResult {
  ok: boolean;
  checks: ValidationCheck[];
}

/** Find every strongly-connected component (iterative Tarjan, deterministic order). */
function stronglyConnectedComponents(nodeIds: string[], edges: Map<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  for (const root of nodeIds) {
    if (index.has(root)) continue;
    // Iterative DFS to avoid recursion depth issues on large graphs.
    const callStack: { node: string; childIdx: number }[] = [{ node: root, childIdx: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const children = edges.get(frame.node) ?? [];
      if (frame.childIdx < children.length) {
        const child = children[frame.childIdx];
        frame.childIdx += 1;
        if (!index.has(child)) {
          index.set(child, counter);
          low.set(child, counter);
          counter += 1;
          stack.push(child);
          onStack.add(child);
          callStack.push({ node: child, childIdx: 0 });
        } else if (onStack.has(child)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(child)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].node;
          low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!));
        }
        if (low.get(frame.node) === index.get(frame.node)) {
          const component: string[] = [];
          let w = "";
          do {
            w = stack.pop()!;
            onStack.delete(w);
            component.push(w);
          } while (w !== frame.node);
          components.push(component);
        }
      }
    }
  }
  return components;
}

export function validateGraph(graph: SimulationGraph, policyRuleSet: PolicyRuleSet): ValidationResult {
  const checks: ValidationCheck[] = [];
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const byId = new Map<string, SimulationGraph["nodes"][number]>();
  for (const n of nodes) byId.set(n.id, n);

  // 1. startNodeId exists
  {
    const errors: string[] = [];
    if (!graph.startNodeId) errors.push("startNodeId is missing.");
    else if (!byId.has(graph.startNodeId)) errors.push(`startNodeId "${graph.startNodeId}" does not match any node.`);
    if (nodes.length === 0) errors.push("Graph has no nodes.");
    checks.push({ name: "startNodeExists", ok: errors.length === 0, errors });
  }

  // 2. Endings exist and have empty choices
  {
    const errors: string[] = [];
    const endings = nodes.filter((n) => n.isEnding);
    if (endings.length === 0) errors.push("Graph has no ending nodes (isEnding: true).");
    for (const e of endings) {
      if (e.choices.length > 0) {
        errors.push(`Ending "${e.id}" must have empty choices but has ${e.choices.length}.`);
      }
    }
    checks.push({ name: "endingsWellFormed", ok: errors.length === 0, errors });
  }

  // 3. Non-endings have >= 2 choices
  {
    const errors: string[] = [];
    for (const n of nodes) {
      if (!n.isEnding && n.choices.length < 2) {
        errors.push(`Non-ending "${n.id}" must have >= 2 choices but has ${n.choices.length}.`);
      }
    }
    checks.push({ name: "nonEndingsHaveChoices", ok: errors.length === 0, errors });
  }

  // 4. No dangling nextNodeId
  {
    const errors: string[] = [];
    for (const n of nodes) {
      for (const c of n.choices) {
        if (!byId.has(c.nextNodeId)) {
          errors.push(`Choice "${c.id}" on node "${n.id}" points to unknown nextNodeId "${c.nextNodeId}".`);
        }
      }
    }
    checks.push({ name: "noDanglingNextNode", ok: errors.length === 0, errors });
  }

  // 5. All nodes reachable from startNodeId (BFS)
  {
    const errors: string[] = [];
    if (byId.has(graph.startNodeId)) {
      const seen = new Set<string>([graph.startNodeId]);
      const queue = [graph.startNodeId];
      while (queue.length > 0) {
        const cur = byId.get(queue.shift()!)!;
        for (const c of cur.choices) {
          if (byId.has(c.nextNodeId) && !seen.has(c.nextNodeId)) {
            seen.add(c.nextNodeId);
            queue.push(c.nextNodeId);
          }
        }
      }
      for (const n of nodes) {
        if (!seen.has(n.id)) {
          errors.push(`Node "${n.id}" is not reachable from startNodeId "${graph.startNodeId}".`);
        }
      }
    }
    checks.push({ name: "allNodesReachable", ok: errors.length === 0, errors });
  }

  // 6. No infinite cycles without exit (a cycle no choice can leave)
  {
    const errors: string[] = [];
    const nodeIds = nodes.map((n) => n.id);
    const edges = new Map<string, string[]>(
      nodes.map((n) => [n.id, n.choices.map((c) => c.nextNodeId).filter((id) => byId.has(id))]),
    );
    for (const component of stronglyConnectedComponents(nodeIds, edges)) {
      const isSelfLoop =
        component.length === 1 && (edges.get(component[0]) ?? []).includes(component[0]);
      if (component.length < 2 && !isSelfLoop) continue;
      const inCycle = new Set(component);
      const hasExit = component.some((id) =>
        (edges.get(id) ?? []).some((target) => !inCycle.has(target)),
      );
      if (!hasExit) {
        errors.push(
          `Nodes [${component.sort().join(", ")}] form a cycle with no exit choice (infinite loop).`,
        );
      }
    }
    checks.push({ name: "noInfiniteCyclesWithoutExit", ok: errors.length === 0, errors });
  }

  // 7. All ruleCitations match extracted ruleIds
  {
    const errors: string[] = [];
    const ruleIds = new Set(policyRuleSet.rules.map((r) => r.id));
    for (const n of nodes) {
      for (const id of n.ruleCitations ?? []) {
        if (!ruleIds.has(id)) {
          errors.push(`Node "${n.id}" cites unknown rule "${id}".`);
        }
      }
      for (const c of n.choices) {
        for (const id of c.ruleCitationIds ?? []) {
          if (!ruleIds.has(id)) {
            errors.push(`Choice "${c.id}" on node "${n.id}" cites unknown rule "${id}".`);
          }
        }
      }
    }
    checks.push({ name: "citationsMatchRules", ok: errors.length === 0, errors });
  }

  // 8. passingScore <= maxPossibleScore
  {
    const errors: string[] = [];
    if (!Number.isFinite(graph.passingScore) || !Number.isFinite(graph.maxPossibleScore)) {
      errors.push("passingScore and maxPossibleScore must be finite numbers.");
    } else if (graph.passingScore > graph.maxPossibleScore) {
      errors.push(
        `passingScore (${graph.passingScore}) exceeds maxPossibleScore (${graph.maxPossibleScore}).`,
      );
    }
    checks.push({ name: "passingScoreWithinMax", ok: errors.length === 0, errors });
  }

  return { ok: checks.every((c) => c.ok), checks };
}
