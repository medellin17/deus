/**
 * Pure team graph builder: no database, no board import, no I/O.
 *
 * `buildTeamGraph` receives the team task list from `listTeamTasks` at the CLI
 * boundary and derives nodes, layers, ready/waiting/unresolved sets, cycles and
 * dependency diagnostics. Ready uses the same `board-ready.ts` predicate as
 * `selectReadyTasks`, so the two cannot disagree.
 */

import { readyTasks, type ReadyCandidate } from "./board-ready.ts";

export interface GraphTeam {
  teamId: string;
  name: string;
  status: string;
}

/** The task fields the graph reads; a `BoardTask` is structurally compatible. */
export interface GraphTask {
  boardTaskId: string;
  title: string;
  status: string;
  priority: number;
  attempt: number;
  assignee?: string;
  model?: string;
  dependsOn: readonly string[];
  dependsOnValid: boolean;
  leaseUntil?: string;
  createdAt: string;
}

export interface GraphDependency {
  id: string;
  status: string | null;
  present: boolean;
}

export interface GraphNode {
  id: string;
  title: string;
  status: string;
  priority: number;
  attempt: number;
  assignee: string | null;
  model: string | null;
  /** Dependencies in the order they are stored on the task. */
  dependsOn: string[];
  dependencies: GraphDependency[];
  /** False when `depends_on_json` did not parse into an array of strings. */
  dependsOnValid: boolean;
  /** Finite layer index; null when the node is unresolved. */
  layer: number | null;
  ready: boolean;
  waiting: boolean;
  unresolved: boolean;
  missingDependencies: string[];
}

export interface GraphEdge {
  from: string;
  to: string;
}

export type GraphDiagnostic =
  | { code: "cycle"; teamId: string; taskIds: string[] }
  | { code: "missing_dependency"; teamId: string; taskId: string; missing: string[] }
  | { code: "invalid_dependency_json"; teamId: string; taskId: string };

export interface TeamGraph {
  teamId: string;
  name: string;
  status: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Layer index → task IDs; only finite layers are present. */
  layers: string[][];
  ready: string[];
  waiting: string[];
  unresolved: string[];
  cycles: string[][];
  missingDependencies: { taskId: string; missing: string[] }[];
  invalidDependencies: { taskId: string }[];
  diagnostics: GraphDiagnostic[];
}

export interface TeamGraphInput {
  team: GraphTeam;
  tasks: readonly GraphTask[];
  now: number;
}

/** Strongly connected components, each in traversal order. */
function stronglyConnected(ids: readonly string[], next: Map<string, string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const visit = (id: string): void => {
    indices.set(id, index);
    low.set(id, index);
    index += 1;
    stack.push(id);
    onStack.add(id);

    for (const dep of next.get(id) ?? []) {
      if (!indices.has(dep)) {
        visit(dep);
        low.set(id, Math.min(low.get(id) as number, low.get(dep) as number));
      } else if (onStack.has(dep)) {
        low.set(id, Math.min(low.get(id) as number, indices.get(dep) as number));
      }
    }

    if (low.get(id) !== indices.get(id)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop() as string;
      onStack.delete(member);
      component.push(member);
    } while (member !== id);
    components.push(component.reverse());
  };

  for (const id of ids) {
    if (!indices.has(id)) visit(id);
  }
  return components;
}

