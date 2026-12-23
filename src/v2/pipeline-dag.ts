import { validatePlan, type Plan, type PlanAgent } from "./planner.ts";
import { READ_ONLY_RULES } from "./pipelines.ts";
import type {
  DagJoin,
  DagNodeStatus,
  DagPlan,
  PlanNode,
  PipelineStepDef,
} from "./types.ts";

/** Node cap for a DAG plan (SPEC D7). */
export const MAX_DAG_NODES = 16;

const MAX_TASK_CHARS = 4000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TOP_LEVEL_FIELDS = new Set(["goal", "nodes"]);
const NODE_FIELDS = new Set(["id", "agent", "mode", "task", "dependsOn", "join"]);
const TERMINAL_STATUSES: ReadonlySet<DagNodeStatus> = new Set([
  "succeeded",
  "failed",
  "blocked",
  "interrupted",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildChildren(nodes: PlanNode[]): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      const list = children.get(dep);
      if (list) {
        list.push(node.id);
      } else {
        children.set(dep, [node.id]);
      }
    }
  }
  return children;
}

/** Depth-first cycle detection; the error names the nodes on the cycle. */
function assertAcyclic(nodes: PlanNode[], children: Map<string, string[]>): void {
  const state = new Map<string, "open" | "done">();
  const path: string[] = [];

  const visit = (id: string): void => {
    const mark = state.get(id);
    if (mark === "done") {
      return;
    }
    if (mark === "open") {
      const cycle = [...path.slice(path.indexOf(id)), id];
      throw new Error(`plan.nodes contains a cycle: ${cycle.join(" -> ")}`);
    }
    state.set(id, "open");
    path.push(id);
    for (const child of children.get(id) ?? []) {
      visit(child);
    }
    path.pop();
    state.set(id, "done");
  };

  for (const node of nodes) {
    visit(node.id);
  }
}

/**
 * Validates a raw DAG plan. Fail-closed: the graph must be complete, acyclic
 * and joined correctly before the first session. Nodes cannot invent agents,
 * permissions or fields; join rules follow SPEC D2-D4. Without `agents` the
 * validation is structural only (agent names are kept as given).
 */
