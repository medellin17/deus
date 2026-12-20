import type { OpenCodeClient } from "./client.ts";
import { DEFAULT_HTTP_TIMEOUT_MS, sleepWithDeadline, withRequestDeadline } from "./http.ts";
import type { PlanAgent } from "./planner.ts";

type AgentInfo = Awaited<ReturnType<OpenCodeClient["agent"]["list"]>>["data"][number];

const INTERNAL_AGENTS = /^(compaction|title|summary)$/i;

/** A fresh location answers its first list calls empty while the server initializes it. */
const AGENT_LIST_RETRY_MS = 750;

/** The fields a team runner needs: the id it can assign and the model it uses. */
export interface AgentRef {
  id: string;
  /** The agent's own model as `provider/model#variant`, when it defines one. */
  model?: string;
}

function toPlanAgents(agents: AgentInfo[]): PlanAgent[] {
  const seen = new Set<string>();
  const result: PlanAgent[] = [];

  for (const agent of agents) {
    if (agent.hidden) continue;
    if (INTERNAL_AGENTS.test(agent.id)) continue;
    const key = agent.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ name: agent.id, description: agent.description, model: modelRef(agent.model) });
  }

  return result;
}

function modelRef(model: AgentInfo["model"]): string | undefined {
  if (!model) return undefined;
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

/** Every assignable agent, including hidden subagents, with its model. */
export function toAgentRefs(agents: AgentInfo[]): AgentRef[] {
  const seen = new Set<string>();
  const result: AgentRef[] = [];

  for (const agent of agents) {
    if (INTERNAL_AGENTS.test(agent.id)) continue;
    const key = agent.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ id: agent.id, model: modelRef(agent.model) });
  }

  return result;
}

/**
 * A directory can answer with an empty scoped agent list: observed for a fresh
 * project root and for an unused temp directory, while a directory the server
 * had answered for before returned the full list. The reason is not
 * established, so fall back to the server-wide default list and let the caller
 * fail when that is empty too.
 */
export interface ListAgentsOptions {
  signal?: AbortSignal;
  deadlineAt?: number;
  httpTimeoutMs?: number;
}

async function fetchAgents(
  client: OpenCodeClient,
  directory: string,
  options: ListAgentsOptions,
): Promise<AgentInfo[]> {
  const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_HTTP_TIMEOUT_MS;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const scoped = (
    await withRequestDeadline(
      options.signal,
      deadlineAt,
      httpTimeoutMs,
      "agent.list(scoped)",
      (signal) => client.agent.list({ location: { directory } }, { signal }),
    )
  ).data;
  if (toPlanAgents(scoped).length > 0) return scoped;
  const fallback = (
    await withRequestDeadline(
      options.signal,
      deadlineAt,
      httpTimeoutMs,
      "agent.list(default)",
      (signal) => client.agent.list(undefined, { signal }),
    )
  ).data;
  if (toPlanAgents(fallback).length > 0) return fallback;
  // Both lists were empty: observed live for a fresh location whose server
  // side is still initializing (the same directory answers fully a moment
  // later). One bounded retry, then the caller decides whether empty is fatal.
  await sleepWithDeadline(AGENT_LIST_RETRY_MS, options.signal, deadlineAt, "agent.list(retry)");
  return (
    await withRequestDeadline(
      options.signal,
      deadlineAt,
      httpTimeoutMs,
      "agent.list(retry)",
      (signal) => client.agent.list({ location: { directory } }, { signal }),
    )
  ).data;
}

export async function listAgentRefs(
  client: OpenCodeClient,
  directory: string,
  options: ListAgentsOptions = {},
): Promise<AgentRef[]> {
  return toAgentRefs(await fetchAgents(client, directory, options));
}

export async function listAgents(
  client: OpenCodeClient,
  directory: string,
  options: ListAgentsOptions = {},
): Promise<PlanAgent[]> {
  return toPlanAgents(await fetchAgents(client, directory, options));
}

export async function loadAgents(
  client: OpenCodeClient,
  directory: string,
  options: ListAgentsOptions = {},
): Promise<PlanAgent[]> {
  const agents = await listAgents(client, directory, options);
  if (agents.length === 0) {
    throw new Error(
      `no agents available for ${directory}: the server returned an empty agent list`,
    );
  }
  return agents;
}
