import fs from "node:fs";
import path from "node:path";

import type { AgentRef } from "./agents.ts";
import { BoardError } from "./board.ts";
import type { Board, BoardEvent, BoardStatus, BoardTask, Verification } from "./board.ts";
import {
  listTeamTasks,
  readyTasks,
  type ReadyCandidate,
} from "./board-ready.ts";
import {
  CardCheckpointError,
  CardConflictError,
  cardDirFor,
  initCard,
  readCard,
  updateCard,
  type CardCheckpoint,
  type CardSnapshot,
  type CardUsage,
} from "./card-checkpoint.ts";
import { assertCardDocumentsUnchanged, runCardStack } from "./card-stack.ts";
import type { OpenCodeClient } from "./client.ts";
import type { TeamPeerContext } from "./config.ts";
import { SessionExecutor, type SessionExecutorOptions } from "./executor.ts";
import { applyBaseline, runGate } from "./gate.ts";
import {
  branchDiff,
  branchExists,
  branchesMatching,
  headIs,
  commitWorktree,
  createBranch,
  deleteBranch,
  mergeBranch,
  isAncestor,
  listFiles,
  resetKeeping,
  revParse,
  worktreeStatus,
} from "./gitflow.ts";
import {
  createLeadAdvisor,
  gateFromVerification,
  mergeFromVerification,
  type LeadAdvisor,
  type LeadDecision,
} from "./lead.ts";
import {
  buildFinalGateReport,
  finalGateDecision,
  headMovedDuringGate,
  nextFinalGate,
  verdictOf,
  writeFinalGateReport,
  type FinalGateVerdict,
} from "./final-gate.ts";
import { acquireProjectLock, clearCrashMarker, readCrashMarker } from "./lock.ts";
import { assertModelRef, resolveStepModel, type ModelProfile } from "./model.ts";
import { buildPeerContext, shortRunId } from "./peer-context.ts";
import type { PermissionPolicy } from "./permissions.ts";
import { detectPartialPlanSet } from "./plan-board-guard.ts";
import { isCostKnown, preflightCostCap } from "./pricing.ts";
import {
  addAgentUsage,
  agentBudgetError,
  clampBudget,
  emptyAgentUsage,
  loadRegistry,
  usageOf,
  type AgentPolicies,
  type AgentUsage,
} from "./registry.ts";
import { readRunBaseline, recordStepSession, writeRunBaseline } from "./sessions.ts";
import {
  loadTeamRun,
  writeTeamRecord,
  TeamRecordError,
  type TeamRunRecord,
  type TeamRunStatus,
  type TeamRunSummary,
  type TeamTaskRecord,
} from "./team-state.ts";
import type { StackAgents } from "./roles.ts";
import { resolveImplementerModel } from "./stack-card.ts";
import type {
  CheckCommand,
  Executor,
  GateResult,
  PipelineStepDef,
} from "./types.ts";
import { prepareWorkdir, removeWorkdir } from "./worktree.ts";

export const DEFAULT_MAX_PARALLEL = 3;
export const MAX_PARALLEL = 8;
/** A task that keeps coming back is stopped instead of looping forever. */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** Hard ceiling for the auto-lead loop; each round is a full pool of agents. */
export const MAX_ROUNDS = 9;

/** Errors that are the operator's fault, reported as `error: <code>: <text>`. */
export class TeamError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TeamError";
  }
}