export function validateDagPlan(value: unknown, agents?: PlanAgent[]): DagPlan {
  if (!isRecord(value)) {
    throw new Error("plan must be a JSON object");
  }

  for (const key of Object.keys(value)) {
    if (!TOP_LEVEL_FIELDS.has(key)) {
      throw new Error(`unsupported field "${key}"`);
    }
  }

  if (typeof value.goal !== "string" || value.goal.trim().length === 0) {
    throw new Error("plan.goal must be a non-empty string");
  }

  if (!Array.isArray(value.nodes) || value.nodes.length === 0) {
    throw new Error("plan.nodes must be a non-empty array");
  }

  if (value.nodes.length > MAX_DAG_NODES) {
    throw new Error(`plan.nodes must contain at most ${MAX_DAG_NODES} nodes`);
  }

  const knownAgents = agents ?? [];
  const byName = new Map(knownAgents.map((agent) => [agent.name.toLowerCase(), agent.name]));
  const ids = new Set<string>();
  const nodes: PlanNode[] = [];

  for (let index = 0; index < value.nodes.length; index++) {
    const raw = value.nodes[index];
    const where = `plan.nodes[${index}]`;

    if (!isRecord(raw)) {
      throw new Error(`${where} must be an object`);
    }

    for (const key of Object.keys(raw)) {
      if (!NODE_FIELDS.has(key)) {
        throw new Error(`${where}: unsupported field "${key}"`);
      }
    }

    const id = raw.id;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw new Error(`${where}.id must be lowercase letters, digits and dashes (max 40 chars)`);
    }

    if (ids.has(id)) {
      throw new Error(`${where}.id is duplicated: ${id}`);
    }
    ids.add(id);

    if (raw.mode !== "analyze" && raw.mode !== "change") {
      throw new Error(`${where}.mode must be "analyze" or "change"`);
    }

    const dependsOn = raw.dependsOn;
    if (!Array.isArray(dependsOn) || dependsOn.some((dep) => typeof dep !== "string")) {
      throw new Error(`${where}.dependsOn must be an array of strings`);
    }

    if (dependsOn.includes(id)) {
      throw new Error(`${where}.dependsOn must not contain the node itself`);
    }

    if (new Set(dependsOn).size !== dependsOn.length) {
      throw new Error(`${where}.dependsOn must not contain duplicate ids`);
    }

    let join: DagJoin | undefined;
    if (raw.join === "concat" || raw.join === "synthesize") {
      join = raw.join;
    } else if (raw.join !== undefined) {
      throw new Error(`${where}.join must be "concat" or "synthesize"`);
    }

    if (join !== undefined) {
      if (dependsOn.length < 2) {
        throw new Error(`${where}.join requires at least 2 parents in dependsOn`);
      }
      if (join === "concat" && raw.mode !== "analyze") {
        throw new Error(`${where}.join "concat" is only allowed for mode "analyze"`);
      }
      if (join === "synthesize" && raw.mode !== "analyze") {
        throw new Error(`${where}.join "synthesize" is only allowed for mode "analyze"`);
      }
    } else if (dependsOn.length >= 2) {
      throw new Error(`${where}: multi-parent node needs join`);
    }

    let agent: string | undefined;
    if (raw.agent !== undefined) {
      if (typeof raw.agent !== "string") {
        throw new Error(`${where}.agent must be a string`);
      }
      if (join !== "concat" && raw.agent.trim().length === 0) {
        throw new Error(`${where}.agent must be a non-empty string`);
      }
      agent = raw.agent;
    } else if (join !== "concat") {
      throw new Error(`${where}.agent must be a non-empty string`);
    }

    if (agent !== undefined && agents) {
      const canonical = byName.get(agent.toLowerCase());
      if (!canonical) {
        throw new Error(
          `${where}.agent "${agent}" is not available. Available: ${knownAgents
            .map((item) => item.name)
            .join(", ")}`,
        );
      }
      agent = canonical;
    }

    let task: string | undefined;
    if (raw.task !== undefined) {
      if (typeof raw.task !== "string") {
        throw new Error(`${where}.task must be a string`);
      }
      if (join !== "concat") {
        if (raw.task.trim().length === 0) {
          throw new Error(`${where}.task must be a non-empty string`);
        }
        if (raw.task.length > MAX_TASK_CHARS) {
          throw new Error(`${where}.task must be at most ${MAX_TASK_CHARS} characters`);
        }
      }
      task = raw.task.trim();
    } else if (join !== "concat") {
      throw new Error(`${where}.task must be a non-empty string`);
    }

    const node: PlanNode = { id, mode: raw.mode, dependsOn: [...dependsOn] };
    if (agent !== undefined) {
      node.agent = agent;
    }
    if (task !== undefined) {
      node.task = task;
    }
    if (join !== undefined) {
      node.join = join;
    }
    nodes.push(node);
  }

  for (let index = 0; index < nodes.length; index++) {
    for (const dep of nodes[index].dependsOn) {
      if (!ids.has(dep)) {
        throw new Error(`plan.nodes[${index}].dependsOn references unknown node "${dep}"`);
      }
    }
  }

  const children = buildChildren(nodes);
  assertAcyclic(nodes, children);

  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    if (node.mode !== "change") {
      continue;
    }
    const seen = new Set<string>([node.id]);
    const queue = [node.id];
    let hasAnalyzeDescendant = false;
    for (let head = 0; head < queue.length; head++) {
      for (const child of children.get(queue[head]) ?? []) {
        if (seen.has(child)) {
          continue;
        }
        seen.add(child);
        if (byId.get(child)?.mode === "analyze") {
          hasAnalyzeDescendant = true;
        }
        queue.push(child);
      }
    }
    if (!hasAnalyzeDescendant) {
      throw new Error(`change node ${node.id} must be followed by an analyze node`);
    }
  }

  return { goal: value.goal.trim(), nodes };
}

