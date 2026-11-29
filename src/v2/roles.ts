import type { PlanAgent } from "./planner.ts";
import { READ_ONLY_RULES } from "./pipelines.ts";
import type { AgentRegistry } from "./registry.ts";
import type { PermissionRule } from "./types.ts";

export const STACK_ROLES = ["architect", "planner", "reviewer", "implementer", "verifier"] as const;

export type StackRole = (typeof STACK_ROLES)[number];

export function isStackRole(value: string): value is StackRole {
  return (STACK_ROLES as readonly string[]).includes(value);
}

export function assertStackRole(value: string, agentId = value): StackRole {
  if (!isStackRole(value)) {
    throw new Error(`agent "${agentId}" has unknown stack role "${value}"`);
  }
  return value;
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
): Record<StackRole, string> {
  const byName = new Map(agents.map((agent) => [agent.name.toLowerCase(), agent.name]));
  const resolved = {} as Record<StackRole, string>;

  for (const role of STACK_ROLES) {
    const agentId = byName.get(role);
    if (agentId === undefined) {
      throw new Error(`stack role agent "${role}" is not available`);
    }
    const record = registry?.get(agentId);
    if (record !== undefined) assertStackRole(record.role, agentId);
    resolved[role] = agentId;
  }

  return resolved;
}