export function buildTeamGraph(input: TeamGraphInput): TeamGraph {
  const { team, tasks, now } = input;
  const byId = new Map(tasks.map((task) => [task.boardTaskId, task]));
  const ids = tasks.map((task) => task.boardTaskId);

  // Existing dependencies form the traversal graph for cycles and layers.
  const next = new Map<string, string[]>();
  for (const task of tasks) {
    next.set(
      task.boardTaskId,
      task.dependsOn.filter((dep) => byId.has(dep)),
    );
  }

  const selfLoops = new Set(
    tasks
      .filter((task) => task.dependsOn.includes(task.boardTaskId))
      .map((task) => task.boardTaskId),
  );
  const cycles = stronglyConnected(ids, next).filter(
    (component) => component.length > 1 || selfLoops.has(component[0]),
  );
  const inCycle = new Set(cycles.flat());

  const missingByTask = new Map<string, string[]>();
  const invalid = new Set<string>();
  for (const task of tasks) {
    if (!task.dependsOnValid) invalid.add(task.boardTaskId);
    const missing = task.dependsOn.filter((dep) => !byId.has(dep));
    if (missing.length > 0) missingByTask.set(task.boardTaskId, missing);
  }

  // Unresolved starts at corrupt/missing/cyclic nodes and flows to dependents.
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!byId.has(dep)) continue;
      const list = dependents.get(dep) ?? [];
      list.push(task.boardTaskId);
      dependents.set(dep, list);
    }
  }
  const unresolved = new Set<string>();
  const queue: string[] = [];
  const markUnresolved = (id: string): void => {
    if (unresolved.has(id)) return;
    unresolved.add(id);
    queue.push(id);
  };
  for (const id of ids) {
    if (invalid.has(id) || missingByTask.has(id) || inCycle.has(id)) markUnresolved(id);
  }
  while (queue.length > 0) {
    const id = queue.shift() as string;
    for (const dependent of dependents.get(id) ?? []) markUnresolved(dependent);
  }

  const layerOf = new Map<string, number>();
  const layer = (id: string): number => {
    const known = layerOf.get(id);
    if (known !== undefined) return known;
    const deps = next.get(id) ?? [];
    const value = deps.length === 0 ? 0 : 1 + Math.max(...deps.map(layer));
    layerOf.set(id, value);
    return value;
  };

  const readyIds = new Set(
    readyTasks(
      tasks.map(
        (task): ReadyCandidate => ({
          id: task.boardTaskId,
          status: task.status,
          dependsOn: task.dependsOn,
          dependsOnValid: task.dependsOnValid,
          leaseUntil: task.leaseUntil,
          priority: task.priority,
          createdAt: task.createdAt,
        }),
      ),
      { now },
    ).map((task) => task.id),
  );

  const nodes: GraphNode[] = tasks.map((task) => {
    const nodeUnresolved = unresolved.has(task.boardTaskId);
    const dependencies: GraphDependency[] = task.dependsOn.map((dep) => {
      const present = byId.get(dep);
      return {
        id: dep,
        status: present ? present.status : null,
        present: present !== undefined,
      };
    });
    const missing = missingByTask.get(task.boardTaskId) ?? [];
    const waiting =
      !nodeUnresolved &&
      task.status === "backlog" &&
      task.dependsOnValid &&
      task.dependsOn.length > 0 &&
      missing.length === 0 &&
      task.dependsOn.some((dep) => byId.get(dep)?.status !== "done");
    return {
      id: task.boardTaskId,
      title: task.title,
      status: task.status,
      priority: task.priority,
      attempt: task.attempt,
      assignee: task.assignee ?? null,
      model: task.model ?? null,
      dependsOn: [...task.dependsOn],
      dependencies,
      dependsOnValid: task.dependsOnValid,
      layer: nodeUnresolved ? null : layer(task.boardTaskId),
      ready: readyIds.has(task.boardTaskId),
      waiting,
      unresolved: nodeUnresolved,
      missingDependencies: missing,
    };
  });

  const edges: GraphEdge[] = [];
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!byId.has(dep)) continue;
      edges.push({ from: dep, to: task.boardTaskId });
    }
  }

  const layers: string[][] = [];
  for (const node of nodes) {
    if (node.layer === null) continue;
    (layers[node.layer] ??= []).push(node.id);
  }

  const missingDependencies = [...missingByTask].map(([taskId, missing]) => ({
    taskId,
    missing,
  }));
  const invalidDependencies = [...invalid].map((taskId) => ({ taskId }));

  const diagnostics: GraphDiagnostic[] = [
    ...cycles.map((taskIds) => ({ code: "cycle" as const, teamId: team.teamId, taskIds })),
    ...missingDependencies.map(({ taskId, missing }) => ({
      code: "missing_dependency" as const,
      teamId: team.teamId,
      taskId,
      missing,
    })),
    ...invalidDependencies.map(({ taskId }) => ({
      code: "invalid_dependency_json" as const,
      teamId: team.teamId,
      taskId,
    })),
  ];

  return {
    teamId: team.teamId,
    name: team.name,
    status: team.status,
    nodes,
    edges,
    layers,
    ready: [...readyIds],
    waiting: nodes.filter((node) => node.waiting).map((node) => node.id),
    unresolved: [...unresolved],
    cycles,
    missingDependencies,
    invalidDependencies,
    diagnostics,
  };
}

/**
 * Projects an already built graph through a status filter. Ready, layers and
 * cycles were computed on the whole board; the projection only removes nodes
 * whose status is not in the filter, so the remaining nodes keep their flags
 * and hidden dependencies still count as present.
 */
export function projectGraph(graph: TeamGraph, statuses: string[] | undefined): TeamGraph {
  if (statuses === undefined) return graph;
  const visible = new Set(
    graph.nodes.filter((node) => statuses.includes(node.status)).map((node) => node.id),
  );
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => visible.has(node.id)),
    edges: graph.edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to)),
    layers: graph.layers
      .map((layer) => layer.filter((id) => visible.has(id)))
      .filter((layer) => layer.length > 0),
    ready: graph.ready.filter((id) => visible.has(id)),
    waiting: graph.waiting.filter((id) => visible.has(id)),
    unresolved: graph.unresolved.filter((id) => visible.has(id)),
  };
}

function depLabel(dep: GraphDependency, visible: ReadonlySet<string>): string {
  if (!dep.present) return `${dep.id} (missing)`;
  if (!visible.has(dep.id)) return `${dep.id} (hidden)`;
  return `${dep.id} [${dep.status}]`;
}