export interface CodingTeamOptions {
  projectDir: string;
  teamId: string;
  /** Must match `^run-[0-9A-Za-z]+$`: it names the run directory and branch. */
  runId: string;
  /** Continue a checkpointed run with the same id instead of starting fresh. */
  resume?: boolean;
  model: string;
  checks: CheckCommand[];
  /** Passive peer snapshot for worker prompts; "off" keeps today's prompt. */
  peerContext?: TeamPeerContext;
  /** Board actor for every mutation the runner performs. */
  actor?: string;
  /** Agent that writes the code; a task assignee takes precedence. */
  agent?: string;
  /** Live agents used to validate assignees and resolve their models. */
  agents?: AgentRef[];
  /** An explicit --model must win over task and agent model overrides. */
  modelExplicit?: boolean;
  /** Permission policy for worker sessions; defaults to the built-in policy. */
  policy?: PermissionPolicy;
  /** Agent workspace and budget policies from the run's registry. */
  policies?: AgentPolicies;
  maxParallel?: number;
  /** Attempts a task may have before the runner blocks it. */
  maxAttempts?: number;
  timeoutMs: number;
  /** Keep the worktree and branch after a successful merge. */
  keepWorktrees?: boolean;
  /** Explicit task list; otherwise every ready task of the team is taken. */
  taskIds?: string[];
  /** Let a tool-less advisor decide rework/escalate for failed tasks. */
  autoLead?: boolean;
  /** Pools per run, including the first one. Defaults to maxAttempts, capped. */
  maxRounds?: number;
  /** Stop the run (and the loop) once the total cost reaches this. */
  maxCost?: number;
  /** Board actor for the advisor's decisions. */
  leadActor?: string;
  /** Agent for the advisor session; it runs under deny-all permissions. */
  leadAgent?: string;
  /** Test seam: replaces the model call with a decision function. */
  advisor?: LeadAdvisor;
  /** Test seam: replaces the session executor. */
  executor?: Executor;
  /**
   * Phase 2a card-stack wiring. Presence enables `flow=stack|stack_strict`;
   * the CLI deliberately does not pass it in 2a, so a live stack run is an
   * `invalid_input` until the phase that can execute it ships.
   */
  cardStack?: {
    agents: StackAgents;
    executor: Executor;
    modelFor: (step: PipelineStepDef) => string;
  };
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface TaskRunResult {
  boardTaskId: string;
  title: string;
  status: "merged" | "review" | "blocked" | "error" | "skipped";
  boardStatus?: BoardStatus;
  /** Effective worker agent for this attempt. */
  agent?: string;
  /** Effective worker model for this attempt. */
  model?: string;
  branch?: string;
  workDir?: string;
  commit?: string;
  sessionID?: string;
  gate?: GateResult;
  verification?: Verification;
  cost?: number;
  costKnown?: boolean;
  reason?: string;
  /** How the auto-lead closed this task, when it ran. */
  lead?: { decision: LeadDecision["decision"]; reason: string };
}

/** 0 — everything done, 2 — work left for a human, 1 — infrastructure error. */
export function teamExitCode(result: TeamRunResult): number {
  if (result.finalGate?.status === "failed") return 1;
  if (result.errors > 0) return 1;
  // A cost cap is a runner-side stop, like the pipeline's own cap.
  if (result.costCapped) return 1;
  // An unverified tree is work left, but only after the runner's own errors.
  if (result.finalGate?.status === "skipped" && result.finalGate.reason !== "head unchanged") {
    return 2;
  }
  if (result.review + result.blocked > 0) return 2;
  // An interrupted run did not finish the queue: that is work left, not success.
  if (result.tasks.some((task) => task.reason === "interrupted")) return 2;
  if (result.tasks.some((task) => task.reason?.startsWith("returned for rework"))) return 2;
  if (result.waiting > 0) return 2;
  // A card parked for a human spec is work left too, but only after the runner
  // itself is healthy: errors and the cost cap above still win.
  if (result.awaitingSpec > 0) return 2;
  return 0;
}

export interface TeamRunResult {
  runId: string;
  tasks: TaskRunResult[];
  merged: number;
  review: number;
  blocked: number;
  errors: number;
  skipped: number;
  /** Tasks of the team still waiting for their turn after the run. */
  waiting: number;
  /** Tasks parked in `awaiting_spec`: a human pause, not part of `waiting`. */
  awaitingSpec: number;
  /** Pools actually executed. */
  rounds: number;
  /** Part of `cost` spent on the advisor. */
  leadCost: number;
  leadCostKnown: boolean;
  /** Aggregate knowledge of worker and advisor spend. */
  costKnown: boolean;
  /** The run stopped because it reached `maxCost`. */
  costCapped: boolean;
  /** Verdict of the final gate on the exit tree; filled by the runner on exit. */
  finalGate?: FinalGateVerdict;
  cost: number;
}

/** `${stackRun}/${taskId}/${index}` is the only usage-key shape cards write. */
const APPLIED_USAGE_KEY = /^(run-[A-Za-z0-9]+)\/(bt-[A-Za-z0-9]+)\/\d+$/;

export interface AppliedUsageKeyParts {
  stackRun: string;
  taskId: string;
}

/** Scope of applied keys (Minor 4): a key without a taskId is corruption. */
export function parseAppliedUsageKey(key: string): AppliedUsageKeyParts {
  const match = APPLIED_USAGE_KEY.exec(key);
  if (match === null) {
    throw new TeamRecordError(
      "invalid_checkpoint",
      `applied usage key ${key} is not a valid card usage key`,
    );
  }
  return { stackRun: match[1], taskId: match[2] };
}

/**
 * The mutable part of a run's cost state. Reconciliation is pure: callers get
 * a new state and decide when to persist it (one `writeTeamRecord`).
 */
export interface LedgerReconcileState {
  appliedKeys: ReadonlySet<string>;
  workCost: number;
  workCostKnown: boolean;
  agentUsage: Record<string, AgentUsage>;
  pendingByAgent: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface LedgerReconcileResult {
  appliedKeys: Set<string>;
  workCost: number;
  workCostKnown: boolean;
  agentUsage: Record<string, AgentUsage>;
  pendingByAgent: Map<string, Set<string>>;
  /** Unresolved pending keys across agents; any > 0 makes the run unknown. */
  unresolvedPending: number;
}

function pendingCount(pendingByAgent: ReadonlyMap<string, ReadonlySet<string>>): number {
  let count = 0;
  for (const keys of pendingByAgent.values()) count += keys.size;
  return count;
}

/**
 * Pure `card.json → team.json` transition (§7.2, §1.4 п.1/6/8):
 *  - complete known: add the delta and the agent session, mark the key applied;
 *  - complete unknown: no money, mark the agent/run unknown, key applied;
 *  - pending: mark the agent unresolved, never touch `agentUsage`, no key;
 *  - a later complete of the same key clears the pending marker.
 * Applied keys present in `entries` are skipped; matching against the wider
 * applied set (including unselected tasks) is `recomputeCardKnown`'s job.
 */
export function reconcileLedger(
  state: LedgerReconcileState,
  entries: ReadonlyArray<CardUsage>,
): LedgerReconcileResult {
  const appliedKeys = new Set(state.appliedKeys);
  const agentUsage: Record<string, AgentUsage> = {};
  for (const [agent, usage] of Object.entries(state.agentUsage)) {
    agentUsage[agent] = { ...usage };
  }
  const pendingByAgent = new Map<string, Set<string>>();
  for (const [agent, keys] of state.pendingByAgent) pendingByAgent.set(agent, new Set(keys));

  let workCost = state.workCost;
  let workCostKnown = state.workCostKnown;

  const clearPending = (agent: string, key: string): void => {
    const set = pendingByAgent.get(agent);
    if (set === undefined) return;
    set.delete(key);
    if (set.size === 0) pendingByAgent.delete(agent);
  };

  for (const entry of entries) {
    if (entry.state === "pending") {
      if (appliedKeys.has(entry.usageKey)) {
        throw new TeamRecordError(
          "invalid_checkpoint",
          `pending usage key ${entry.usageKey} is already applied`,
        );
      }
      const set = pendingByAgent.get(entry.agent) ?? new Set<string>();
      set.add(entry.usageKey);
      pendingByAgent.set(entry.agent, set);
      continue;
    }

    if (appliedKeys.has(entry.usageKey)) {
      // Already counted; a genuine unknown still keeps the run unknown.
      if (entry.costKnown !== true) workCostKnown = false;
      continue;
    }

    clearPending(entry.agent, entry.usageKey);
    if (entry.costKnown === true) {
      workCost += entry.cost ?? 0;
      addAgentUsage(agentUsage, entry.agent, entry.cost ?? 0, true);
    } else {
      workCostKnown = false;
      addAgentUsage(agentUsage, entry.agent, undefined, false);
    }
    appliedKeys.add(entry.usageKey);
  }

  return {
    appliedKeys,
    workCost,
    workCostKnown,
    agentUsage,
    pendingByAgent,
    unresolvedPending: pendingCount(pendingByAgent),
  };
}

export interface CapDecisionInput {
  /** Aggregate spend: prior ledger + current run + lead. */
  spent: number;
  /** False while any prior/current spend is unknown or pending. */
  costKnown: boolean;
  /** `undefined` means no cap is configured: nothing to enforce. */
  cap: number | undefined;
}

export interface CapDecision {
  allowed: boolean;
  /** Why a capped run must not start or continue work. */
  stopReason?: string;
}

/**
 * Pure cap gate over the aggregate spend (S3, §9.4, A4/A5): a configured cap
 * stops when the aggregate is unknown or already at/over the limit.
 */
export function capDecision(input: CapDecisionInput): CapDecision {
  const { spent, costKnown, cap } = input;
  if (cap === undefined) return { allowed: true };
  if (!costKnown) {
    return {
      allowed: false,
      stopReason: "cost is unknown; --max-cost cannot be enforced safely",
    };
  }
  if (spent >= cap) {
    return {
      allowed: false,
      stopReason: `cost cap reached (~$${spent.toFixed(4)} >= $${cap.toFixed(4)})`,
    };
  }
  return { allowed: true };
}

/** A selected stack task whose durable card ledger the run must raise. */
export interface PriorLedgerTask {
  taskId: string;
  stackRun: string;
}

/** A read prior card ledger, keyed by its own task/run identity. */
export interface PriorLedgerCard {
  taskId: string;
  stackRun: string;
  usage: CardUsage[];
}

/**
 * Run-level prior import (M1/M5, §9.4): merge the ledgers of the selected
 * stack tasks and apply them in one `reconcileLedger` pass, so a new run counts
 * a previous run's spend exactly once. A card that does not belong to its task
 * or a duplicate card is corruption, never a silent skip.
 */
export function applyPriorLedgers(
  tasks: ReadonlyArray<PriorLedgerTask>,
  cards: ReadonlyArray<PriorLedgerCard>,
  state: LedgerReconcileState,
): LedgerReconcileResult {
  const selected = new Set(tasks.map((task) => `${task.stackRun}/${task.taskId}`));
  const byTask = new Map<string, PriorLedgerCard>();
  for (const card of cards) {
    const id = `${card.stackRun}/${card.taskId}`;
    if (byTask.has(id)) {
      throw new TeamRecordError(
        "invalid_checkpoint",
        `prior card ${id} is listed more than once`,
      );
    }
    if (!selected.has(id)) {
      throw new TeamRecordError(
        "invalid_checkpoint",
        `prior card ${id} does not belong to a selected stack task`,
      );
    }
    byTask.set(id, card);
  }

  const merged: CardUsage[] = [];
  for (const task of tasks) {
    const card = byTask.get(`${task.stackRun}/${task.taskId}`);
    if (card === undefined) continue;
    merged.push(...card.usage);
  }
  return reconcileLedger(state, merged);
}

/**
 * Card-side knownness (M3): every applied key must have a matching complete
 * entry in the referenced cards (including unselected tasks, Minor 4); any
 * pending entry leaves the card part unknown. Missing/mismatch is corruption,
 * not a silent `false`.
 */
export function recomputeCardKnown(
  appliedKeys: Iterable<string>,
  ledgers: ReadonlyArray<ReadonlyArray<CardUsage>>,
): boolean {
  const entries = ledgers.flat();
  const byKey = new Map(entries.map((entry) => [entry.usageKey, entry]));
  let known = true;
  for (const key of appliedKeys) {
    const entry = byKey.get(key);
    if (entry === undefined || entry.state !== "complete") {
      throw new TeamRecordError(
        "invalid_checkpoint",
        `applied usage key ${key} has no matching complete card entry`,
      );
    }
    if (entry.costKnown !== true) known = false;
  }
  for (const entry of entries) {
    if (entry.state === "pending") known = false;
  }
  return known;
}

/**
 * Non-card knownness (Major 3): a session/lead unknown persisted in
 * `agentUsage` stays unknown; a card-ledger recompute must not erase it.
 */
export function persistedAgentUsageKnown(
  agentUsage: Readonly<Record<string, AgentUsage>>,
): boolean {
  return Object.values(agentUsage).every((usage) => usage.costKnown === true);
}

/** A per-agent view that is unknown while any pending key is unresolved (M2). */
export function usageForAgent(
  agentUsage: Readonly<Record<string, AgentUsage>>,
  pendingByAgent: ReadonlyMap<string, ReadonlySet<string>>,
  agent: string,
): AgentUsage | undefined {
  const usage = agentUsage[agent];
  const unresolved = (pendingByAgent.get(agent)?.size ?? 0) > 0;
  if (unresolved) {
    return { cost: usage?.cost ?? 0, sessions: usage?.sessions ?? 0, costKnown: false };
  }
  return usage;
}

/** The agent and model one task runs with, resolved before any session. */
export interface TaskSettings {
  agent: string;
  model: string;
}

/**
 * The board stores the claim holder in `assignee`, so a task claimed by this
 * run carries the runner's actor there. That value is bookkeeping, not a role;
 * only a live agent id is taken as the worker.
 */
export function resolveTaskAgent(options: {
  task: Pick<BoardTask, "boardTaskId" | "assignee">;
  fallback: string;
  actor: string;
  known?: ReadonlySet<string>;
}): string {
  const assignee = options.task.assignee?.trim();
  if (!assignee) return options.fallback;
  if (options.known === undefined || options.known.has(assignee)) return assignee;
  if (assignee === options.actor) return options.fallback;
  const available = options.known.size > 0 ? [...options.known].sort().join(", ") : "none";
  throw new TeamError(
    "unknown_agent",
    `task ${options.task.boardTaskId} is assigned to unknown agent "${assignee}"; available agents: ${available}`,
  );
}

/**
 * The worker `assignee` a stack card carries: `Board.claim` writes the team
 * lead's actor id into `assignee` as bookkeeping, so an assignee equal to the
 * run actor is not a worker override (SPEC §8.3 п.8). Any other value is a real
 * worker assignment and is validated by the caller.
 */
export function workerAssignee(assignee: string | undefined, actor: string): string | undefined {
  const value = assignee?.trim();
  if (value === undefined || value.length === 0) return undefined;
  if (value === actor) return undefined;
  return value;
}

/**
 * `--model` → task model → the agent's own model → run model. A task override
 * must not survive an explicit --model: the operator asked for one model.
 */
export function resolveTaskModel(options: {
  task: Pick<BoardTask, "model">;
  agent: string;
  runModel: string;
  modelExplicit?: boolean;
  agents?: readonly AgentRef[];
}): string {
  if (options.modelExplicit) return assertModelRef(options.runModel, "--model");
  if (options.task.model !== undefined) {
    return assertModelRef(options.task.model, "task model");
  }
  const agentModel = options.agents?.find((agent) => agent.id === options.agent)?.model;
  if (agentModel !== undefined) {
    return assertModelRef(agentModel, `agent ${options.agent} model`);
  }
  return assertModelRef(options.runModel, "run model");
}

/** One task's agent and model, with model-reference errors as team errors. */
function taskSettings(
  task: BoardTask,
  options: Pick<CodingTeamOptions, "model" | "modelExplicit" | "agents">,
  context: { fallback: string; actor: string; known?: ReadonlySet<string> },
): TaskSettings {
  const agent = resolveTaskAgent({
    task,
    fallback: context.fallback,
    actor: context.actor,
    known: context.known,
  });
  try {
    return {
      agent,
      model: resolveTaskModel({
        task,
        agent,
        runModel: options.model,
        modelExplicit: options.modelExplicit,
        agents: options.agents,
      }),
    };
  } catch (error) {
    throw new TeamError(
      "invalid_input",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Availability and cost preflight for a stack card: all stack roles and the
 * effective implementer model must be known before the board is claimed, and
 * with a cap every one of them must have a known price. It never mutates the
 * board, worktree or card.
 */
export function assertStackAvailability(
  task: BoardTask,
  options: Pick<CodingTeamOptions, "agents" | "model" | "modelExplicit" | "maxCost">,
  agents: StackAgents,
  modelFor: (step: PipelineStepDef) => string,
  actor: string,
): void {
  const roleAgents = [
    agents.architect,
    agents.planner,
    agents.reviewer,
    agents.implementer,
    agents.verifier,
  ];
  if (agents.implementerLocal !== undefined) roleAgents.push(agents.implementerLocal);

  const assignee = workerAssignee(task.assignee, actor);
  const cardModel = task.model?.trim();
  if (cardModel !== undefined && cardModel.length > 0) {
    try {
      assertModelRef(cardModel, "task model");
    } catch (error) {
      throw new TeamError(
        "invalid_input",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const agentModels: Record<string, string | undefined> = {};
  if (options.agents !== undefined) {
    for (const agent of options.agents) {
      if (agent.model !== undefined) agentModels[agent.id] = agent.model;
    }
  }

  const routeAgent =
    assignee !== undefined && assignee.length > 0 ? assignee : agents.implementer;
  const effective = resolveImplementerModel({
    modelExplicit: options.modelExplicit,
    runModel: options.model,
    cardModel: cardModel !== undefined && cardModel.length > 0 ? cardModel : undefined,
    agent: routeAgent,
    agentModels,
  });

  const localSelectable =
    agents.implementerLocal !== undefined &&
    !options.modelExplicit &&
    (cardModel === undefined || cardModel.length === 0) &&
    (assignee === undefined || assignee.length === 0);
  let localModel: string | undefined;
  if (localSelectable) {
    localModel = resolveImplementerModel({
      runModel: options.model,
      agent: agents.implementerLocal ?? "implementer-local",
      local: true,
      localModel: agents.implementerLocalModel,
    });
  }

  if (options.agents !== undefined) {
    const knownAgents = new Set(options.agents.map((agent) => agent.id));
    const knownModels = new Set<string>([options.model]);
    for (const agent of options.agents) {
      if (agent.model !== undefined) knownModels.add(agent.model);
    }

    for (const id of roleAgents) {
      if (!knownAgents.has(id)) {
        throw new TeamError(
          "invalid_input",
          `stack role agent "${id}" is not available; available agents: ${[...knownAgents].sort().join(", ")}`,
        );
      }
    }
    if (
      assignee !== undefined &&
      assignee.length > 0 &&
      !knownAgents.has(assignee)
    ) {
      throw new TeamError(
        "invalid_input",
        `task ${task.boardTaskId} is assigned to unknown agent "${assignee}"; available agents: ${[...knownAgents].sort().join(", ")}`,
      );
    }
    if (effective === undefined || !knownModels.has(effective)) {
      throw new TeamError(
        "invalid_input",
        `effective implementer model "${effective ?? "unknown"}" is not known; known models: ${[...knownModels].sort().join(", ")}`,
      );
    }
    if (localModel !== undefined && !knownModels.has(localModel)) {
      throw new TeamError(
        "invalid_input",
        `local implementer model "${localModel}" is not known; known models: ${[...knownModels].sort().join(", ")}`,
      );
    }
  }

  if (options.maxCost !== undefined) {
    const models: string[] = [];
    const roleSteps: Array<[string, string]> = [
      ["architect", agents.architect],
      ["planner", agents.planner],
      ["reviewer", agents.reviewer],
      ["implementer", agents.implementer],
      ["verifier", agents.verifier],
    ];
    for (const [role, agent] of roleSteps) {
      // Synthetic role ids keep dynamic `card-plan-<id>`/`card-plan-review-<id>`
      // covered: those steps have no static stepModels key.
      models.push(modelFor({ id: role, agent, task: "" }));
    }
    const realSteps: Array<[string, string]> = [
      ["discover", agents.architect],
      ["plan", agents.planner],
      ["plan-review", agents.reviewer],
      ["close", agents.implementer],
      ["verify", agents.verifier],
    ];
    for (const [id, agent] of realSteps) {
      // The real ids executor/ledger use, so a stepModels override is priced.
      models.push(modelFor({ id, agent, task: "" }));
    }
    if (localSelectable) {
      models.push(
        modelFor({
          id: "implementer",
          agent: agents.implementerLocal ?? "implementer-local",
          task: "",
        }),
      );
      if (localModel !== undefined) models.push(localModel);
    }
    if (effective !== undefined) models.push(effective);
    try {
      preflightCostCap(options.maxCost, models, `stack card ${task.boardTaskId}`);
    } catch (error) {
      throw new TeamError(
        "invalid_input",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

/** Validates every team task before the run claims or starts any session. */
function planTeamTasks(
  board: Board,
  options: Pick<
    CodingTeamOptions,
    "teamId" | "agent" | "actor" | "model" | "modelExplicit" | "agents"
  >,
): Map<string, TaskSettings> {
  const known =
    options.agents === undefined
      ? undefined
      : new Set(options.agents.map((agent) => agent.id));
  const fallback = options.agent ?? "build";
  const actor = options.actor ?? "team";
  const settings = new Map<string, TaskSettings>();

  for (const task of listTeamTasks(board, options.teamId)) {
    // Stack cards have no worker assignee/model in 2a: their roles come from
    // the stack profile and are validated by the stack path, not here.
    if (task.flow !== "session") continue;
    // Only tasks this run can still pick up: a finished task with an old
    // assignee must not block the whole team, `running` is recovered rather
    // than re-run, and `blocked` needs an explicit human retry first.
    if (task.status !== "backlog" && task.status !== "claimed" && task.status !== "review") {
      continue;
    }
    settings.set(
      task.boardTaskId,
      taskSettings(task, options, { fallback, actor, known }),
    );
  }

  return settings;
}

/**
 * The single stack model resolver: profile/stepModels/registry are resolved by
 * `resolveStepModel`, so preflight, `SessionExecutor`, card-stack and the ledger
 * all see the same model. The CLI/C8 path injects this as the required
 * `cardStack.modelFor`; there is no implicit fallback.
 */
export function stackModelFor(
  options: Pick<CodingTeamOptions, "projectDir" | "model" | "modelExplicit"> & {
    stepModels?: Record<string, string>;
    profile?: ModelProfile;
  },
): (step: PipelineStepDef) => string {
  const registry = loadRegistry(options.projectDir);
  return (step) =>
    resolveStepModel({
      step,
      explicitModel: options.modelExplicit ? options.model : undefined,
      stepModels: options.stepModels,
      profile: options.profile,
      registry,
      fallback: options.model,
    });
}

/** Kept separate from the run loop so the wiring is provable in tests. */
export function teamSessionOptions(
  options: Pick<CodingTeamOptions, "model" | "policy" | "policies">,
): SessionExecutorOptions {
  return {
    model: options.model,
    modelFor: (step) => resolveStepModel({ step, fallback: options.model }),
    policy: options.policy,
    workspaceFor: options.policies?.workspaceFor,
  };
}

/** Same instruction, different whitespace and case. */
function sameNote(left: string, right: string): boolean {
  const norm = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
  return norm(left) === norm(right);
}

const RUN_ID = /^run-[0-9A-Za-z]+$/;
/** The execution ref the runner writes: `<runId>/<boardTaskId>`. */
const RUNNER_REF = /^run-[0-9A-Za-z]+\/bt-[0-9a-f]{12}$/;

/** The times the lead sent this task back, newest first. */
function reworkEvents(board: Board, taskId: string) {
  return board
    .events({ taskId, order: "desc", limit: 5_000 })
    .filter((event) => event.type === "task/reworked");
}

function notesFromEvents(events: BoardEvent[], limit = 3): string[] {
  return events
    .map((event) => (event.payload as { note?: unknown }).note)
    .filter((note): note is string => typeof note === "string" && note.trim().length > 0)
    .slice(0, limit)
    .reverse();
}

/** Notes the lead attached to the times this task was sent back. */
export function reworkNotes(board: Board, taskId: string, limit = 3): string[] {
  return notesFromEvents(reworkEvents(board, taskId), limit);
}

const HUMAN_NOTE_LIMIT = 500;

/** Human notes for the next prompt, oldest first and clipped only here. */
export function humanNotes(board: Board, taskId: string, limit = 3): string[] {
  return board
    .humanMessages(taskId, limit)
    .reverse()
    .map((event) => (event.payload as { text?: unknown }).text)
    .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
    .map((text) =>
      text.length > HUMAN_NOTE_LIMIT
        ? `${text.slice(0, HUMAN_NOTE_LIMIT - 1)}…`
        : text,
    );
}

/**
 * The branch a previous attempt left behind. The board remembers it until a
 * block clears the artifacts, so a retried task falls back to git: the newest
 * `deus/t-<task>-*` branch is the attempt that was left behind.
 */
function previousBranch(projectDir: string, task: BoardTask): string | undefined {
  const recorded = task.artifacts.find((artifact) => artifact.startsWith("deus/"));
  if (recorded !== undefined) return recorded;

  const matches = branchesMatching(projectDir, `deus/t-${task.boardTaskId}-*`);
  if (matches.length === 0) return undefined;
  return matches
    .sort((left, right) => attemptOf(left) - attemptOf(right) || left.localeCompare(right))
    .at(-1);
}

function attemptOf(branch: string): number {
  const match = /-a(\d+)-/.exec(branch);
  return match ? Number(match[1]) : 0;
}

function promptFor(
  task: BoardTask,
  context: { notes: string[]; human: string[]; diff?: string; peer?: string },
): string {
  const lines = [
    "Ты работаешь в отдельном git worktree этой задачи.",
    "",
    `Задача: ${task.title}`,
  ];

  // Rework notes and human notes come before the goal: when they disagree, the
  // note wins, and the goal is usually the thing that was just rejected.
  const notes = [...context.notes, ...context.human];
  if (notes.length > 0) {
    lines.push(
      "",
      "Предыдущая попытка отклонена. Заметки и указания человека важнее цели ниже:",
    );
    for (const note of notes) lines.push(`- ${note}`);
  }

  lines.push("", `Цель: ${task.goal}`);
  if (task.doneWhen.trim().length > 0) {
    lines.push(`Готово, когда: ${task.doneWhen}`);
  }

  if (context.diff !== undefined) {
    lines.push(
      "",
      "Что уже сделано в предыдущей попытке (diff её ветки):",
      "```diff",
      context.diff,
      "```",
    );
  }

  // The peer block is a separate paragraph between the previous attempt and
  // the rules; without it the prompt stays byte-identical to the base format.
  if (context.peer !== undefined && context.peer.trim().length > 0) {
    lines.push("", context.peer);
  }

  lines.push(
    "",
    "Правила:",
    "- меняй файлы только в этом каталоге;",
    "- не делай git commit, merge, rebase или push: коммит и слияние выполнит раннер;",
    "- не трогай `.deus/**`;",
    "- в конце перечисли изменённые файлы и что проверил.",
  );
  return lines.join("\n");
}

function readyCandidate(task: BoardTask): ReadyCandidate {
  return {
    id: task.boardTaskId,
    status: task.status,
    dependsOn: task.dependsOn,
    dependsOnValid: task.dependsOnValid,
    leaseUntil: task.leaseUntil,
    priority: task.priority,
    createdAt: task.createdAt,
  };
}

/**
 * Ready means: unclaimed work in this team whose dependencies are all done.
 * A claim whose lease expired is ready too: the previous runner died.
 *
 * The predicate itself lives in `board-ready.ts`, shared with the graph. The
 * team task list comes from `listTeamTasks` without a limit, so ready contains
 * exactly what the graph shows, even past 1000 tasks. `taskIds` validation
 * stays here because only the team path has that argument.
 */
export function selectReadyTasks(
  board: Board,
  teamId: string,
  taskIds?: string[],
): BoardTask[] {
  const all = listTeamTasks(board, teamId);
  const byId = new Map(all.map((task) => [task.boardTaskId, task]));

  if (taskIds !== undefined) {
    for (const id of taskIds) {
      if (!byId.has(id)) {
        throw new TeamError("not_found", `task ${id} is not in this team`);
      }
    }
  }

  let ready = readyTasks(all.map(readyCandidate), { now: Date.now() });
  if (taskIds !== undefined) {
    const selected = new Set(taskIds);
    ready = ready.filter((task) => selected.has(task.id));
  }
  return ready.map((task) => byId.get(task.id) as BoardTask);
}

/**
 * The stack cards this invocation actually runs: an explicit `taskIds`
 * selection, otherwise the ready set, filtered to live stack flows. The CLI
 * runtime and the active-stack guard both use this, so an unselected stack card
 * never demands roles or a registry.
 */
export function selectedStackTasks(
  board: Board,
  teamId: string,
  taskIds?: string[],
): BoardTask[] {
  let tasks: BoardTask[];
  if (taskIds !== undefined) {
    const byId = new Map(listTeamTasks(board, teamId).map((task) => [task.boardTaskId, task]));
    tasks = taskIds.map((id) => {
      const task = byId.get(id);
      if (task === undefined) {
        throw new TeamError("not_found", `task ${id} is not in this team`);
      }
      return task;
    });
  } else {
    tasks = selectReadyTasks(board, teamId);
  }
  return tasks.filter(
    (task) =>
      (task.flow === "stack" || task.flow === "stack_strict") &&
      task.status !== "done" &&
      task.status !== "cancelled",
  );
}

function shortRun(runId: string): string {
  // A hash of the whole id: a slice of the timestamp dropped an hour digit and
  // let two runs of the same day share a worktree name.
  return shortRunId(runId);
}

async function pool<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const index = next++;
        await worker(items[index], index);
      }
    }),
  );
}

interface TeamBudget {
  cap?: number;
  spent(): number;
  known(): boolean;
  stopped(): boolean;
  stop(reason: string): void;
}

interface Deps {
  client: OpenCodeClient;
  board: Board;
  options: Required<Pick<CodingTeamOptions, "projectDir" | "runId" | "model" | "timeoutMs">> &
    CodingTeamOptions;
  actor: string;
  agent: string;
  /** Effective agent and model per board task, resolved before the run. */
  settings: ReadonlyMap<string, TaskSettings>;
  executor: Executor;
  mergeLock: <T>(fn: () => Promise<T> | T) => Promise<T>;
  count: { value: number };
  budget: TeamBudget;
  /** Per-agent spend and sessions, including the resumed attempt. */
  agentUsage: Record<string, AgentUsage>;
  /** Pending usage keys per agent: the read-only unknown view (M2). */
  pendingByAgent: Map<string, Set<string>>;
  preserveWorktrees: Set<string>;
  /** Idempotent card→team reconciliation; fail-closed on a write error. */
  reconcileCardUsage: (taskId: string, stackRun: string) => { ok: boolean; error?: string };
}

/**
 * Gates the current HEAD in a throwaway worktree. Running in `projectDir`
 * would expose the checks to the worktrees of agents that are still working.
 */
async function gateAtHead(deps: Deps, baseline: GateResult | undefined): Promise<GateResult> {
  const id = `scratch-${shortRun(deps.options.runId)}-${deps.count.value++}`;
  const prepared = prepareWorkdir(deps.options.projectDir, id, true);
  if (!prepared.worktree) {
    throw new TeamError("not_git", "the post-merge gate needs a git worktree");
  }
  try {
    const current = await runGate(deps.options.checks, prepared.workDir, {
      signal: deps.options.signal,
    });
    return applyBaseline(baseline, current);
  } finally {
    removeWorkdir(deps.options.projectDir, prepared.workDir);
  }
}

function verificationOf(status: Verification["status"], checks: unknown): Verification {
  return { status, checks };
}

interface ExternalFinalizeInput {
  task: BoardTask;
  deps: Deps;
  claimToken: string;
  workDir: string;
  branch: string;
  baseCommit: string;
  baseBranch: string;
  /** Gate of the work itself (session gate or the stack's closing gate). */
  gate: GateResult | undefined;
  /** Run-level baseline the post-merge gate is judged against. */
  baseline: GateResult | undefined;
  message: string;
  /** `stack` never turns "no changes" into a skipped submit + review. */
  noChanges: "session" | "stack";
  sessionID?: string;
  /** C6/C10 contract re-check. Called immediately before commit and merge. */
  guard?: () => void;
  /** Cancellation read at the same two points. */
  cancelled?: () => boolean;
}

type ExternalFinalizeOutcome =
  | { kind: "merged"; commit?: string; post: GateResult }
  | { kind: "no-changes" }
  | { kind: "review"; reason: string }
  | { kind: "blocked"; reason: string }
  | { kind: "cancelled"; reason: string };

/**
 * The one external path shared by session and stack cards: commit, merge,
 * post-merge gate, submit, accept and cleanup. The internal stack produces the
 * work; this function is the only place that lands it on the project branch.
 * Callers supply their own baseline so a check that failed before the run is
 * not mistaken for a new failure after the merge.
 */
async function completeExternalTask(
  input: ExternalFinalizeInput,
): Promise<ExternalFinalizeOutcome> {
  const { deps, task } = input;
  const { options, board, actor } = deps;
  const cancelled = input.cancelled ?? (() => options.signal?.aborted === true);

  input.guard?.();
  if (cancelled()) return { kind: "cancelled", reason: "run interrupted" };

  const committed = commitWorktree({
    projectDir: options.projectDir,
    workDir: input.workDir,
    branch: input.branch,
    message: input.message,
  });

  if (committed.status === "no-changes") {
    if (input.noChanges === "session") {
      board.submit(
        task.boardTaskId,
        input.claimToken,
        verificationOf("skipped", { gate: input.gate }),
        {
          summary: "the worktree has no changes",
          artifacts: input.sessionID ? [input.sessionID] : [],
        },
      );
    }
    return { kind: "no-changes" };
  }

  if (committed.status === "skipped") {
    return { kind: "blocked", reason: committed.reason ?? "commit failed" };
  }

  return await deps.mergeLock(async () => {
    input.guard?.();
    if (cancelled()) return { kind: "cancelled", reason: "run interrupted" };
    if (options.signal?.aborted) return { kind: "cancelled", reason: "run interrupted" };
    // The exact commit this task merges into. `ORIG_HEAD` is shared mutable
    // state: another git command may have moved it, so it must not decide a
    // rollback.
    const headBeforeMerge = revParse(options.projectDir, "HEAD");
    const merge = mergeBranch({
      projectDir: options.projectDir,
      branch: input.branch,
      baseCommit: input.baseCommit,
      baseBranch: input.baseBranch,
      runId: options.runId,
      title: task.title,
    });

    if (merge.status === "merged" || merge.status === "already-merged") {
      let post: GateResult;
      try {
        post = await gateAtHead(deps, input.baseline);
      } catch (error) {
        post = {
          status: "failed",
          checks: [],
          durationMs: 0,
          error: `post-merge gate crashed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (merge.commit === undefined) {
        return { kind: "blocked", reason: "the merge commit is unknown; nothing was accepted" };
      }
      if (!isAncestor(options.projectDir, merge.commit, "HEAD")) {
        return { kind: "blocked", reason: "HEAD no longer contains the merge; nothing was accepted" };
      }

      const interrupted = cancelled() || post.aborted === true;
      if (interrupted || post.status !== "passed") {
        // Only undo a merge this run created, and only to the commit we saw.
        // `already-merged` means the project moved some other way: resetting
        // there would throw away someone else's work.
        const moved = merge.commit !== undefined && !headIs(options.projectDir, merge.commit);
        const rolledBack =
          merge.status === "merged" &&
          merge.commit !== undefined &&
          !moved &&
          headBeforeMerge !== undefined &&
          resetKeeping(options.projectDir, headBeforeMerge);
        const suffix =
          merge.status === "already-merged"
            ? " (the branch was already merged; the project was left as is)"
            : moved
              ? " (HEAD moved after the merge; the project was not rolled back)"
              : rolledBack
                ? " (merge rolled back)"
                : " (rollback failed: check the project by hand)";
        return {
          kind: "blocked",
          reason: interrupted
            ? `run interrupted after merge${suffix}`
            : `post-merge gate failed: ${post.error ?? "checks failed"}${suffix}`,
        };
      }

      board.submit(
        task.boardTaskId,
        input.claimToken,
        verificationOf("passed", { gate: input.gate, merge: merge.status, post }),
        {
          summary: `merged ${input.branch}`,
          artifacts: [input.branch, ...(input.sessionID ? [input.sessionID] : [])],
        },
      );
      board.accept(task.boardTaskId, actor);

      if (!options.keepWorktrees) {
        removeWorkdir(options.projectDir, input.workDir);
        deleteBranch(options.projectDir, input.branch);
      }

      return { kind: "merged", commit: merge.commit ?? committed.commit, post };
    }

    board.submit(
      task.boardTaskId,
      input.claimToken,
      verificationOf("failed", { gate: input.gate, merge }),
      {
        summary: `merge ${merge.status}: ${merge.reason ?? "not merged"}`,
        artifacts: [input.branch, ...(input.sessionID ? [input.sessionID] : [])],
      },
    );
    board.addMessage(
      task.boardTaskId,
      actor,
      `branch ${input.branch} was not merged: ${merge.reason ?? merge.status}`,
    );
    return { kind: "review", reason: merge.reason ?? merge.status };
  });
}

/**
 * An agent that ignored the rule and committed leaves a clean tree whose HEAD
 * moved. Attach the branch to that commit so the work is not lost.
 */
function attachAgentCommit(
  projectDir: string,
  workDir: string,
  branch: string,
  baseCommit: string,
): boolean {
  const head = revParse(workDir, "HEAD");
  if (head === undefined || head === baseCommit) return true;
  if (worktreeStatus(workDir) !== "") return true;
  if (branchExists(projectDir, branch)) return true;
  return createBranch(workDir, branch);
}

/**
 * The per-card lock lives in the card directory and is created before
 * `card.json`. A stale `card.lock` (or its `.tmp`/`.stale.*` siblings) is
 * taken over by `withCardLock`; it is not a durable artifact and must not turn
 * a missing checkpoint into a manual `blocked`/`reset-stack` detour.
 */
function isCardLockArtifact(name: string): boolean {
  return name === "card.lock" || name.startsWith("card.lock.");
}

/** `false` for a missing directory: nothing was left behind. */
function cardDirHasFiles(cardDir: string): boolean {
  try {
    return fs.readdirSync(cardDir).some((name) => !isCardLockArtifact(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

interface StackWorktreeIdentity {
  worktree: string;
  attempt: number;
  branch: string;
  baseCommit: string;
  baseBranch?: string;
}

function realPathOf(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

/**
 * A durable `card.worktree` is reusable only when it still belongs to this
 * project, sits under `.deus/worktrees`, and its name carries the card's
 * attempt. Anything else is a lost or foreign tree: a fresh worktree is the
 * deterministic answer, and the card restarts from card 1.
 */
function reusableStackWorktree(
  projectDir: string,
  taskId: string,
  attempt: number,
  card: CardCheckpoint,
): boolean {
  if (typeof card.worktree !== "string") return false;
  if (card.attempt !== attempt) return false;
  const name = path.basename(card.worktree);
  const prefix = `t-${taskId}-a${card.attempt}-`;
  if (!name.startsWith(prefix) || name.length === prefix.length) return false;
  if (typeof card.worktreeBranch !== "string" || card.worktreeBranch.length === 0) {
    return false;
  }
  if (typeof card.worktreeBaseCommit !== "string" || card.worktreeBaseCommit.length === 0) {
    return false;
  }

  const target = realPathOf(card.worktree);
  const root = realPathOf(path.join(projectDir, ".deus", "worktrees"));
  if (target === undefined || root === undefined) return false;
  if (!target.startsWith(`${root}${path.sep}`)) return false;

  return listFiles(projectDir, ["worktree", "list", "--porcelain"]).some(
    (line) => line.startsWith("worktree ") && realPathOf(line.slice(9).trim()) === target,
  );
}

/**
 * Persist the worktree identity (C4 optional fields) used by the external
 * finalizer after a cross-run retry. A new worktree also resets per-card
 * progress; approval, PLAN and the ledger are preserved.
 */
function persistStackWorktree(
  projectDir: string,
  snapshot: CardSnapshot,
  identity: StackWorktreeIdentity,
  options: { reset: boolean; restart: boolean },
): CardSnapshot {
  let expected = snapshot.fileHash;
  for (let attempt = 1; ; attempt++) {
    try {
      const written = updateCard(
        projectDir,
        snapshot.card.stackRun,
        snapshot.card.taskId,
        (card) => {
          const next: CardCheckpoint = {
            ...card,
            worktree: identity.worktree,
            attempt: identity.attempt,
            worktreeBranch: identity.branch,
            worktreeBaseCommit: identity.baseCommit,
            worktreeBaseBranch: identity.baseBranch,
          };
          if (options.reset) {
            next.currentCard = 0;
            next.cardRework = 0;
            next.cardPlanRework = 0;
            next.gateAttempt = 0;
            next.cardEscalated = false;
            next.cardReplan = undefined;
            next.verifiedPlanHash = undefined;
            next.reworkFeedback = undefined;
            next.escalationFeedback = undefined;
            next.gateFeedback = undefined;
            next.preCardFingerprint = undefined;
            next.cardStackBaseline = undefined;
            next.cardImplementation = undefined;
          }
          if (options.restart) {
            next.phase = "implementing";
            if (card.status === "succeeded") next.status = "running";
          }
          return next;
        },
        { expectedFileHash: expected },
      );
      return written ?? snapshot;
    } catch (error) {
      if (!(error instanceof CardConflictError) || attempt >= 2) throw error;
      const current = readCard(projectDir, snapshot.card.stackRun, snapshot.card.taskId);
      if (current === undefined) throw error;
      snapshot = current;
      expected = current.fileHash;
    }
  }
}

/** Keep `board.block` and `card.status` consistent when recovery stops a card. */
function markCardBlocked(
  projectDir: string,
  snapshot: CardSnapshot,
  onProgress?: (message: string) => void,
): void {
  if (snapshot.card.status !== "running") return;
  try {
    updateCard(
      projectDir,
      snapshot.card.stackRun,
      snapshot.card.taskId,
      (card) => (card.status === "running" ? { ...card, status: "blocked" } : undefined),
      { expectedFileHash: snapshot.fileHash },
    );
  } catch (error) {
    // The board block below is still the important write; a lost CAS means
    // another writer moved the card and its status already reflects reality.
    onProgress?.(
      `warn: cannot mark card ${snapshot.card.taskId} blocked: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Close the durable pair when a stack run stops a card: the board is about to
 * say `blocked`, so a card still `running` must not stay running. One CAS
 * write, one re-read after a lost race; a persistent conflict is reported so
 * the caller does not create `board=blocked` + `card=running`.
 */
function blockRunningCard(
  projectDir: string,
  stackRun: string,
  taskId: string,
  onProgress?: (message: string) => void,
): string | undefined {
  for (let attempt = 1; attempt <= 2; attempt++) {
    let snapshot: CardSnapshot | undefined;
    try {
      snapshot = readCard(projectDir, stackRun, taskId);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (snapshot === undefined) return "card.json is missing";
    // failed/interrupted/blocked are already terminal; only `running` would
    // contradict the board block.
    if (snapshot.card.status !== "running") return undefined;
    try {
      updateCard(
        projectDir,
        stackRun,
        taskId,
        (card) => (card.status === "running" ? { ...card, status: "blocked" } : undefined),
        { expectedFileHash: snapshot.fileHash },
      );
      return undefined;
    } catch (error) {
      if (!(error instanceof CardConflictError) || attempt === 2) {
        return error instanceof Error ? error.message : String(error);
      }
      onProgress?.(`warn: card ${taskId} changed while being blocked; re-reading`);
    }
  }
  return "card did not settle after a conflict";
}

/**
 * A succeeded card whose contract drifted before the external finalizer must
 * not stay succeeded: one CAS write to `blocked`, so a later retry resumes.
 */
function blockSucceededCard(
  projectDir: string,
  stackRun: string,
  taskId: string,
  onProgress?: (message: string) => void,
): string | undefined {
  for (let attempt = 1; attempt <= 2; attempt++) {
    let snapshot: CardSnapshot | undefined;
    try {
      snapshot = readCard(projectDir, stackRun, taskId);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (snapshot === undefined) return "card.json is missing";
    if (snapshot.card.status !== "succeeded") return undefined;
    try {
      updateCard(
        projectDir,
        stackRun,
        taskId,
        (card) => (card.status === "succeeded" ? { ...card, status: "blocked" } : undefined),
        { expectedFileHash: snapshot.fileHash },
      );
      return undefined;
    } catch (error) {
      if (!(error instanceof CardConflictError) || attempt === 2) {
        return error instanceof Error ? error.message : String(error);
      }
      onProgress?.(`warn: card ${taskId} changed while being blocked; re-reading`);
    }
  }
  return "card did not settle after a conflict";
}

interface StackFinalIdentity {
  branch: string;
  baseCommit: string;
  baseBranch: string;
}

/**
 * C10: the external finalizer reads branch/base from the durable card, never
 * from a fresh guess. A missing field or a worktree that does not match the
 * card is fail-closed: the merge must not run on an unverified identity.
 */
function stackFinalIdentity(
  card: CardCheckpoint,
  workDir: string,
): StackFinalIdentity | string {
  const branch = card.worktreeBranch;
  const baseCommit = card.worktreeBaseCommit;
  const baseBranch = card.worktreeBaseBranch;
  if (card.worktree !== workDir) {
    return "the card worktree does not match the runner worktree";
  }
  if (!fs.existsSync(workDir)) {
    return "the card worktree is missing";
  }
  if (branch === undefined || baseCommit === undefined || baseBranch === undefined) {
    return "the card is missing its durable worktree branch/base";
  }
  if (branch !== `deus/${path.basename(workDir)}`) {
    return "the card branch does not match the worktree";
  }
  return { branch, baseCommit, baseBranch };
}

/**
 * C9/C10 boundary: a cancelled board card must never reach the external
 * finalizer, commit or merge. C10 must call this immediately before each git
 * operation; the runner already checks it before the finalizer block.
 */
function boardCancelled(board: Board, taskId: string): boolean {
  return board.getTask(taskId)?.status === "cancelled";
}

/**
 * Phase 2a stack path: claim, worktree, start, attach, checkpoint, then let
 * `runCardStack` execute discover/planning. The board is translated only at the
 * end of the call; card-checkpoint stays the only writer of `card.json`.
 */
async function runStackTask(
  task: BoardTask,
  deps: Deps,
  baseline: { value: GateResult },
): Promise<TaskRunResult> {
  const { board, options, actor } = deps;
  const base = {
    boardTaskId: task.boardTaskId,
    title: task.title,
    agent: options.agent ?? "build",
    model: options.model,
    cost: 0,
    // A stack card's ledger is never reconciled into `team.json` in 2a; even a
    // missing session row would make known $0 a lie, so every stack result is
    // unknown until 2c reconciles the card ledger.
    costKnown: false,
  };
  const cardStack = options.cardStack;
  if (cardStack === undefined) {
    return { ...base, status: "error", reason: "flow=stack disabled in this build" };
  }

  // Availability preflight before claim: an unknown role, assignee or model
  // must leave the board, worktree and card untouched and spend nothing.
  if (typeof cardStack.modelFor !== "function") {
    throw new TeamError(
      "invalid_input",
      `stack card ${task.boardTaskId} requires cardStack.modelFor before claim`,
    );
  }
  const modelFor = cardStack.modelFor;
  assertStackAvailability(task, options, cardStack.agents, modelFor, deps.actor);

  const agentModels: Record<string, string | undefined> = {};
  for (const agent of options.agents ?? []) {
    if (agent.model !== undefined) agentModels[agent.id] = agent.model;
  }

  let claim: ReturnType<Board["claim"]>;
  try {
    claim = board.claim(task.boardTaskId, actor);
  } catch (error) {
    if (!(error instanceof BoardError)) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ...base, status: "error", reason: `cannot claim the task: ${reason}` };
    }
    return { ...base, status: "skipped", reason: `the board moved: ${error.message}` };
  }
  if (!claim) {
    return { ...base, status: "skipped", reason: "another runner holds the task" };
  }

  let started = false;
  let workDir: string | undefined;

  const fail = (reason: string, status: TaskRunResult["status"]): TaskRunResult => {
    const current = board.getTask(task.boardTaskId)?.status;
    if (current === "done" || current === "cancelled") {
      return {
        ...base,
        status: "skipped",
        boardStatus: current,
        reason: `closed elsewhere: ${reason}`,
      };
    }
    const note = reason.slice(0, 500);
    try {
      if (started && current !== "blocked" && current !== "awaiting_spec") {
        board.block(task.boardTaskId, actor, note, claim.claimToken);
      } else if (!started && current === "claimed") {
        board.release(task.boardTaskId, claim.claimToken);
      }
    } catch {
      try {
        board.block(task.boardTaskId, actor, note);
      } catch {
        options.onProgress?.(
          `warn: task ${task.boardTaskId} is still ${board.getTask(task.boardTaskId)?.status ?? "unknown"}; ` +
            `run --board-task block --board-id ${task.boardTaskId} --board-actor ${actor}`,
        );
      }
    }
    return {
      ...base,
      status,
      boardStatus: board.getTask(task.boardTaskId)?.status,
      workDir,
      reason,
    };
  };

  const stackRun = task.stackRun ?? options.runId;
  const cardDir = cardDirFor(options.projectDir, stackRun, task.boardTaskId);

  // Read the checkpoint before any worktree: a broken/foreign card or a
  // cancelled card must not create a new tree or open a session.
  let snapshot: CardSnapshot | undefined;
  try {
    snapshot = readCard(options.projectDir, stackRun, task.boardTaskId);
  } catch (error) {
    if (error instanceof CardCheckpointError) {
      return fail(`invalid_checkpoint: ${error.message}`, "blocked");
    }
    throw error;
  }
  if (snapshot?.card.status === "cancelled") {
    return fail("card is cancelled; resume is forbidden", "skipped");
  }
  if (snapshot === undefined && cardDirHasFiles(cardDir)) {
    return fail(
      "card.json is missing but the card directory has artifacts; use reset-stack",
      "blocked",
    );
  }

  try {
    const reuse =
      snapshot !== undefined &&
      reusableStackWorktree(
        options.projectDir,
        task.boardTaskId,
        claim.attempt,
        snapshot.card,
      );
    let preparedBaseCommit: string | undefined;
    let preparedBaseBranch: string | undefined;
    if (reuse) {
      workDir = snapshot?.card.worktree as string;
    } else {
      const prepared = prepareWorkdir(
        options.projectDir,
        `t-${task.boardTaskId}-a${claim.attempt}-${shortRun(options.runId)}`,
        true,
      );
      workDir = prepared.workDir;
      if (!prepared.worktree) {
        throw new TeamError("not_git", "--team-run needs a git repository with a checked-out branch");
      }
      preparedBaseCommit = prepared.baseCommit;
      preparedBaseBranch = prepared.baseBranch;
    }
    // A stack worktree is evidence until accept: the per-run sweep must never
    // delete it, even when the run stops on blocked/failed/interrupted.
    deps.preserveWorktrees.add(path.basename(workDir as string));

    board.start(task.boardTaskId, claim.claimToken, `${options.runId}/${task.boardTaskId}`);
    started = true;

    // Cross-run B continues the run A directory: only a card that never had a
    // stack run gets a fresh one attached.
    if (task.stackRun === undefined) {
      board.attachStackRun(task.boardTaskId, stackRun, claim.claimToken);
    }

    if (snapshot === undefined) {
      // The initial durable checkpoint exists before the first paid session.
      try {
        snapshot = initCard(options.projectDir, {
          taskId: task.boardTaskId,
          stackRun,
          flow: task.flow,
          attempt: claim.attempt,
          worktree: workDir,
        });
      } catch (error) {
        const code = error instanceof CardCheckpointError ? error.code : "invalid_checkpoint";
        return fail(`${code}: ${error instanceof Error ? error.message : String(error)}`, "blocked");
      }
    }

    const resumeRestart = snapshot.card.phase === "implementing" ||
      snapshot.card.phase === "verifying" ||
      snapshot.card.phase === "closing" ||
      snapshot.card.status === "succeeded";
    const identity: StackWorktreeIdentity = reuse
      ? {
          worktree: workDir as string,
          attempt: snapshot.card.attempt,
          branch: snapshot.card.worktreeBranch as string,
          baseCommit: snapshot.card.worktreeBaseCommit as string,
          baseBranch: snapshot.card.worktreeBaseBranch,
        }
      : {
          worktree: workDir as string,
          attempt: claim.attempt,
          branch: `deus/${path.basename(workDir as string)}`,
          baseCommit:
            preparedBaseCommit ?? revParse(workDir as string, "HEAD") ??
            revParse(options.projectDir, "HEAD") ?? "",
          baseBranch: preparedBaseBranch,
        };
    try {
      snapshot = persistStackWorktree(options.projectDir, snapshot, identity, {
        reset: !reuse,
        restart: !reuse && resumeRestart,
      });
    } catch (error) {
      const code = error instanceof CardCheckpointError ? error.code : "invalid_checkpoint";
      return fail(`${code}: ${error instanceof Error ? error.message : String(error)}`, "blocked");
    }

    // Reconcile a prior ledger before any session: a crash between complete in
    // card.json and the team write is healed exactly here. A write failure is
    // fail-closed — the card's sessions must not start without a durable team.
    const reconcileOnce = (): TaskRunResult | undefined => {
      const reconciled = deps.reconcileCardUsage(task.boardTaskId, stackRun);
      if (reconciled.ok) return undefined;
      const reason = `cannot persist cost reconciliation: ${reconciled.error ?? "unknown error"}`;
      deps.budget.stop(reason);
      return fail(reason, "blocked");
    };
    if (snapshot.card.usage.length > 0) {
      const stopped = reconcileOnce();
      if (stopped !== undefined) return stopped;
    }

    // Per-session aggregate + per-agent gate (SPEC §1.4 п.4, K1): runs before
    // the pending reserve and before `executor.run`. First apply any complete
    // keys the card ledger already holds (idempotent, same atomic write), then
    // enforce the run cap over `workCost + leadCost` and the agent budget. It
    // reads pending read-only and never trusts the pre-session `usageKey`.
    const beforeSession = ({
      agent,
      role,
    }: {
      agent: string;
      role: string;
    }): { ok: boolean; reason?: string } => {
      const reconciled = deps.reconcileCardUsage(task.boardTaskId, stackRun);
      if (!reconciled.ok) {
        const reason = `cannot persist cost reconciliation: ${reconciled.error ?? "unknown error"}`;
        deps.budget.stop(reason);
        return { ok: false, reason };
      }

      const cap = deps.options.maxCost;
      if (cap !== undefined) {
        const spent = deps.budget.spent();
        if (!deps.budget.known()) {
          const reason = "cost is unknown; --max-cost cannot be enforced safely";
          deps.budget.stop(reason);
          return { ok: false, reason };
        }
        if (spent >= cap) {
          const reason = `cost cap reached (~$${spent.toFixed(4)} >= $${cap.toFixed(4)})`;
          deps.budget.stop(reason);
          return { ok: false, reason };
        }
      }

      const budget = clampBudget(deps.options.policies?.budgetFor(agent), cap);
      const usage = usageForAgent(deps.agentUsage, deps.pendingByAgent, agent) ?? {
        cost: 0,
        sessions: 0,
        costKnown: true,
      };
      const error = agentBudgetError(budget, usage, agent, role);
      return error === undefined ? { ok: true } : { ok: false, reason: error };
    };
    // Callback (C2/C4): apply newly completed keys and clear pending in one write.
    const onUsageRecorded = (): void => {
      const reconciled = deps.reconcileCardUsage(task.boardTaskId, stackRun);
      if (reconciled.ok) return;
      const reason = `cannot persist cost reconciliation: ${reconciled.error ?? "unknown error"}`;
      deps.budget.stop(reason);
      throw new TeamError("invalid_checkpoint", reason);
    };

    const worker = workerAssignee(task.assignee, deps.actor);
    const result = await runCardStack({
      projectDir: options.projectDir,
      task: {
        id: task.boardTaskId,
        flow: task.flow,
        attempt: claim.attempt,
        title: task.title,
        goal: task.goal,
        assignee: worker,
        model: task.model,
      },
      stackRun,
      runId: options.runId,
      workDir: workDir as string,
      cardDir,
      agents: cardStack.agents,
      executor: cardStack.executor,
      modelFor,
      runModel: options.model,
      modelExplicit: options.modelExplicit,
      agentModels,
      budgetFor: options.policies?.budgetFor,
      agentUsage: deps.agentUsage,
      maxCost: options.maxCost,
      beforeSession,
      onUsageRecorded,
      assignee: worker,
      model: task.model,
      checks: options.checks,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      isCancelled: () => boardCancelled(board, task.boardTaskId),
      onProgress: (event) => {
        if (event.type === "phase-change") {
          options.onProgress?.(`task ${task.boardTaskId}: card phase ${event.phase}`);
        } else if (event.type === "discover-start") {
          options.onProgress?.(`task ${task.boardTaskId}: discover attempt ${event.attempt}`);
        }
      },
    });

    // Final reconciliation of this card: idempotent no-op when everything is
    // already applied. The delta was applied here, so the run loop must not
    // add `result.cost` again, but it still propagates `costKnown=false`.
    {
      const stopped = reconcileOnce();
      if (stopped !== undefined) return stopped;
    }
    base.cost = result.cost ?? 0;
    base.costKnown = result.costKnown;

    switch (result.status) {
      case "awaiting_spec": {
        const reason = result.error ?? "the card is parked for a human specification";
        try {
          board.awaitSpec(task.boardTaskId, actor, {
            reason,
            claimToken: claim.claimToken,
            stackRun,
          });
        } catch (error) {
          return fail(
            `cannot park the card: ${error instanceof Error ? error.message : String(error)}`,
            "blocked",
          );
        }
        return {
          ...base,
          status: "skipped",
          boardStatus: "awaiting_spec",
          reason,
        };
      }
      case "blocked":
      case "failed":
      case "interrupted": {
        const reason = result.error ?? `card ${result.status}`;
        // Guard branches in card-stack stop before a session and leave
        // card.status=running. Close the durable pair before the board moves.
        const cardError = blockRunningCard(
          options.projectDir,
          stackRun,
          task.boardTaskId,
          options.onProgress,
        );
        if (cardError !== undefined) {
          return {
            ...base,
            status: "error",
            boardStatus: board.getTask(task.boardTaskId)?.status,
            reason: `cannot mark the card blocked: ${cardError}`,
          };
        }
        try {
          board.block(task.boardTaskId, actor, reason.slice(0, 500), claim.claimToken);
        } catch {
          // The card already says why; the board write is best effort here.
        }
        return {
          ...base,
          status: "blocked",
          boardStatus: board.getTask(task.boardTaskId)?.status,
          reason,
        };
      }
      case "cancelled":
        // The CLI owns `board.cancel`; the runner must not write anything.
        return {
          ...base,
          status: "skipped",
          boardStatus: board.getTask(task.boardTaskId)?.status,
          reason: "card cancelled",
        };
      case "succeeded": {
        // C6/C10: the external finalizer boundary. A contract edited before
        // commit or merge must not reach git. Re-read the card so the guard
        // sees the durable state.
        let closingSnapshot: CardSnapshot | undefined;
        try {
          closingSnapshot = readCard(options.projectDir, stackRun, task.boardTaskId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return fail(`invalid_checkpoint: ${message}`, "blocked");
        }
        if (closingSnapshot === undefined) {
          return fail("invalid_checkpoint: the succeeded card is missing", "blocked");
        }

        const blockedAfterSuccess = (reason: string, blockCard: boolean): TaskRunResult => {
          const cardError = blockCard
            ? blockSucceededCard(
                options.projectDir,
                stackRun,
                task.boardTaskId,
                options.onProgress,
              )
            : undefined;
          try {
            board.block(task.boardTaskId, actor, reason.slice(0, 500), claim.claimToken);
          } catch {
            // The card already records the mismatch; the board write is best effort.
          }
          return {
            ...base,
            status: "blocked",
            boardStatus: board.getTask(task.boardTaskId)?.status,
            reason: cardError === undefined ? reason : `${reason}; card: ${cardError}`,
            gate: result.closing?.gate,
            sessionID: result.closing?.sessionID,
            model: result.closing?.model ?? base.model,
          };
        };

        try {
          assertCardDocumentsUnchanged(closingSnapshot.card, cardDir);
        } catch (error) {
          if (!(error instanceof CardCheckpointError)) throw error;
          return blockedAfterSuccess(`invalid_checkpoint: ${error.message}`, true);
        }

        // C9 safe boundary: the same check must precede each git operation.
        if (boardCancelled(board, task.boardTaskId) || options.signal?.aborted) {
          return {
            ...base,
            status: "skipped",
            boardStatus: board.getTask(task.boardTaskId)?.status,
            reason: boardCancelled(board, task.boardTaskId)
              ? "card cancelled before the external finalizer"
              : "run aborted before the external finalizer",
          };
        }

        const identity = stackFinalIdentity(closingSnapshot.card, workDir as string);
        if (typeof identity === "string") {
          return blockedAfterSuccess(`invalid_checkpoint: ${identity}`, true);
        }

        let outcome: ExternalFinalizeOutcome;
        try {
          outcome = await completeExternalTask({
            task,
            deps,
            claimToken: claim.claimToken,
            workDir: workDir as string,
            branch: identity.branch,
            baseCommit: identity.baseCommit,
            baseBranch: identity.baseBranch,
            gate: result.closing?.gate,
            baseline: baseline.value,
            message:
              `deus: ${task.title}\n\nRun: ${options.runId}\n` +
              `Task: ${task.boardTaskId}\nAttempt: ${claim.attempt}`,
            noChanges: "stack",
            sessionID: result.closing?.sessionID,
            guard: () => assertCardDocumentsUnchanged(closingSnapshot!.card, cardDir),
            cancelled: () =>
              boardCancelled(board, task.boardTaskId) || options.signal?.aborted === true,
          });
        } catch (error) {
          if (!(error instanceof CardCheckpointError)) throw error;
          return blockedAfterSuccess(`invalid_checkpoint: ${error.message}`, true);
        }

        switch (outcome.kind) {
          case "merged":
            baseline.value = outcome.post;
            return {
              ...base,
              status: "merged",
              boardStatus: "done",
              branch: identity.branch,
              workDir: options.keepWorktrees ? workDir : undefined,
              commit: outcome.commit,
              gate: result.closing?.gate,
              sessionID: result.closing?.sessionID,
              model: result.closing?.model ?? base.model,
            };
          case "no-changes": {
            // Session parity would submit(skipped)+review; a stack card that
            // produced no changes needs a human decision instead.
            const reason = "stack produced no changes; a human must retry or reset";
            try {
              board.block(task.boardTaskId, actor, reason, claim.claimToken);
            } catch {
              // The card still records success; the board write is best effort.
            }
            return {
              ...base,
              status: "blocked",
              boardStatus: board.getTask(task.boardTaskId)?.status,
              reason,
              gate: result.closing?.gate,
              sessionID: result.closing?.sessionID,
              model: result.closing?.model ?? base.model,
            };
          }
          case "review":
            return {
              ...base,
              status: "review",
              boardStatus: board.getTask(task.boardTaskId)?.status,
              branch: identity.branch,
              workDir,
              gate: result.closing?.gate,
              sessionID: result.closing?.sessionID,
              model: result.closing?.model ?? base.model,
              reason: outcome.reason,
            };
          case "blocked":
            return blockedAfterSuccess(outcome.reason, false);
          case "cancelled":
            return {
              ...base,
              status: "skipped",
              boardStatus: board.getTask(task.boardTaskId)?.status,
              reason: outcome.reason,
              gate: result.closing?.gate,
              sessionID: result.closing?.sessionID,
              model: result.closing?.model ?? base.model,
            };
        }
      }
      default:
        return {
          ...base,
          status: "error",
          reason: `unexpected card status: ${String((result as { status?: unknown }).status)}`,
        };
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return fail(reason, "error");
  }
}

async function runTask(task: BoardTask, deps: Deps, baseline: { value: GateResult }): Promise<TaskRunResult> {
  const { board, options, actor } = deps;
  // A stack card never runs a worker session: the card-stack owns its phases.
  // It is routed before assignee/model resolution so an unknown assignee on a
  // stack task cannot fail the run in 2a.
  if (task.flow !== "session") return runStackTask(task, deps, baseline);
  let settings: TaskSettings;
  try {
    // A task added to the board after the preflight is resolved here, so its
    // assignee and model are never silently replaced by the fallback.
    settings =
      deps.settings.get(task.boardTaskId) ??
      taskSettings(task, options, {
        fallback: deps.agent,
        actor,
        known:
          options.agents === undefined
            ? undefined
            : new Set(options.agents.map((agent) => agent.id)),
      });
  } catch (error) {
    return {
      boardTaskId: task.boardTaskId,
      title: task.title,
      status: "error",
      costKnown: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const { agent, model } = settings;
  const base = {
    boardTaskId: task.boardTaskId,
    title: task.title,
    agent,
    model,
    costKnown: true,
  };

  // An agent budget is checked before the claim: a blocked task must not leave
  // a lease behind. Like the run cap it is soft — parallel tasks already picked
  // for this round may overshoot by at most one session each.
  const agentBudget = clampBudget(options.policies?.budgetFor(agent), options.maxCost);
  if (agentBudget !== undefined) {
    const budgetError = agentBudgetError(
      agentBudget,
      usageOf(deps.agentUsage, agent),
      agent,
      task.boardTaskId,
    );
    if (budgetError !== undefined) {
      try {
        board.block(task.boardTaskId, actor, budgetError.slice(0, 500));
      } catch {
        // The board moved under us; the result still reports the budget stop.
      }
      return {
        ...base,
        status: "blocked",
        boardStatus: board.getTask(task.boardTaskId)?.status,
        reason: budgetError,
      };
    }
  }

  let claim: ReturnType<Board["claim"]>;
  try {
    claim = board.claim(task.boardTaskId, actor);
  } catch (error) {
    // The board moved between selection and claim (another process accepted,
    // cancelled or blocked the task). That is a normal race. A storage failure
    // is not: it must not look like "nothing to do".
    if (!(error instanceof BoardError)) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ...base, status: "error", reason: `cannot claim the task: ${reason}` };
    }
    return { ...base, status: "skipped", reason: `the board moved: ${error.message}` };
  }
  if (!claim) {
    return { ...base, status: "skipped", reason: "another runner holds the task" };
  }

  // The budget counts times the lead sent the task back, not board attempts:
  // a manual `retry` or a lost lease must not spend it.
  const maxReworks = Math.max(1, Math.trunc(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const reworks = reworkEvents(board, task.boardTaskId).length;
  if (reworks >= maxReworks) {
    const branches = task.artifacts.filter((artifact) => artifact.startsWith("deus/"));
    const reason =
      `rework limit reached (${reworks}/${maxReworks}); raise --team-max-attempts or split the task` +
      (branches.length > 0 ? `; attempts: ${branches.join(", ")}` : "");
    try {
      board.block(task.boardTaskId, actor, reason.slice(0, 500), claim.claimToken);
    } catch {
      // The board moved under us; report the limit without changing state.
    }
    return {
      ...base,
      status: "blocked",
      boardStatus: board.getTask(task.boardTaskId)?.status,
      reason,
    };
  }

  // The baseline this task is judged against: the HEAD its worktree is cut
  // from. A concurrent merge may move the shared baseline; this task must not
  // inherit that move.
  const taskBaseline = baseline.value;
  const worktreeId = `t-${task.boardTaskId}-a${claim.attempt}-${shortRun(options.runId)}`;
  const branch = `deus/${worktreeId}`;
  let started = false;
  let workDir: string | undefined;
  let baseCommit: string | undefined;
  let sessionID: string | undefined;
  let gate: GateResult | undefined;
  let cost = 0;
  let costKnown = true;

  const fail = (reason: string, status: TaskRunResult["status"]): TaskRunResult => {
    const current = board.getTask(task.boardTaskId)?.status;
    if (current === "done" || current === "cancelled") {
      return {
        ...base,
        status: "skipped",
        boardStatus: current,
        reason: `closed elsewhere: ${reason}`,
      };
    }
    const note = reason.slice(0, 500);
    try {
      if (started && current !== "blocked") {
        board.block(task.boardTaskId, actor, note, claim.claimToken);
      } else if (!started && current === "claimed") {
        if (workDir !== undefined) removeWorkdir(options.projectDir, workDir);
        board.release(task.boardTaskId, claim.claimToken);
      }
    } catch {
      // A failed bookkeeping write must not hide the task: try once without the
      // token (the lead path) and, if even that fails, say so loudly.
      try {
        board.block(task.boardTaskId, actor, note);
      } catch {
        options.onProgress?.(
          `warn: task ${task.boardTaskId} is still ${board.getTask(task.boardTaskId)?.status ?? "unknown"}; ` +
            `run --board-task block --board-id ${task.boardTaskId} --board-actor ${actor}`,
        );
      }
    }
    return {
      ...base,
      status,
      boardStatus: board.getTask(task.boardTaskId)?.status,
      branch: branchExists(options.projectDir, branch) ? branch : undefined,
      workDir,
      sessionID,
      gate,
      cost,
      costKnown,
      reason,
    };
  };

  const stopForBudget = (reason: string): TaskRunResult => {
    // Cost-stop is review evidence, not garbage: keep the diff, branch and
    // worktree so a human can inspect or resume it.
    if (!workDir) return fail("worktree is unavailable after cost budget stop", "blocked");
    deps.preserveWorktrees.add(path.basename(workDir));
    if (!baseCommit || !attachAgentCommit(options.projectDir, workDir, branch, baseCommit)) {
      return fail("cannot attach a branch after cost budget stop", "blocked");
    }
    const kept = commitWorktree({
      projectDir: options.projectDir,
      workDir,
      branch,
      message: `deus: ${task.title} (attempt ${claim.attempt}, cost budget stopped)\n\nRun: ${options.runId}`,
    });
    const keptBranch =
      kept.status === "committed" || kept.status === "existing" ? branch : undefined;
    board.submit(
      task.boardTaskId,
      claim.claimToken,
      verificationOf("failed", {
        cost: {
          amount: deps.budget.spent() + cost,
          known: deps.budget.known() && costKnown,
          cap: deps.budget.cap,
        },
      }),
      {
        summary: `cost budget stopped: ${reason}`,
        artifacts: [...(keptBranch ? [keptBranch] : []), ...(sessionID ? [sessionID] : [])],
      },
    );
    return {
      ...base,
      status: "review",
      boardStatus: "review",
      branch: keptBranch,
      workDir,
      sessionID,
      cost,
      costKnown,
      reason,
    };
  };

  try {
    const prepared = prepareWorkdir(options.projectDir, worktreeId, true);
    workDir = prepared.workDir;
    if (!prepared.worktree || !prepared.baseCommit || !prepared.baseBranch) {
      throw new TeamError(
        "not_git",
        "--team-run needs a git repository with a checked-out branch",
      );
    }
    baseCommit = prepared.baseCommit;

    board.start(task.boardTaskId, claim.claimToken, `${options.runId}/${task.boardTaskId}`);
    started = true;

    const notes = reworkNotes(board, task.boardTaskId);
    const human = humanNotes(board, task.boardTaskId);
    if (
      notes.length === 0 &&
      human.length === 0 &&
      task.resultSummary &&
      task.resultSummary.trim().length > 0
    ) {
      // No note from the lead or a human: the runner's own verdict is the next
      // best input.
      notes.push(task.resultSummary.trim());
    }
    const prevBranch = previousBranch(options.projectDir, task);
    const diff = prevBranch ? branchDiff(options.projectDir, prevBranch) : undefined;
    if (prevBranch && diff === undefined) {
      options.onProgress?.(
        `task ${task.boardTaskId}: previous branch ${prevBranch} has no readable diff`,
      );
    }
    // A read-only snapshot of the run's neighbors. Any failure degrades to the
    // base prompt instead of failing the task; `off` performs no peer reads.
    const peerMode = options.peerContext ?? "off";
    let peer: string | undefined;
    if (peerMode !== "off") {
      try {
        const baselineHead = readRunBaseline(options.projectDir, options.runId)?.head;
        peer = await buildPeerContext({
          projectDir: options.projectDir,
          runId: options.runId,
          teamId: options.teamId,
          selfTaskId: task.boardTaskId,
          mode: peerMode === "full" ? "full" : "summary",
          baselineHead,
          board,
        });
      } catch {
        peer = undefined;
      }
    }
    const prompt = promptFor(task, { notes, human, diff, peer });

    const execution = await deps.executor.run({
      step: { id: task.boardTaskId, agent, model, task: prompt },
      prompt,
      runId: options.runId,
      index: deps.count.value++,
      workDir,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    sessionID = execution.sessionID || undefined;
    cost = execution.cost ?? 0;
    costKnown = isCostKnown(execution);
    // Only a created session counts toward maxSteps; its spend counts even when
    // the attempt failed, exactly like the stack runner's own usage.
    if (sessionID !== undefined) addAgentUsage(deps.agentUsage, agent, cost, costKnown);

    // Even a failed session must be findable: messageTask and the board use it.
    if (sessionID) {
      recordStepSession(options.projectDir, options.runId, {
        stepId: task.boardTaskId,
        sessionID,
        agent,
      });
    }

    // The post channel: publish this attempt's worker result so the neighbors
    // of the same run see it in their next peer snapshot. One note per attempt,
    // clipped to 2000 characters, and the channel must never fail the task.
    // `off` posts nothing at all.
    if (peerMode !== "off") {
      const result = execution.text.trim();
      if (result.length > 0) {
        try {
          board.addMessage(
            task.boardTaskId,
            actor,
            result.length > 2000 ? `${result.slice(0, 1999)}…` : result,
          );
        } catch {
          // The note is best effort: a broken channel keeps the task alive.
        }
      }
    }

    if (options.signal?.aborted) {
      return fail("run interrupted", "skipped");
    }
    if (deps.budget.cap !== undefined) {
      const candidateKnown = deps.budget.known() && costKnown;
      const candidateSpent = deps.budget.spent() + cost;
      if (!candidateKnown) {
        const reason = "cost is unknown; --max-cost cannot be enforced safely";
        deps.budget.stop(reason);
        return stopForBudget(reason);
      }
      if (candidateSpent > deps.budget.cap) {
        const reason = `cost limit exceeded: ~$${candidateSpent.toFixed(4)} > $${deps.budget.cap.toFixed(4)}`;
        deps.budget.stop(reason);
        return stopForBudget(reason);
      }
    }
    if (execution.status !== "succeeded") {
      return fail(`executor failed: ${execution.error ?? "no answer"}`, "blocked");
    }

    const current = await runGate(options.checks, workDir, { signal: options.signal });
    gate = applyBaseline(taskBaseline, current);
    if (options.signal?.aborted || gate.aborted) {
      return fail("run interrupted", "skipped");
    }
    if (gate.status === "failed") {
      // Keep the attempt as a branch even though it failed the gate: the next
      // attempt reads its diff, and nothing is merged, so the project never
      // sees unverified code.
      if (!attachAgentCommit(options.projectDir, workDir, branch, prepared.baseCommit)) {
        return fail("cannot attach a branch to the agent's commit", "blocked");
      }
      const kept = commitWorktree({
        projectDir: options.projectDir,
        workDir,
        branch,
        message: `deus: ${task.title} (attempt ${claim.attempt}, gate failed)\n\nRun: ${options.runId}`,
      });
      const keptBranch =
        kept.status === "committed" || kept.status === "existing" ? branch : undefined;

      board.submit(
        task.boardTaskId,
        claim.claimToken,
        verificationOf("failed", { gate }),
        {
          summary: `gate failed: ${gate.error ?? "checks failed"}`,
          artifacts: [
            ...(keptBranch ? [keptBranch] : []),
            ...(sessionID ? [sessionID] : []),
          ],
        },
      );
      board.addMessage(task.boardTaskId, actor, `gate failed: ${gate.error ?? "checks failed"}`.trim());
      return {
        ...base,
        status: "review",
        boardStatus: "review",
        workDir,
        sessionID,
        gate,
        cost,
        costKnown,
        reason: gate.error,
      };
    }

    if (options.signal?.aborted) {
      return fail("run interrupted", "skipped");
    }
    if (!attachAgentCommit(options.projectDir, workDir, branch, prepared.baseCommit)) {
      return fail("cannot attach a branch to the agent's commit", "blocked");
    }

    const outcome = await completeExternalTask({
      task,
      deps,
      claimToken: claim.claimToken,
      workDir,
      branch,
      baseCommit: prepared.baseCommit,
      baseBranch: prepared.baseBranch,
      gate,
      baseline: taskBaseline,
      message: `deus: ${task.title}\n\nRun: ${options.runId}\nTask: ${task.boardTaskId}\nAttempt: ${claim.attempt}`,
      noChanges: "session",
      sessionID,
    });

    switch (outcome.kind) {
      case "merged":
        baseline.value = outcome.post;
        return {
          ...base,
          status: "merged",
          boardStatus: "done",
          branch,
          workDir: options.keepWorktrees ? workDir : undefined,
          commit: outcome.commit,
          sessionID,
          gate,
          cost,
          costKnown,
        };
      case "no-changes":
        return {
          ...base,
          status: "review",
          boardStatus: "review",
          workDir,
          sessionID,
          gate,
          cost,
          costKnown,
          reason: "no changes",
        };
      case "review":
        return {
          ...base,
          status: "review",
          boardStatus: "review",
          branch,
          workDir,
          sessionID,
          gate,
          cost,
          costKnown,
          reason: outcome.reason,
        };
      case "blocked":
        return fail(outcome.reason, "blocked");
      case "cancelled":
        return fail(outcome.reason, "skipped");
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return fail(reason, "error");
  }
}

/**
 * A run that starts while the lock is free is looking at tasks left `running`
 * by a run that died. Their executor is gone and `claim` never takes them, so
 * without this they wait for a human who does not know they exist.
 */
function recoverRunningTasks(
  board: Board,
  fallbackActor: string,
  projectDir: string,
  onProgress?: (message: string) => void,
  onlyRun?: string,
): TaskRunResult[] {
  const recovered: TaskRunResult[] = [];
  const leads = new Map(board.listTeams().map((team) => [team.teamId, team.leadAgent]));

  // Project-wide on purpose: the crash note is project-wide, and holding the
  // lock proves no run is alive, so a stuck task may belong to any team.
  for (const task of board.list({ status: "running", limit: 1_000 })) {
    // Stack cards have their own recovery: an attached `stack_run` and a card
    // checkpoint, not a worker session ref.
    if (task.flow !== "session") continue;
    // An explicit resume owns only its own id: tasks of other crashed runs are
    // left to their own resume (or to the next normal run).
    if (onlyRun !== undefined && task.executionRef?.split("/")[0] !== onlyRun) continue;

    // The runner writes `<runId>/<boardTaskId>`. Anything else was set by a
    // human or another tool through --board-task start and is not ours to end.
    if (!RUNNER_REF.test(task.executionRef ?? "")) {
      onProgress?.(
        `${task.boardTaskId} is running without a runner ref; leave it to its owner ` +
          `or run --board-task block --board-id ${task.boardTaskId}`,
      );
      continue;
    }

    const actor = leads.get(task.teamId) ?? fallbackActor;
    const run = task.executionRef?.split("/")[0];
    const branches = branchesMatching(projectDir, `deus/t-${task.boardTaskId}-*`);
    const reason =
      `the previous run${run ? ` ${run}` : ""} did not finish (attempt ${task.attempt}); ` +
      `check git log --grep ${run ?? task.boardTaskId} — the merge may have landed` +
      (branches.length > 0
        ? `; branches: ${branches.slice(0, 3).join(", ")}`
        : "; the attempt left no branch");

    try {
      board.block(task.boardTaskId, actor, reason.slice(0, 500));
      recovered.push({
        boardTaskId: task.boardTaskId,
        title: task.title,
        status: "blocked",
        boardStatus: "blocked",
        costKnown: true,
        reason,
        branch: branches[0],
      });
      onProgress?.(`recovered ${task.boardTaskId}: ${reason}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // If the task left `running` in the meantime, someone else acted; that is
      // not a failure. If it is still running, the operator must know.
      if (board.getTask(task.boardTaskId)?.status === "running") {
        recovered.push({
          boardTaskId: task.boardTaskId,
          title: task.title,
          status: "error",
          boardStatus: "running",
          costKnown: true,
          reason: `cannot recover a task left running: ${message}`,
        });
        onProgress?.(
          `error: ${task.boardTaskId} is still running and cannot be recovered (${message})`,
        );
      }
    }
  }

  return recovered;
}

/**
 * Stack recovery runs on every locked run, before task selection:
 *  - `running` with a valid card is parked (awaiting_spec or a human retry)
 *    instead of being resumed blindly;
 *  - a missing card with an empty/absent directory is recovered in place with
 *    one `Board.recoverStack` call, preserving `stack_run`/`attempt`;
 *  - a missing card with artifacts, or an unreadable/foreign card, is blocked;
 *  - a valid `blocked` card is a human retry path and is never touched.
 */
function recoverStackTasks(
  board: Board,
  fallbackActor: string,
  projectDir: string,
  onProgress?: (message: string) => void,
): TaskRunResult[] {
  const recovered: TaskRunResult[] = [];
  const leads = new Map(board.listTeams().map((team) => [team.teamId, team.leadAgent]));

  for (const task of board.list({ limit: 1_000 })) {
    if (task.flow === "session" || task.stackRun === undefined) continue;
    if (task.status !== "running" && task.status !== "blocked") continue;

    const actor = leads.get(task.teamId) ?? fallbackActor;
    const stackRun = task.stackRun;
    const base = {
      boardTaskId: task.boardTaskId,
      title: task.title,
      // A stack card's spend is never known to `team.json` in 2a, including a
      // recovery that opens no session.
      costKnown: false,
    };
    const block = (reason: string): void => {
      const note = reason.slice(0, 500);
      try {
        board.block(task.boardTaskId, actor, note);
        recovered.push({
          ...base,
          status: "blocked",
          boardStatus: board.getTask(task.boardTaskId)?.status ?? "blocked",
          reason: note,
        });
        onProgress?.(`recovered ${task.boardTaskId}: ${note}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (board.getTask(task.boardTaskId)?.status === task.status) {
          recovered.push({
            ...base,
            status: "error",
            boardStatus: task.status,
            reason: `cannot recover the stack card: ${message}`,
          });
          onProgress?.(`error: ${task.boardTaskId} stack recovery failed (${message})`);
        }
      }
    };

    let snapshot: CardSnapshot | undefined;
    let broken: string | undefined;
    let cardDir: string | undefined;
    try {
      cardDir = cardDirFor(projectDir, stackRun, task.boardTaskId);
      snapshot = readCard(projectDir, stackRun, task.boardTaskId);
    } catch (error) {
      if (error instanceof CardCheckpointError) {
        broken = error.message;
      } else {
        throw error;
      }
    }

    if (snapshot === undefined && broken === undefined) {
      if (cardDir === undefined || !cardDirHasFiles(cardDir)) {
        // No checkpoint and nothing to preserve: park the same run in the
        // backlog without a durable blocked detour. `stack_run` and `attempt`
        // stay, so the next run recreates the checkpoint and starts discover.
        try {
          board.recoverStack(
            task.boardTaskId,
            actor,
            "the stack run left no card checkpoint; the next run recreates it",
          );
          onProgress?.(`recovered ${task.boardTaskId}: stack returned to the backlog`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          recovered.push({
            ...base,
            status: "error",
            boardStatus: task.status,
            reason: `cannot recover the missing card: ${message}`,
          });
          onProgress?.(`error: ${task.boardTaskId} stack recovery failed (${message})`);
        }
        continue;
      }
      broken = "card.json is missing but the card directory has artifacts";
    }

    if (broken !== undefined) {
      // A `blocked` task with a broken/missing card is already stopped; only a
      // running task needs the board transition.
      if (task.status === "running") block(`invalid_checkpoint: ${broken}`);
      continue;
    }
    if (snapshot === undefined) continue;

    const card = snapshot.card;
    if (card.phase === "awaiting_spec" && card.approval === undefined) {
      // Idempotent parking: the card says waiting, the run crashed before the
      // board followed. No session is opened in recovery.
      try {
        board.awaitSpec(task.boardTaskId, actor, {
          reason: "the interrupted run left the card awaiting a spec",
          stackRun,
        });
        onProgress?.(`recovered ${task.boardTaskId}: parked in awaiting_spec`);
      } catch (error) {
        block(
          `cannot park the awaiting-spec card: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      continue;
    }

    // A valid blocked card is the human retry path; nothing to recover. This
    // must come before the incomplete-phase tail: `board.block` from `blocked`
    // is an invalid transition and would fail every run that sees the pair.
    if (task.status === "blocked") continue;

    // A running card with no live session is an unfinished phase: block it with
    // a retry reason. Implementing is no different from any other phase.
    if (card.phase !== "awaiting_spec") markCardBlocked(projectDir, snapshot, onProgress);
    const run = task.executionRef?.split("/")[0];
    block(
      `the previous run${run ? ` ${run}` : ""} did not finish the stack card ` +
        `(phase=${card.phase}, attempt ${task.attempt}); retry the task to resume it`,
    );
  }

  return recovered;
}

function toTaskRecord(task: TaskRunResult): TeamTaskRecord {
  return {
    boardTaskId: task.boardTaskId,
    title: task.title,
    status: task.status,
    boardStatus: task.boardStatus,
    agent: task.agent,
    model: task.model,
    branch: task.branch,
    commit: task.commit,
    sessionID: task.sessionID,
    reason: task.reason,
    lead: task.lead,
  };
}

/**
 * The run record is per run, not per invocation: tasks a resumed run finished
 * earlier stay in it, and a task attempted again replaces its own entry.
 */
function mergedTaskRecords(
  previous: readonly TeamTaskRecord[],
  current: ReadonlyMap<string, TaskRunResult>,
): TeamTaskRecord[] {
  const byId = new Map(previous.map((task) => [task.boardTaskId, task]));
  for (const [id, task] of current) byId.set(id, toTaskRecord(task));
  return [...byId.values()];
}

function recordStatus(
  tasks: readonly TeamTaskRecord[],
  summary: TeamRunSummary,
  aborted: boolean,
): TeamRunStatus {
  if (aborted || tasks.some((task) => task.reason === "interrupted")) return "interrupted";
  if (summary.errors > 0 || summary.costCapped) return "failed";
  if (
    summary.review + summary.blocked + summary.waiting + (summary.awaitingSpec ?? 0) >
    0
  ) {
    return "waiting";
  }
  return "succeeded";
}

export async function runCodingTeam(
  client: OpenCodeClient,
  board: Board,
  options: CodingTeamOptions,
): Promise<TeamRunResult> {
  if (!RUN_ID.test(options.runId)) {
    throw new TeamError("invalid_input", `run id must look like run-<id>, got ${options.runId}`);
  }
  if (options.checks.length === 0) {
    throw new TeamError(
      "no_checks",
      "a coding team cannot mark work done without checks; add \"checks\" to deus.json",
    );
  }
  // Deterministic guard order, all before taskSettings/budget/claim:
  // the flow-gate keeps a stack card from running without its runtime. The
  // cost cap is enforced by the stack preflight and the per-session aggregate
  // gate, so it must not refuse the run here.
  const activeStackTasks = selectedStackTasks(board, options.teamId, options.taskIds);
  if (activeStackTasks.length > 0 && options.cardStack === undefined) {
    throw new TeamError("invalid_input", "flow=stack disabled in this build");
  }

  let settings: Map<string, TaskSettings>;
  try {
    // Every model and assignee is validated before the run claims a task or
    // opens a session, including tasks that are not ready yet.
    settings = planTeamTasks(board, options);
    preflightCostCap(
      options.maxCost,
      options.modelExplicit
        ? [options.model]
        : [...new Set([options.model, ...[...settings.values()].map((entry) => entry.model)])],
      "team tasks",
    );
  } catch (error) {
    if (error instanceof TeamError) throw error;
    throw new TeamError("invalid_input", error instanceof Error ? error.message : String(error));
  }

  for (const agent of options.policies?.missing([
    ...new Set([...settings.values()].map((entry) => entry.agent)),
  ]) ?? []) {
    options.onProgress?.(
      `agent "${agent}" has no entry in .opencode/agents; workspace and budget are not applied`,
    );
  }

  // A card parked for a human spec is a pause, not an operator error: name it
  // in the progress and leave it for the next run after `spec-ready`.
  if (options.taskIds !== undefined) {
    const requested = new Set(options.taskIds);
    for (const task of listTeamTasks(board, options.teamId)) {
      if (task.status !== "awaiting_spec" || !requested.has(task.boardTaskId)) continue;
      options.onProgress?.(
        `warn: ${task.boardTaskId} is awaiting spec; it will not run until a human marks it ready`,
      );
    }
  }

  const parallel = Math.min(
    MAX_PARALLEL,
    Math.max(1, Math.trunc(options.maxParallel ?? DEFAULT_MAX_PARALLEL)),
  );
  const projectDir = options.projectDir;

  // A resume continues one recorded run: a checkpoint of another team (or a
  // pipeline) is an operator mistake, not something to repair silently.
  let resumeRecord: TeamRunRecord | undefined;
  if (options.resume === true) {
    try {
      resumeRecord = loadTeamRun(projectDir, options.runId);
    } catch (error) {
      if (error instanceof TeamRecordError) throw new TeamError(error.code, error.message);
      throw error;
    }
    if (resumeRecord !== undefined && resumeRecord.teamId !== options.teamId) {
      throw new TeamError(
        "invalid_input",
        `run ${options.runId} belongs to team ${resumeRecord.teamId}, not ${options.teamId}`,
      );
    }
    if (resumeRecord === undefined) {
      options.onProgress?.(
        `resume ${options.runId}: no team checkpoint; continuing from the board`,
      );
    } else if (resumeRecord.model !== options.model) {
      options.onProgress?.(
        `resume ${options.runId}: model ${options.model} (checkpoint recorded ${resumeRecord.model})`,
      );
    }
    const resumedGate = resumeRecord?.finalGate;
    if (resumedGate?.status === "failed") {
      options.onProgress?.(
        `warn: run ${options.runId} failed its final gate on ${resumedGate.head.slice(0, 7)}; ` +
          `the next exit checks the tree again`,
      );
    }
  }

  // Agent budgets are per run, so a resumed attempt must continue its counts,
  // not restart them. A checkpoint from before usage was recorded cannot do
  // that: say so instead of pretending the spend is zero.
  const agentUsage = emptyAgentUsage();
  if (resumeRecord?.agentUsage !== undefined) {
    Object.assign(agentUsage, resumeRecord.agentUsage);
  } else if (
    resumeRecord !== undefined &&
    resumeRecord.tasks.length > 0 &&
    [...settings.values()].some((entry) => options.policies?.budgetFor(entry.agent) !== undefined)
  ) {
    options.onProgress?.(
      "warn: the checkpoint has no agent usage; agent budgets start from zero",
    );
  }

  const lock = acquireProjectLock(projectDir, options.runId, "team");
  let leadDir: string | undefined;
  let shortRunId: string | undefined;
  let recovered: TaskRunResult[] = [];
  const preserveWorktrees = new Set<string>();
  try {
    // Recovery comes before any other check: a run killed inside `git merge`
    // leaves a dirty tree, and the dirty check would otherwise hide the task
    // that is stuck in `running`.
    const ownerTeam = board.listTeams().find((row) => row.teamId === options.teamId);
    const recoveryActor = ownerTeam?.leadAgent ?? options.actor ?? "team";
    const crashed = readCrashMarker(projectDir);

    if (lock.tookOverStale || crashed !== undefined) {
      recovered = recoverRunningTasks(board, recoveryActor, projectDir, options.onProgress);
    } else if (options.resume === true) {
      // The operator says the previous process is gone: its own leftover
      // `running` tasks are debris even without a crash note.
      recovered = recoverRunningTasks(
        board,
        recoveryActor,
        projectDir,
        options.onProgress,
        options.runId,
      );
    } else {
      // Someone may have deleted a stale lock by hand. We cannot be sure a run
      // died, so we only point at what looks like runner debris.
      for (const task of board.list({ teamId: options.teamId, status: "running", limit: 1_000 })) {
        if (task.flow !== "session") continue;
        if (!RUNNER_REF.test(task.executionRef ?? "")) continue;
        options.onProgress?.(
          `warn: ${task.boardTaskId} is still running from ${task.executionRef}; ` +
            `run --board-task block --board-id ${task.boardTaskId} --board-actor ${recoveryActor}`,
        );
      }
    }

    // Stack recovery is idempotent and session-free; it closes the
    // attach↔card and blocked+missing-card windows on every locked run.
    if (options.cardStack !== undefined) {
      recovered = [
        ...recovered,
        ...recoverStackTasks(board, recoveryActor, projectDir, options.onProgress),
      ];
    }

    // The note is project-wide, so it may describe a crash in another team. It
    // is cleared only when no runner-owned task is left running anywhere.
    if (crashed !== undefined) {
      const stillRunning = board
        .list({ status: "running", limit: 1_000 })
        .some((task) => RUNNER_REF.test(task.executionRef ?? ""));
      if (!stillRunning) clearCrashMarker(projectDir);
    }

    // Crash-guard (§1.9): the lock proves no adapter is alive right now, but
    // after an adapter crash the lock is released while its partial marker
    // set stays ready on the board. Refuse before worktreeStatus/baseline/
    // claim — also on --resume — so a partial set is never executed.
    const guard = detectPartialPlanSet(board, { projectDir, teamId: options.teamId });
    if (!guard.ok) throw new TeamError("partial_set", guard.message);

    // Everything below is per run, not per round: one lock, one baseline, one
    // merge queue, one sweep.
    const status = worktreeStatus(projectDir);
    if (status === undefined) {
      throw new TeamError("not_git", "cannot read the project worktree");
    }
    if (status.length > 0) {
      throw new TeamError(
        "dirty_worktree",
        "commit or stash your changes first: a team run merges into a clean project",
      );
    }

    const short = shortRun(options.runId);
    shortRunId = short;
    if (options.resume === true) {
      // Worktrees of the crashed attempt may hold uncommitted work: this
      // invocation sweeps only what it creates itself.
      preserveExistingWorktrees(projectDir, short, preserveWorktrees);
      if (preserveWorktrees.size > 0) {
        options.onProgress?.(
          `resume: kept worktrees of the previous attempt: ${[...preserveWorktrees].join(", ")}`,
        );
      }
    }
    let baseline: GateResult = {
      status: "skipped",
      checks: [],
      durationMs: 0,
      warnings: ["run was interrupted before baseline"],
    };
    // The final gate is judged against the run's persisted baseline;
    // `baselineBox` moves with merges and the resume-start baseline may
    // already be red. On resume the recorded baseline is only read, never
    // recomputed for the final gate.
    let baselineHead: string | undefined;
    let runBaseline =
      options.resume === true ? readRunBaseline(projectDir, options.runId) : undefined;
    if (!options.signal?.aborted) {
      const prepared = prepareWorkdir(projectDir, `baseline-${short}`, true);
      if (!prepared.worktree) {
        throw new TeamError("not_git", "--team-run needs a git repository with a checked-out branch");
      }
      try {
        // HEAD of the already-created baseline worktree (detached), before
        // its removal: the same commit the baseline checks ran on.
        baselineHead = revParse(prepared.workDir, "HEAD") ?? prepared.baseCommit;
        const current = await runGate(options.checks, prepared.workDir, {
          signal: options.signal,
        });
        if (current.aborted || options.signal?.aborted) {
          throw new TeamError("interrupted", "run interrupted during baseline");
        }
        baseline = applyBaseline(undefined, current);
        options.onProgress?.(`baseline: ${baseline.status}`);
        if (options.resume !== true && baselineHead !== undefined) {
          runBaseline = { head: baselineHead, gate: baseline };
          try {
            writeRunBaseline(projectDir, options.runId, runBaseline);
          } catch (error) {
            options.onProgress?.(
              `warn: cannot record the run baseline: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      } finally {
        removeWorkdir(projectDir, prepared.workDir);
      }
    }

    const actor = options.actor ?? "team";
    const agent = options.agent ?? "build";
    const executor: Executor =
      options.executor ??
      new SessionExecutor(client, {
        ...teamSessionOptions(options),
        onLog: (line) => options.onProgress?.(line),
      });

    let mergeTail: Promise<unknown> = Promise.resolve();
    const mergeLock = <T>(fn: () => Promise<T> | T): Promise<T> => {
      const run = mergeTail.then(fn, fn);
      mergeTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    };

    // A resume continues one run: the global cap must see the money already
    // spent, not only the current invocation. The checkpoint stores total and
    // lead cost, so work spend is the difference; no new schema field is needed.
    const priorSummary = resumeRecord?.summary;
    const appliedUsageKeys = new Set(resumeRecord?.summary.appliedUsageKeys ?? []);
    // Pending keys do not mutate `agentUsage`; they only make the agent view
    // unknown until the matching complete entry arrives (M2).
    const pendingByAgent = new Map<string, Set<string>>();
    let workCost = priorSummary ? Math.max(0, priorSummary.cost - priorSummary.leadCost) : 0;

    // Card knownness is recomputed from the ledger, not inherited from the
    // prior summary (M3). Session/lead unknown stays in `agentUsage` and is
    // AND-ed separately, so a card recompute cannot heal it (Major 3).
    let cardKnown = true;
    if (resumeRecord !== undefined && appliedUsageKeys.size > 0) {
      try {
        const ledgers: CardUsage[][] = [];
        const seen = new Set<string>();
        for (const key of appliedUsageKeys) {
          const parts = parseAppliedUsageKey(key);
          const id = `${parts.stackRun}/${parts.taskId}`;
          if (seen.has(id)) continue;
          seen.add(id);
          // Scope (Minor 4): validate every referenced task, selected or not.
          const snapshot = readCard(projectDir, parts.stackRun, parts.taskId);
          ledgers.push(snapshot?.card.usage ?? []);
        }
        cardKnown = recomputeCardKnown(appliedUsageKeys, ledgers);
      } catch (error) {
        if (error instanceof TeamError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new TeamError("invalid_checkpoint", message);
      }
    }
    let workCostKnown = cardKnown;
    let leadCost = priorSummary?.leadCost ?? 0;
    let leadCostKnown = priorSummary?.leadCostKnown ?? true;
    let budgetStopped = false;
    let budgetReason: string | undefined;
    const costNow = () => workCost + leadCost;
    const runCostKnown = (): boolean =>
      workCostKnown &&
      persistedAgentUsageKnown(agentUsage) &&
      leadCostKnown &&
      pendingCount(pendingByAgent) === 0;
    const cap = options.maxCost;
    if (priorSummary !== undefined) {
      options.onProgress?.(
        `resume ${options.runId}: continuing with cost ${
          runCostKnown() ? `~$${costNow().toFixed(4)}` : "unknown"
        }`,
      );
    }
    const budget: TeamBudget = {
      cap,
      spent: costNow,
      known: runCostKnown,
      stopped: () => budgetStopped,
      stop: (reason) => {
        budgetStopped = true;
        budgetReason ??= reason;
        options.onProgress?.(`cost budget stopped: ${reason}`);
      },
    };
    const blockedReason = (): string | undefined => {
      if (budgetStopped) return budgetReason ?? "cost budget stopped";
      if (cap === undefined) return undefined;
      if (!budget.known()) return "cost is unknown; --max-cost cannot be enforced safely";
      if (costNow() >= cap) return `cost cap reached (~$${costNow().toFixed(4)}), stopping`;
      return undefined;
    };
    const baselineBox = { value: baseline };
    const deps: Deps = {
      client,
      board,
      options,
      actor,
      agent,
      settings,
      executor,
      mergeLock,
      count: { value: 0 },
      budget,
      agentUsage,
      pendingByAgent,
      preserveWorktrees,
      reconcileCardUsage,
    };

    const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
    const maxRounds = Math.min(
      MAX_ROUNDS,
      Math.max(1, Math.trunc(options.maxRounds ?? maxAttempts)),
    );
    if (options.maxRounds === undefined && maxAttempts > MAX_ROUNDS) {
      options.onProgress?.(
        `auto-lead: rounds default ${maxAttempts} clamped to ${MAX_ROUNDS}; pass --team-max-rounds`,
      );
    }

    const leadActor = options.leadActor ?? "auto-lead";
    // One round cannot correct anything, so there is nothing for a lead to do.
    const autoLead = options.autoLead === true && maxRounds > 1;
    if (options.autoLead === true && !autoLead) {
      options.onProgress?.("auto-lead: skipped, a single round cannot correct anything");
    }
    // An empty directory: even a tool the deny list does not name would find
    // nothing to read or change.
    leadDir = autoLead ? path.join(projectDir, ".deus", "lead", short) : undefined;
    if (leadDir !== undefined) fs.mkdirSync(leadDir, { recursive: true });

    const advisor: LeadAdvisor | undefined = autoLead
      ? options.advisor ??
        createLeadAdvisor(client, {
          model: options.model,
          timeoutMs: options.timeoutMs,
          agent: options.leadAgent ?? agent,
          workDir: leadDir as string,
          signal: options.signal,
          onLog: (line) => options.onProgress?.(line),
        })
      : undefined;

    // One record per task, last write wins: a task that fails in round 1 and
    // merges in round 2 must not be counted twice.
    const results = new Map<string, TaskRunResult>(
      recovered.map((task) => [task.boardTaskId, task]),
    );
    const attempted = new Set<string>();
    const adjudicated = new Set<string>();
    let rounds = 0;
    let mergedThisRound = 0;

    // Evidence survives a crash: the board is the source of truth for task
    // status, this checkpoint is what `--resume` reads and a human inspects.
    // A broken checkpoint is a warning, not a reason to lose finished merges.
    const previousTasks = resumeRecord?.tasks ?? [];
    // The marker is the last verdict that really ran: a skip on this exit
    // (or a running checkpoint mid-run) never hides an earlier failure.
    let lastFinalGate = resumeRecord?.finalGate;
    let recordWarning = false;
    const persistRun = (
      forced?: TeamRunStatus,
      final?: TeamRunResult,
    ): { ok: boolean; error?: string } => {
      const tasks = mergedTaskRecords(previousTasks, results);
      const previous = resumeRecord?.summary;
      const summary: TeamRunSummary = {
        merged: tasks.filter((task) => task.status === "merged").length,
        review: tasks.filter((task) => task.status === "review").length,
        blocked: tasks.filter((task) => task.status === "blocked").length,
        errors: tasks.filter((task) => task.status === "error").length,
        skipped: tasks.filter((task) => task.status === "skipped").length,
        waiting: final?.waiting ?? 0,
        awaitingSpec: final?.awaitingSpec ?? previous?.awaitingSpec ?? 0,
        rounds: (previous?.rounds ?? 0) + rounds,
        cost: costNow(),
        costKnown: runCostKnown(),
        leadCost,
        leadCostKnown,
        costCapped: budget.stopped() || (previous?.costCapped ?? false),
        appliedUsageKeys: [...appliedUsageKeys].sort(),
      };
      const status =
        forced ?? recordStatus(tasks, summary, options.signal?.aborted === true);
      const now = new Date().toISOString();
      const marker = nextFinalGate(lastFinalGate, final?.finalGate);
      try {
        writeTeamRecord(projectDir, {
          version: 1,
          kind: "team",
          runId: options.runId,
          teamId: options.teamId,
          model: options.model,
          checks: options.checks,
          taskIds: options.taskIds,
          createdAt: resumeRecord?.createdAt ?? now,
          updatedAt: now,
          status,
          tasks,
          summary,
          agentUsage: { ...agentUsage },
          finalGate: marker,
        });
        lastFinalGate = marker;
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!recordWarning) {
          recordWarning = true;
          options.onProgress?.(`warn: cannot write the team checkpoint: ${message}`);
        }
        return { ok: false, error: message };
      }
    };

    /**
     * The one card→team contour: read the durable ledger, apply only new
     * complete keys, then persist delta + agentUsage + keys in one write.
     * Idempotent; a write failure is returned so the caller can fail closed.
     */
    function reconcileCardUsage(taskId: string, stackRun: string): { ok: boolean; error?: string } {
      let entries: ReadonlyArray<CardUsage>;
      try {
        entries = readCard(projectDir, stackRun, taskId)?.card.usage ?? [];
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      let next: LedgerReconcileResult;
      try {
        next = reconcileLedger(
          { appliedKeys: appliedUsageKeys, workCost, workCostKnown, agentUsage, pendingByAgent },
          entries,
        );
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      workCost = next.workCost;
      workCostKnown = next.workCostKnown;
      appliedUsageKeys.clear();
      for (const key of next.appliedKeys) appliedUsageKeys.add(key);
      for (const agent of Object.keys(agentUsage)) delete agentUsage[agent];
      Object.assign(agentUsage, next.agentUsage);
      pendingByAgent.clear();
      for (const [agent, keys] of next.pendingByAgent) pendingByAgent.set(agent, keys);
      return persistRun("running");
    }

    // M5 (§1.4 п.8, §9.4): raise the prior ledger of every selected stack task
    // before the first paid session, so a new/resumed run's cap sees the spend
    // a previous run already made. A foreign/unreadable card is blocked here,
    // not after a claim.
    const priorTasks = listTeamTasks(board, options.teamId).filter(
      (task) =>
        task.flow !== "session" &&
        task.stackRun !== undefined &&
        task.status !== "done" &&
        task.status !== "cancelled" &&
        (options.taskIds === undefined || options.taskIds.includes(task.boardTaskId)),
    );
    const priorCards: PriorLedgerCard[] = [];
    for (const task of priorTasks) {
      const stackRun = task.stackRun as string;
      let snapshot: CardSnapshot | undefined;
      try {
        snapshot = readCard(projectDir, stackRun, task.boardTaskId);
      } catch (error) {
        if (!(error instanceof CardCheckpointError)) throw error;
        // Recovery already blocks a broken/missing card on running tasks; a
        // second `board.block` would be an invalid transition. Import only what
        // is readable and leave the board decision to recovery.
        if (task.status !== "blocked") {
          const note = `invalid_checkpoint: ${error.message}`.slice(0, 500);
          try {
            board.block(task.boardTaskId, actor, note);
          } catch (blockError) {
            throw new TeamError(
              "invalid_checkpoint",
              `cannot block ${task.boardTaskId} on an unreadable card: ${
                blockError instanceof Error ? blockError.message : String(blockError)
              }`,
            );
          }
          results.set(task.boardTaskId, {
            boardTaskId: task.boardTaskId,
            title: task.title,
            status: "blocked",
            boardStatus: board.getTask(task.boardTaskId)?.status ?? "blocked",
            costKnown: false,
            reason: note,
          });
          options.onProgress?.(`blocked ${task.boardTaskId}: ${note}`);
        }
        continue;
      }
      if (snapshot !== undefined) {
        priorCards.push({ taskId: task.boardTaskId, stackRun, usage: snapshot.card.usage });
      }
    }
    let imported: LedgerReconcileResult;
    try {
      imported = applyPriorLedgers(
        priorTasks.map((task) => ({
          taskId: task.boardTaskId,
          stackRun: task.stackRun as string,
        })),
        priorCards,
        { appliedKeys: appliedUsageKeys, workCost, workCostKnown, agentUsage, pendingByAgent },
      );
    } catch (error) {
      if (error instanceof TeamError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new TeamError("invalid_checkpoint", message);
    }
    workCost = imported.workCost;
    workCostKnown = imported.workCostKnown;
    appliedUsageKeys.clear();
    for (const key of imported.appliedKeys) appliedUsageKeys.add(key);
    for (const agent of Object.keys(agentUsage)) delete agentUsage[agent];
    Object.assign(agentUsage, imported.agentUsage);
    pendingByAgent.clear();
    for (const [agent, keys] of imported.pendingByAgent) pendingByAgent.set(agent, keys);

    // Fail closed (§11.5 п.3): if the imported checkpoint cannot be written,
    // no claim and no session may start on top of a spend the next run cannot see.
    const bootstrap = persistRun("running");
    if (!bootstrap.ok) {
      throw new TeamError(
        "invalid_checkpoint",
        `cannot write the team checkpoint before the first session: ${bootstrap.error ?? "unknown error"}`,
      );
    }

    const initialCap = capDecision({ spent: costNow(), costKnown: runCostKnown(), cap });
    if (!initialCap.allowed) budget.stop(initialCap.stopReason ?? "cost cap reached");

    for (let round = 1; round <= maxRounds; round++) {
      // On the first round an abort still lets the pool mark every ready task
      // as skipped; the run did not touch the board, and the summary says so.
      if (round > 1 && options.signal?.aborted) break;
      if (round > 1) {
        const blocked = blockedReason();
        if (blocked) {
          budget.stop(blocked);
          break;
        }
      }

      const ready = selectReadyTasks(board, options.teamId, options.taskIds);
      if (ready.length === 0) break;
      rounds = round;
      options.onProgress?.(`round ${round}/${maxRounds}: ${ready.length} task(s), parallel: ${parallel}`);

      mergedThisRound = 0;
      await pool(ready, parallel, async (task) => {
        if (options.signal?.aborted) {
          const previous = results.get(task.boardTaskId);
          results.set(task.boardTaskId, {
            boardTaskId: task.boardTaskId,
            title: task.title,
            status: "skipped",
            boardStatus: task.status,
            costKnown: true,
            reason: "interrupted",
            lead: previous?.lead,
          });
          return;
        }

        const blocked = blockedReason();
        if (blocked) {
          budget.stop(blocked);
          results.set(task.boardTaskId, {
            boardTaskId: task.boardTaskId,
            title: task.title,
            status: "skipped",
            boardStatus: task.status,
            costKnown: true,
            reason: blocked,
            lead: results.get(task.boardTaskId)?.lead,
          });
          return;
        }

        attempted.add(task.boardTaskId);
        const result = await runTask(task, deps, baselineBox);
        // A task that merged in a later round keeps the decision that got it
        // there: the record is per task, the history is not thrown away.
        const previous = results.get(task.boardTaskId);
        results.set(task.boardTaskId, { ...result, lead: previous?.lead ?? result.lead });
        if (task.flow === "session") {
          workCost += result.cost ?? 0;
          if (result.costKnown === false) workCostKnown = false;
        } else if (result.costKnown === false) {
          // The stack delta was already applied by reconciliation; only the
          // unknown flag still propagates.
          workCostKnown = false;
        }
        if (result.status === "merged") mergedThisRound += 1;
        options.onProgress?.(
          `task ${task.boardTaskId}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
        );
        persistRun("running");
      });

      if (cap !== undefined && !budget.known()) {
        budget.stop("cost is unknown; --max-cost cannot be enforced safely");
      } else if (cap !== undefined && costNow() > cap) {
        budget.stop(`cost limit exceeded: ~$${costNow().toFixed(4)} > $${cap.toFixed(4)}`);
      }

      // The last round has nothing to feed: a rework there would never run.
      if (!advisor || round >= maxRounds) break;

      const reviews = board
        .list({ teamId: options.teamId, status: "review", limit: 1_000 })
        .filter(
          (task) =>
            attempted.has(task.boardTaskId) &&
            !adjudicated.has(task.boardTaskId) &&
            results.get(task.boardTaskId)?.status === "review",
        );

      let reworked = 0;
      for (const task of reviews) {
        if (options.signal?.aborted) break;
        const blocked = blockedReason();
        if (blocked) {
          budget.stop(blocked);
          break;
        }

        const gate = gateFromVerification(task.verification);
        const mergeStatus = mergeFromVerification(task.verification);
        const branch = previousBranch(projectDir, task);
        const diff = branch ? branchDiff(projectDir, branch) : undefined;
        if (branch && diff === undefined) {
          options.onProgress?.(`lead: ${task.boardTaskId} branch ${branch} has no readable diff`);
        }
        const events = reworkEvents(board, task.boardTaskId);
        const notes = notesFromEvents(events);
        const reworks = events.length;

        // A call that can only end in an escalate is not worth paying for.
        let decision: LeadDecision;
        if (reworks + 1 >= maxAttempts) {
          decision = {
            decision: "escalate",
            reason: `rework budget is spent (${reworks}/${Math.max(0, maxAttempts - 1)})`,
          };
        } else {
          const verdict = await advisor(
            { task, gate, diff, merge: mergeStatus, notes, reworks },
            options.runId,
            deps.count.value++,
          );
          leadCost += verdict.cost ?? 0;
          const verdictCostKnown = verdict.costKnown ?? isCostKnown({ cost: verdict.cost });
          if (!verdictCostKnown) leadCostKnown = false;
          decision = verdict.decision;
          if (cap !== undefined && !budget.known()) {
            const reason = "cost is unknown; --max-cost cannot be enforced safely";
            budget.stop(reason);
            decision = { decision: "escalate", reason };
          } else if (cap !== undefined && costNow() >= cap) {
            const reason = `cost cap reached after advisor (~$${costNow().toFixed(4)} >= $${cap.toFixed(4)})`;
            budget.stop(reason);
            decision = { decision: "escalate", reason };
          }

          const note = typeof decision.note === "string" ? decision.note.trim() : "";
          if (decision.decision === "rework" && note.length === 0) {
            // The shipped parser never lets this through; a custom advisor can.
            decision = { decision: "escalate", reason: "advisor returned rework without a usable note" };
          } else if (decision.decision === "rework" && notes.some((old) => sameNote(old, note))) {
            decision = {
              decision: "escalate",
              reason: "auto-lead repeated an earlier note; the next attempt would be the same",
            };
          } else if (
            decision.decision === "rework" &&
            mergeStatus !== undefined &&
            mergeStatus !== "merged" &&
            reworks >= 1
          ) {
            decision = {
              decision: "escalate",
              reason: `merge ${mergeStatus} again; ordering of tasks is a human decision`,
            };
          }
        }

        if (decision.decision === "rework") {
          try {
            board.addMessage(task.boardTaskId, leadActor, `auto-lead: ${decision.reason}`);
            board.rework(task.boardTaskId, leadActor, decision.note);
            reworked += 1;
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            decision = { decision: "escalate", reason: `could not return the task: ${reason}` };
          }
        }

        // The record describes what actually happened, not what was attempted.
        const current = results.get(task.boardTaskId);
        if (current) {
          results.set(task.boardTaskId, {
            ...current,
            lead: { decision: decision.decision, reason: decision.reason },
          });
        }
        options.onProgress?.(
          `lead: ${task.boardTaskId} ${decision.decision} (${decision.reason})`,
        );

        if (decision.decision !== "rework") {
          // Escalation is final for this run: the same task must not be put in
          // front of the model again in the next round.
          adjudicated.add(task.boardTaskId);
          try {
            board.addMessage(task.boardTaskId, leadActor, `auto-lead: escalated — ${decision.reason}`);
          } catch {
            // The board moved under us; the run summary still reports it.
          }
        }
      }

      if (reworked === 0) {
        // Only a merge can unblock a dependent task. Without one, looping would
        // just retry the same failing work (a detached repo, a lost claim).
        if (mergedThisRound === 0) break;
        const next = selectReadyTasks(board, options.teamId, options.taskIds);
        if (next.length === 0) break;
      }
    }

    const boardNow = board.list({ teamId: options.teamId, limit: 1_000 });
    const waiting = boardNow.filter(
      (task) =>
        (task.status === "backlog" || task.status === "claimed") &&
        !results.has(task.boardTaskId),
    ).length;
    // A human pause is not team queue: count it on the full team list, the
    // same helper the ready path uses, and keep it out of `waiting`.
    const awaitingSpec = listTeamTasks(board, options.teamId).filter(
      (task) => task.status === "awaiting_spec",
    ).length;

    // A task the lead returned is in the backlog, not waiting for a review.
    // This happens only when the run stops between rounds (cost cap, abort).
    const list = [...results.values()].map((task) => {
      const now = boardNow.find((row) => row.boardTaskId === task.boardTaskId);
      if (now && (now.status === "backlog" || now.status === "claimed") && task.status === "review") {
        return {
          ...task,
          status: "skipped" as const,
          boardStatus: now.status,
          reason: "returned for rework; the run stopped before the next round",
        };
      }
      return task;
    });

    // Final gate on the exit tree, judged against the run's original
    // baseline (`runBaseline`), not the post-merge `baselineBox` that moves
    // with merges. It never moves HEAD and never rolls a merge back.
    const headAtExit = revParse(projectDir, "HEAD");
    const decision = finalGateDecision({
      baseline: runBaseline,
      head: headAtExit,
      aborted: options.signal?.aborted === true,
    });
    let finalGate: FinalGateVerdict;
    let gate: GateResult | undefined;
    if (!decision.run) {
      finalGate = { status: "skipped", reason: decision.reason };
    } else {
      const persisted = runBaseline!; // decision.run guarantees a baseline
      try {
        gate = await gateAtHead(deps, persisted.gate);
        const headAfter = revParse(projectDir, "HEAD");
        if (gate.aborted === true) {
          finalGate = { status: "skipped", reason: "run interrupted" };
        } else if (headMovedDuringGate(decision.head, headAfter)) {
          options.onProgress?.(
            "warn: HEAD moved during the final gate; the next resume will check again",
          );
          finalGate = { status: "skipped", reason: "head moved during gate" };
        } else {
          finalGate = verdictOf(gate, persisted.head, decision.head);
        }
      } catch (error) {
        const crashError = `final gate crashed: ${
          error instanceof Error ? error.message : String(error)
        }`;
        gate = { status: "failed", checks: [], durationMs: 0, error: crashError };
        finalGate = {
          status: "failed",
          baselineHead: persisted.head,
          head: decision.head,
          error: crashError,
          failedChecks: [],
        };
      }
    }

    // Full report artifact, only when the gate really ran (pass or fail).
    // A write failure warns and keeps the verdict/exit code untouched.
    if ((finalGate.status === "passed" || finalGate.status === "failed") && gate !== undefined) {
      const { baselineHead, head } = finalGate;
      let rangeWarning: string | undefined;
      let commits: string[] = [];
      let files: string[] = [];
      // `listFiles` returns [] on any git failure, indistinguishable from an
      // empty range, so the range is gated on revParse/isAncestor first.
      const from = revParse(projectDir, baselineHead);
      const to = revParse(projectDir, head);
      if (from === undefined || to === undefined || !isAncestor(projectDir, baselineHead, head)) {
        rangeWarning = "cannot read the baseline..HEAD range";
      } else {
        commits = listFiles(projectDir, ["log", "--oneline", `${baselineHead}..${head}`]);
        files = listFiles(projectDir, ["diff", "--name-only", baselineHead, head]);
        if (from !== to && commits.length === 0) {
          rangeWarning = "cannot read the baseline..HEAD range";
          commits = [];
          files = [];
        }
      }
      try {
        const written = writeFinalGateReport(
          projectDir,
          options.runId,
          buildFinalGateReport({
            verdict: finalGate,
            gate,
            mergedCards: mergedTaskRecords(previousTasks, results).filter(
              (task) => task.status === "merged",
            ),
            range: { from: baselineHead, to: head, commits, files },
            rangeWarning,
          }),
        );
        finalGate = { ...finalGate, report: written.relative };
      } catch (error) {
        options.onProgress?.(
          `warn: cannot write the final-gate report: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const final: TeamRunResult = {
      runId: options.runId,
      tasks: list,
      merged: list.filter((task) => task.status === "merged").length,
      review: list.filter((task) => task.status === "review").length,
      blocked: list.filter((task) => task.status === "blocked").length,
      errors: list.filter((task) => task.status === "error").length,
      skipped: list.filter((task) => task.status === "skipped").length,
      waiting,
      awaitingSpec,
      rounds,
      cost: costNow(),
      leadCost,
      leadCostKnown,
      costKnown: runCostKnown(),
      costCapped: budgetStopped,
      finalGate,
    };
    // The final queue count is only known here, after the loop.
    persistRun(undefined, final);
    if (finalGate.status === "failed") {
      // Every merged card of the run carries the failure where a human looks
      // (`--board`, `humanNotes`): the report path stands before the error
      // because both readers clip from the head. A note that cannot be
      // written warns; it never takes the marker, the report or exit 1 away,
      // and one card's failure does not skip the others.
      let note =
        `final gate failed on ${finalGate.head.slice(0, 7)}` +
        (finalGate.report !== undefined ? `; report=${finalGate.report}` : "") +
        `; ${finalGate.error.slice(0, 300)}`;
      note = note.slice(0, 500);
      for (const task of mergedTaskRecords(previousTasks, results)) {
        if (task.status !== "merged") continue;
        try {
          board.addHumanMessage(task.boardTaskId, actor, note);
        } catch (error) {
          options.onProgress?.(
            `warn: cannot note ${task.boardTaskId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    return final;
  } finally {
    try {
      if (!options.keepWorktrees && shortRunId !== undefined) {
        sweepWorktrees(projectDir, shortRunId, preserveWorktrees);
      }
      if (leadDir !== undefined) fs.rmSync(leadDir, { recursive: true, force: true });
    } finally {
      lock.release();
    }
  }
}

/** Names this run created: task, baseline and post-gate scratch trees. */
function ownWorktree(name: string, short: string): boolean {
  return (
    name.endsWith(`-${short}`) ||
    name === `baseline-${short}` ||
    name.startsWith(`scratch-${short}-`) ||
    name === `scratch-${short}`
  );
}

/**
 * A resumed run keeps the trees an earlier, crashed invocation left behind:
 * they belong to the run by name but not to this invocation, and they may hold
 * uncommitted work the agent never committed.
 */
function preserveExistingWorktrees(
  projectDir: string,
  short: string,
  preserve: Set<string>,
): void {
  const dir = path.join(projectDir, ".deus", "worktrees");
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    // Only agent task trees: baseline/scratch trees are disposable by design.
    if (entry.startsWith("t-") && entry.endsWith(`-${short}`)) preserve.add(entry);
  }
}

/**
 * Removes the worktrees of this run only. Trees of another run (a pipeline, an
 * earlier crashed run, or one kept with --team-keep-worktrees) are left alone:
 * deleting them could destroy someone's uncommitted work, and nobody asked for
 * a garbage collector here.
 */
function sweepWorktrees(projectDir: string, short: string, preserve: Set<string>): void {
  const dir = path.join(projectDir, ".deus", "worktrees");
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    if (!ownWorktree(entry, short) || preserve.has(entry)) continue;
    try {
      removeWorkdir(projectDir, path.join(dir, entry));
    } catch {
      // Best effort: a busy directory is not worth failing the run.
    }
  }
}