/**
 * Splits a plan document into its two shapes: linear `{goal, steps}` (planner
 * plan) and DAG `{goal, nodes}`. Exactly one of the two must be present.
 */
export function parsePlanDocument(
  value: unknown,
  agents: PlanAgent[],
): { kind: "steps"; plan: Plan } | { kind: "dag"; plan: DagPlan } {
  if (!isRecord(value)) {
    throw new Error("plan must be a JSON object");
  }

  const hasSteps = value.steps !== undefined;
  const hasNodes = value.nodes !== undefined;

  if (hasSteps && hasNodes) {
    throw new Error("plan must contain either steps or nodes, not both");
  }

  if (hasNodes) {
    return { kind: "dag", plan: validateDagPlan(value, agents) };
  }

  if (hasSteps) {
    return { kind: "steps", plan: validatePlan(value, agents) };
  }

  throw new Error("plan must contain either steps or nodes");
}

/** Node status map keyed by node id; a missing key means pending. */
export type DagStatuses = Record<string, DagNodeStatus>;

/**
 * Nodes that may start now: status pending or absent and every parent already
 * succeeded. The order follows `plan.nodes`.
 */
export function dagReadySet(plan: DagPlan, statuses: DagStatuses): PlanNode[] {
  return plan.nodes.filter((node) => {
    const status = statuses[node.id];
    if (status !== undefined && status !== "pending") {
      return false;
    }
    return node.dependsOn.every((dep) => statuses[dep] === "succeeded");
  });
}

/**
 * Propagates blocking to the fixed point: a pending/absent node with a failed
 * or blocked parent becomes blocked. Other statuses are kept as given.
 */
export function dagPropagateBlocked(plan: DagPlan, statuses: DagStatuses): DagStatuses {
  const result: DagStatuses = { ...statuses };
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of plan.nodes) {
      const status = result[node.id];
      if (status !== undefined && status !== "pending") {
        continue;
      }
      if (node.dependsOn.some((dep) => result[dep] === "failed" || result[dep] === "blocked")) {
        result[node.id] = "blocked";
        changed = true;
      }
    }
  }
  return result;
}

/**
 * Next wave: a ready change runs alone (SPEC D6); otherwise up to `cap` ready
 * nodes in plan order. A non-number or NaN parallel falls back to 1.
 */
export function dagSelectWave(plan: DagPlan, statuses: DagStatuses, parallel: number): PlanNode[] {
  const ready = dagReadySet(plan, statuses);
  const change = ready.find((node) => node.mode === "change");
  if (change) {
    return [change];
  }
  const cap =
    typeof parallel === "number" && !Number.isNaN(parallel)
      ? Math.max(1, Math.min(MAX_DAG_NODES, Math.floor(parallel)))
      : 1;
  return ready.slice(0, cap);
}

/** True when every node has a terminal status; a missing status is pending. */
export function dagIsTerminal(plan: DagPlan, statuses: DagStatuses): boolean {
  return plan.nodes.every((node) => TERMINAL_STATUSES.has(statuses[node.id] ?? "pending"));
}

/**
 * Parent artifacts for a join node, in `dependsOn` order: `## <id>` sections
 * separated by a blank line. Parents with empty text are skipped; when nothing
 * remains the result is "".
 */
export function dagParentsContext(
  plan: DagPlan,
  node: PlanNode,
  textOf: (id: string) => string,
): string {
  const sections: string[] = [];
  for (const id of node.dependsOn) {
    const text = textOf(id).trim();
    if (text.length === 0) {
      continue;
    }
    sections.push(`## ${id}\n\n${text}`);
  }
  return sections.join("\n\n");
}

/**
 * Maps a plan node to a pipeline step: analyze is read-only, change gets the
 * gate and requireChanges; a join node without an agent runs as "join".
 */
export function planNodeToStep(node: PlanNode): PipelineStepDef {
  return {
    id: node.id,
    agent: node.agent ?? "join",
    task: node.task ?? "",
    permissions: node.mode === "analyze" ? READ_ONLY_RULES : undefined,
    gate: node.mode === "change",
    requireChanges: node.mode === "change",
  };
}