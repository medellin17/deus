import type { PlanAgent } from "./planner.ts";
import { READ_ONLY_RULES } from "./pipelines.ts";
import type { AgentRegistry } from "./registry.ts";
import type { PermissionRule } from "./types.ts";

export const STACK_ROLES = ["architect", "planner", "reviewer", "implementer", "verifier"] as const;

export type StackRole = (typeof STACK_ROLES)[number];

/** Five fixed roles plus an optional mechanical executor. */
export type StackAgents = Record<StackRole, string> & {
  implementerLocal?: string;
  implementerLocalModel?: string;
};

export const IMPLEMENTER_LOCAL = "implementer-local";

export function isStackRole(value: string): value is StackRole {
  return (STACK_ROLES as readonly string[]).includes(value);
}

export function assertStackRole(value: string, agentId = value): StackRole {
  if (!isStackRole(value)) {
    throw new Error(`agent "${agentId}" has unknown stack role "${value}"`);
  }
  return value;
}

/**
 * Required stack roles absent from a live agent list (case-insensitive). The
 * optional `implementer-local` is deliberately excluded: its absence must not
 * trigger a re-discovery.
 */
export function missingStackRoles(plan: ReadonlyArray<Pick<PlanAgent, "name">>): string[] {
  const names = new Set(plan.map((agent) => agent.name.toLowerCase()));
  return STACK_ROLES.filter((role) => !names.has(role));
}

/** Stack documents are written by the runner; only implementation may edit. */
export function stackPermissions(role: StackRole): PermissionRule[] | undefined {
  return role === "implementer" ? undefined : READ_ONLY_RULES;
}

/**
 * Resolves the live agent id for each stack role and checks optional local role
 * metadata. Global agent definitions are valid; target projects need no copies.
 */
export function resolveStackAgents(
  agents: PlanAgent[],
  registry?: AgentRegistry,
): StackAgents {
  const byName = new Map(agents.map((agent) => [agent.name.toLowerCase(), agent]));
  const resolved = {} as StackAgents;

  for (const role of STACK_ROLES) {
    const agent = byName.get(role);
    if (agent === undefined) {
      throw new Error(`stack role agent "${role}" is not available`);
    }
    const record = registry?.get(agent.name);
    if (record !== undefined) assertStackRole(record.role, agent.name);
    resolved[role] = agent.name;
  }

  const local = byName.get(IMPLEMENTER_LOCAL);
  if (local !== undefined) {
    resolved.implementerLocal = local.name;
    if (local.model !== undefined) resolved.implementerLocalModel = local.model;
  }

  return resolved;
}