function nodeSuffix(node: GraphNode, visible: ReadonlySet<string>, inCycle: ReadonlySet<string>): string {
  if (node.status === "awaiting_spec") return "ждёт спеку";
  if (node.unresolved) {
    if (node.missingDependencies.length > 0) {
      return `missing: ${node.missingDependencies.join(", ")}`;
    }
    if (!node.dependsOnValid) return "битый depends_on_json";
    if (inCycle.has(node.id)) return "цикл";
    return "ждёт unresolved";
  }
  if (node.waiting) {
    const notDone = node.dependencies.filter((dep) => dep.present && dep.status !== "done");
    return `ждёт ${notDone.map((dep) => depLabel(dep, visible)).join(", ")}`;
  }
  const present = node.dependencies.filter((dep) => dep.present);
  if (present.length > 0) return `deps: ${present.map((dep) => depLabel(dep, visible)).join(", ")}`;
  return "";
}

/** Human-readable graph; one block per team, see SPEC §5.1. */
export function renderGraphText(graph: TeamGraph, statuses?: string[]): string {
  const lines: string[] = [`team ${graph.name} (${graph.teamId}) — ${graph.status}`];
  if (graph.nodes.length === 0) {
    lines.push(
      statuses !== undefined
        ? `  (no tasks match status ${statuses.join(", ")})`
        : "  (no tasks)",
    );
    return lines.join("\n");
  }

  const visible = new Set(graph.nodes.map((node) => node.id));
  const inCycle = new Set(graph.cycles.flat());
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const renderNode = (id: string): string => {
    const node = byId.get(id) as GraphNode;
    const suffix = nodeSuffix(node, visible, inCycle);
    return `  ${id} [${node.status}] ${node.title}${suffix ? ` — ${suffix}` : ""}`;
  };

  lines.push(`ready (${graph.ready.length}): ${graph.ready.join(", ")}`.trimEnd());
  for (let layer = 0; layer < graph.layers.length; layer += 1) {
    const ids = graph.layers[layer] ?? [];
    if (ids.length === 0) continue;
    lines.push(`layer ${layer}:`);
    for (const id of ids) lines.push(renderNode(id));
  }
  if (graph.waiting.length > 0) {
    lines.push(`waiting (${graph.waiting.length}): ждёт зависимости`);
    for (const id of graph.waiting) lines.push(renderNode(id));
  }
  if (graph.unresolved.length > 0) {
    lines.push(`unresolved (${graph.unresolved.length}):`);
    for (const id of graph.unresolved) lines.push(renderNode(id));
  }
  lines.push("mermaid:");
  lines.push("```mermaid");
  lines.push(renderGraphMermaid(graph));
  lines.push("```");
  return lines.join("\n");
}

/** Mermaid source: node ids are `n0`, `n1`, … so raw `bt-…` ids do not break parsers. */
export function renderGraphMermaid(graph: TeamGraph): string {
  const lines: string[] = ["flowchart TD"];
  const idOf = new Map<string, string>();
  graph.nodes.forEach((node, index) => {
    const id = `n${index}`;
    idOf.set(node.id, id);
    const label = `${node.id} ${node.title} (${node.status})`;
    lines.push(`  ${id}["${label.replace(/"/g, '\\"')}"]`);
  });
  for (const edge of graph.edges) {
    const from = idOf.get(edge.from);
    const to = idOf.get(edge.to);
    if (from !== undefined && to !== undefined) {
      lines.push(`  ${from} --> ${to}`);
    }
  }
  return lines.join("\n");
}

/** A team inside the graph JSON; team-level diagnostics are hoisted to the top. */
export interface BoardGraphTeam {
  teamId: string;
  name: string;
  status: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  layers: string[][];
  ready: string[];
  waiting: string[];
  unresolved: string[];
  cycles: string[][];
  missingDependencies: { taskId: string; missing: string[] }[];
}

export interface BoardGraph {
  version: number;
  generatedAt: string;
  boardCreated: boolean;
  teams: BoardGraphTeam[];
  diagnostics: GraphDiagnostic[];
}

/** The JSON team is the graph minus the diagnostics, which are collected per board. */
export function toGraphTeam(graph: TeamGraph): BoardGraphTeam {
  return {
    teamId: graph.teamId,
    name: graph.name,
    status: graph.status,
    nodes: graph.nodes,
    edges: graph.edges,
    layers: graph.layers,
    ready: graph.ready,
    waiting: graph.waiting,
    unresolved: graph.unresolved,
    cycles: graph.cycles,
    missingDependencies: graph.missingDependencies,
  };
}

export function toBoardGraph(teams: TeamGraph[], boardCreated: boolean): BoardGraph {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    boardCreated,
    teams: teams.map(toGraphTeam),
    diagnostics: teams.flatMap((team) => team.diagnostics),
  };
}
