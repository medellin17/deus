import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { FanoutInputError, type FanoutPhaseSettings, type FanoutSettings } from "./config.ts";
import {
  aggregateFanout,
  assertFanoutManifest,
  assertFanoutSummaries,
  FanoutCheckpointError,
  planFanout,
  type CoverageGap,
  type FanoutManifest,
  type FanoutSummary,
  type FanoutSummaryNode,
} from "./fanout.ts";
import { applyBaseline, runGate } from "./gate.ts";
import {
  confirmedExecutables,
  resolveCheckPreflight,
  type PreflightMissing,
} from "./preflight.ts";
import { isCostKnown, isStepCostKnown, preflightCostCap } from "./pricing.ts";
import {
  assertReviewRoundBinding,
  formatGateFeedback,
  isRunCostKnown,
  persistRunState,
  runDirFor,
  totalCost,
  writeStepArtifact,
} from "./pipeline.ts";
import { ReviewRoundError, validateReviewRound } from "./review-round.ts";
import { IMPLEMENTER_LOCAL, STACK_ROLES, stackPermissions, type StackAgents, type StackRole } from "./roles.ts";
import {
  addAgentUsage,
  agentBudgetError,
  clampBudget,
  emptyAgentUsage,
  isReservedUsageKey,
  readAgentUsage,
  usageOf,
  type AgentBudget,
  type AgentUsage,
} from "./registry.ts";
import {
  assertMechanicalScope,
  parseStackPlan,
  PlanCardLimitError,
  PlanScopeError,
  renderStackPlanMarkdown,
  serializeStackPlan,
  STACK_PLAN_JSON_PATH,
  STACK_PLAN_PATH,
  validateStackPlan,
  type StackPlan,
  type StackPlanCard,
} from "./stack-plan.ts";
import type {
  CheckCommand,
  Executor,
  GateResult,
  PipelineStepDef,
  PlanStep,
  ReviewRoundBinding,
  RunState,
  StepExecution,
} from "./types.ts";
import { formatVerdict, normalizeLegacyVerdict, parseVerdict, type Verdict } from "./verdict.ts";
import { formatImplementerBlock, parseImplementerBlock, type ImplementerBlock } from "./block.ts";
import {
  assertNoOrphanPlanFanoutSlots,
  assertPlanFanoutGeneration,
  assertPlanFanoutManifest,
  assertPlanFanoutNodeSlots,
  assertPlanFanoutSummary,
  buildPlanJudgePrompt,
  formatPlanAccent,
  parsePlanJudgeScores,
  planAccentBlock,
  selectPlanWinner,
  PLAN_FANOUT_JUDGE_INFLIGHT_ERROR,
  PLAN_FANOUT_PENDING_ERROR,
  type PlanFanoutManifest,
  type PlanFanoutSummary,
  type PlanJudgeScore,
} from "./plan-fanout.ts";
import {
  assertMechanicalAgents,
  cardAgent,
  cardChangeBaseline,
  collectStackChangedPaths,
  collectStackDiff,
  formatGateEvidence,
  scopeViolationGate,
  scopeViolations,
  stackFingerprint,
  writeCardDiffArtifact,
  writeCardVerificationArtifact,
  type ChangedPath,
} from "./stack-card.ts";

export const STACK_SPEC_PATH = "SPEC.md";
const MAX_SPEC_CHARS = 200_000;
const MAX_QUESTIONS = 20;
const MAX_QUESTION_CHARS = 2_000;

export interface StackSpec {
  /** Relative to the stack work directory. */
  path: string;
  /** SHA-256 of the exact file bytes. */
  hash: string;
}

export interface StackApproval {
  hash: string;
  approvedAt: string;
}

export interface StackPlanRef {
  path: string;
  /** SHA-256 of the exact rendered PLAN.md bytes. */
  hash: string;
}

interface StackCore {
  version: 1;
  agents: StackAgents;
  /** Per-agent spend and session count; absent in legacy checkpoints. */
  agentUsage?: Record<string, AgentUsage>;
  /** Active fan-out manifest; absent when no fan-out phase is in flight. */
  fanout?: FanoutManifest;
  /** Compact completed fan-out summaries, replaced by `(phase, card)`. */
  lastFanout?: FanoutSummary[];
  /** Monotonic entry counter for fan-out phases; also part of node step ids. */
  fanoutGeneration?: number;
  /** Active plan fan-out (mode B) manifest; absent outside an in-flight wave. */
  planFanout?: PlanFanoutManifest;
  /** Monotonic counter for plan fan-out generations; raised with the manifest. */
  planFanoutGeneration?: number;
  /** Compact summary of the completed plan fan-out wave, for observability. */
  lastPlanFanout?: PlanFanoutSummary;
}

interface ApprovedStackCore extends StackCore {
  spec: StackSpec;
  questions: string[];
  approval: StackApproval;
  /** The oversized-plan rework was already used; reviewer rework stays separate. */
  planLimitRework?: boolean;
  /** The mechanical-without-files rework was already used; reviewer rework stays separate. */
  planScopeRework?: boolean;
}

interface StackCardProgress {
  /** Zero-based index in the accepted plan. */
  currentCard: number;
  /** Verifier reworks already used for this card. */
  cardRework: number;
  /** Planner corrections already used for this card. */
  cardPlanRework: number;
  /** The local executor blocked; this card is owned by the paid implementer. */
  cardEscalated?: boolean;
  /** Local executor's block report, carried into the paid prompt. */
  escalationFeedback?: string;
  /** Plan hash the latest verifier verdict was produced against. */
  verifiedPlanHash?: string;
  /** Snapshot before the latest implement/close attempt; absent outside git. */
  preCardFingerprint?: string;
  /**
   * Changed paths at card entry (scope baseline). Snapshotted once per card;
   * copied verbatim across retries/rework/escalation/replanning so a rogue
   * file from an earlier attempt stays visible. Absent in legacy checkpoints.
   */
  preCardBaseline?: ChangedPath[];
  /** Actionable verifier findings for the next implement attempt. */
  reworkFeedback?: string;
  /** Paid attempts in the current gate retry cycle. */
  gateAttempt: number;
  /** Check output retained for resume if the next provider attempt fails. */
  gateFeedback?: string;
}

interface AcceptedStackCore extends ApprovedStackCore {
  plan: StackPlanRef;
  planRework: number;
  acceptedAt: string;
}

/** Discriminated stack checkpoint. C4 implementing checkpoints may omit card progress. */
export type StackState =
  | (StackCore & { phase: "discover" })
  | (StackCore & {
      phase: "awaiting_spec";
      spec: StackSpec;
      questions: string[];
    })
  | (ApprovedStackCore & {
      phase: "planning";
      planRework: number;
      reworkFeedback?: string;
    })
  | (ApprovedStackCore & {
      phase: "plan_review";
      plan: StackPlanRef;
      planRework: number;
    })
  | (AcceptedStackCore & { phase: "implementing" } & Partial<StackCardProgress>)
  | (AcceptedStackCore & { phase: "verifying" } & StackCardProgress)
  | (AcceptedStackCore & {
      phase: "replanning";
      currentCard: number;
      cardPlanRework: number;
      reworkFeedback?: string;
      preCardBaseline?: ChangedPath[];
    })
  | (AcceptedStackCore & { phase: "closing" } & StackCardProgress & { closedAt?: string });

export type StackPhase = StackState["phase"];

export interface RunStackOptions {
  agents: StackAgents;
  task: string;
  runId: string;
  projectDir: string;
  workDir: string;
  worktree: boolean;
  baseCommit?: string;
  baseBranch?: string;
  model: string;
  /** The explicit run model must override profiles on every resume. */
  modelExplicit?: boolean;
  timeoutMs: number;
  maxCost?: number;
  /** Per-agent budgets from the run registry; absent means no per-agent cap. */
  budgetFor?: (agent: string) => AgentBudget | undefined;
  /** Runner log, e.g. the legacy agent-usage rebuild warning. */
  onLog?: (message: string) => void;
  /** Total attempts for each gated implement/close cycle, including the first. */
  maxAttempts?: number;
  checks?: CheckCommand[];
  checkTimeoutMs?: number;
  /** Compare card/close checks with the untouched worktree; defaults to true. */
  baseline?: boolean;
  /** Opt-in fan-out phase settings; absent means strict n=1 compatibility. */
  fanout?: FanoutSettings;
  /**
   * Review-round binding input (SPEC «Интеграция с V2 runner»): pin this run
   * to one round packet. The runner computes `packetSha256` from the packet
   * bytes and stores `{taskDir, round, packetSha256, status}` in `run.json`
   * before the first session; `status` defaults to `"bound"`. Resume refuses
   * before any step when the stored hash no longer matches the packet bytes,
   * and a resume cannot rebind to another task dir or round. Absent means the
   * run carries no binding and behaves exactly as before.
   */
  reviewRound?: { taskDir: string; round: number; status?: string };
  executor: Executor;
  resume?: RunState;
  approveSpec?: boolean;
  modelFor?: (step: PipelineStepDef) => string;
  signal?: AbortSignal;
  onProgress?: (event: StackProgress) => void;
}

/** Minimal step shape a plan fan-out progress line needs; `StepExecution` is assignable. */
export interface PlanFanoutProgressResult {
  status: "succeeded" | "failed";
  error?: string;
  durationMs: number;
  cost?: number;
  costEstimated?: boolean;
  costKnown?: boolean;
}

export type StackProgress =
  | { type: "discover-start"; attempt: number }
  | { type: "discover-end"; result: StepExecution }
  | { type: "plan-start"; attempt: number }
  | { type: "plan-end"; result: StepExecution }
  | { type: "plan-review-start"; attempt: number }
  | { type: "plan-review-end"; result: StepExecution }
  | { type: "baseline-start" }
  | { type: "baseline-end"; gate: GateResult }
  | { type: "implement-start"; step: PipelineStepDef; attempt: number }
  | { type: "implement-end"; step: PipelineStepDef; result: StepExecution }
  | { type: "verify-start"; step: PipelineStepDef; attempt: number }
  | { type: "verify-end"; step: PipelineStepDef; result: StepExecution }
  | { type: "close-start"; step: PipelineStepDef; attempt: number }
  | { type: "close-end"; step: PipelineStepDef; result: StepExecution }
  | { type: "gate-start"; step: PipelineStepDef; attempt: number }
  | { type: "gate-end"; step: PipelineStepDef; gate: GateResult }
  | { type: "fanout-node-start"; phase: "plan_review" | "verifying"; index: number; n: number; focus: string[]; card?: string }
  | { type: "fanout-node-end"; phase: "plan_review" | "verifying"; index: number; n: number; result: StepExecution; card?: string }
  | { type: "fanout-aggregate"; phase: "plan_review" | "verifying"; result: StepExecution; card?: string }
  | { type: "plan-fanout-node-start"; index: number; n: number; accent: string; stepId: string }
  | { type: "plan-fanout-node-end"; index: number; n: number; accent: string; valid: boolean; invalidReason?: string; result: PlanFanoutProgressResult }
  | { type: "plan-fanout-judge"; result: PlanFanoutProgressResult }
  | { type: "plan-fanout-selected"; winner: number; n: number; score: number; maxScore: 20; tieBreak: "unique" | "lowest-index" }
  | { type: "phase-change"; phase: StackPhase }
  | { type: "run-end"; state: RunState };

export interface StackResult {
  runDir: string;
  state: RunState;
}

export interface ArchitectDraft {
  specMarkdown: string;
  questions: string[];
}

type StackStepOutcome =
  | { kind: "result"; index: number; result: StepExecution }
  | { kind: "error"; index: number; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${where} must be a non-empty string`);
  }
  return value.trim();
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function assertSpecRef(value: unknown): asserts value is StackSpec {
  if (!isRecord(value) || value.path !== STACK_SPEC_PATH || !isHash(value.hash)) {
    throw new Error("stack checkpoint SPEC reference is invalid");
  }
}

function assertPlanRef(value: unknown): asserts value is StackPlanRef {
  if (!isRecord(value) || value.path !== STACK_PLAN_PATH || !isHash(value.hash)) {
    throw new Error("stack checkpoint PLAN reference is invalid");
  }
}

function assertQuestions(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.length > MAX_QUESTIONS) {
    throw new Error("stack checkpoint questions are invalid");
  }
  for (const [index, question] of value.entries()) {
    if (typeof question !== "string" || question.trim().length === 0) {
      throw new Error(`stack checkpoint questions[${index}] is invalid`);
    }
  }
}

function assertAgentUsage(value: unknown): asserts value is Record<string, AgentUsage> {
  readAgentUsage(value, "stack checkpoint");
}

/** Records one attempt before a retry can overwrite the step entry. */
function recordAgentUsage(state: RunState, result: StepExecution): void {
  if (result.sessionID === "" || state.stack === undefined) return;
  state.stack.agentUsage ??= emptyAgentUsage();
  addAgentUsage(state.stack.agentUsage, result.agent, result.cost, isCostKnown(result));
}

/**
 * Best-effort usage for a checkpoint written before agentUsage existed.
 * Both cost and sessions are approximate: an escalation rewrites the step
 * entry, so prior attempts are attributed to the last agent.
 */
function deriveAgentUsage(steps: readonly StepExecution[]): Record<string, AgentUsage> {
  const usage = emptyAgentUsage();
  for (const step of steps) {
    // Synthetic aggregate slots and never-started pending slots are not sessions.
    if (
      step.sessionID === "" ||
      step.error === "fanout node pending" ||
      step.error === PLAN_FANOUT_PENDING_ERROR ||
      step.error === PLAN_FANOUT_JUDGE_INFLIGHT_ERROR
    )
      continue;
    if (isReservedUsageKey(step.agent)) continue;
    const current = usage[step.agent] ?? { cost: 0, costKnown: true, sessions: 0 };
    const cost = (step.cost ?? 0) + (step.priorCost ?? 0);
    const finite = Number.isFinite(cost);
    usage[step.agent] = {
      cost: current.cost + (finite ? cost : 0),
      costKnown: current.costKnown && isStepCostKnown(step) && finite,
      sessions: current.sessions + (Number.isInteger(step.attempt) ? (step.attempt as number) : 1),
    };
  }
  return usage;
}

function assertApproval(value: unknown): asserts value is StackApproval {
  if (
    !isRecord(value) ||
    !isHash(value.hash) ||
    typeof value.approvedAt !== "string" ||
    value.approvedAt.length === 0
  ) {
    throw new Error("stack checkpoint SPEC approval is invalid");
  }
}

function assertRework(value: unknown, where = "planRework"): asserts value is number {
  if (value !== 0 && value !== 1) {
    throw new Error(`stack checkpoint ${where} must be 0 or 1`);
  }
}

function assertCardProgress(value: Record<string, unknown>): void {
  if (!Number.isInteger(value.currentCard) || (value.currentCard as number) < 0 || (value.currentCard as number) > 7) {
    throw new Error("stack checkpoint currentCard must be an integer between 0 and 7");
  }
  assertRework(value.cardRework, "cardRework");
  if (value.cardPlanRework !== undefined) assertRework(value.cardPlanRework, "cardPlanRework");
  if (value.cardEscalated !== undefined && typeof value.cardEscalated !== "boolean") {
    throw new Error("stack checkpoint cardEscalated must be a boolean");
  }
  if (value.escalationFeedback !== undefined) {
    requiredString(value.escalationFeedback, "stack checkpoint escalationFeedback");
  }
  if (value.verifiedPlanHash !== undefined && !isHash(value.verifiedPlanHash)) {
    throw new Error("stack checkpoint verifiedPlanHash is invalid");
  }
  if (!Number.isInteger(value.gateAttempt) || (value.gateAttempt as number) < 0) {
    throw new Error("stack checkpoint gateAttempt must be a non-negative integer");
  }
  if (value.preCardFingerprint !== undefined && !isHash(value.preCardFingerprint)) {
    throw new Error("stack checkpoint preCardFingerprint is invalid");
  }
  if (value.preCardBaseline !== undefined) {
    if (!Array.isArray(value.preCardBaseline)) {
      throw new Error("stack checkpoint preCardBaseline must be an array");
    }
    for (const [index, entry] of value.preCardBaseline.entries()) {
      if (!isRecord(entry)) {
        throw new Error(`stack checkpoint preCardBaseline[${index}] must be an object`);
      }
      requiredString(entry.path, `stack checkpoint preCardBaseline[${index}].path`);
      requiredString(entry.hash, `stack checkpoint preCardBaseline[${index}].hash`);
    }
  }
  if (value.reworkFeedback !== undefined) requiredString(value.reworkFeedback, "stack checkpoint reworkFeedback");
  if (value.gateFeedback !== undefined) requiredString(value.gateFeedback, "stack checkpoint gateFeedback");
}

function assertReplanProgress(value: Record<string, unknown>): void {
  if (!Number.isInteger(value.currentCard) || (value.currentCard as number) < 0 || (value.currentCard as number) > 7) {
    throw new Error("stack checkpoint currentCard must be an integer between 0 and 7");
  }
  if (value.cardPlanRework !== 1) {
    throw new Error("stack checkpoint cardPlanRework must be 1 while replanning");
  }
  if (value.reworkFeedback !== undefined) {
    requiredString(value.reworkFeedback, "stack checkpoint reworkFeedback");
  }
}

function assertStackState(
  value: unknown,
  steps: readonly StepExecution[] = [],
): asserts value is StackState {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error("stack checkpoint has an unsupported version");
  }
  if (!isRecord(value.agents)) throw new Error("stack checkpoint agents are missing");
  for (const role of STACK_ROLES) {
    requiredString(value.agents[role], `stack checkpoint agents.${role}`);
  }
  if (value.agents.implementerLocal !== undefined) {
    requiredString(value.agents.implementerLocal, "stack checkpoint agents.implementerLocal");
  }
  if (value.agents.implementerLocalModel !== undefined) {
    requiredString(value.agents.implementerLocalModel, "stack checkpoint agents.implementerLocalModel");
  }
  if (value.agentUsage !== undefined) assertAgentUsage(value.agentUsage);

  // Fan-out state is validated before the early phase returns so a corrupted
  // manifest on any phase fails closed instead of being silently ignored.
  if (value.fanoutGeneration !== undefined) {
    if (!Number.isInteger(value.fanoutGeneration) || (value.fanoutGeneration as number) < 0) {
      throw new FanoutCheckpointError("stack checkpoint fanoutGeneration must be a non-negative integer");
    }
  }
  if (value.lastFanout !== undefined) assertFanoutSummaries(value.lastFanout);
  if (value.fanout !== undefined) {
    const manifest = value.fanout;
    assertFanoutManifest(manifest, value.phase as string);
    assertFanoutNodeSlots(manifest, steps);
  } else {
    assertNoOrphanFanoutSlots(steps, value.lastFanout as FanoutSummary[] | undefined);
  }

  // Mode B (plan fan-out) is validated the same way, before the phase returns:
  // an active manifest exists only inside `planning` (cleanup is atomic with
  // the transition to `plan_review`), and a stray `plan-g*` slot without a
  // manifest is evidence only up to the completed summary's generation.
  if (value.planFanoutGeneration !== undefined) {
    if (!Number.isInteger(value.planFanoutGeneration) || (value.planFanoutGeneration as number) < 0) {
      throw new FanoutCheckpointError("stack checkpoint planFanoutGeneration must be a non-negative integer");
    }
  }
  if (value.lastPlanFanout !== undefined) assertPlanFanoutSummary(value.lastPlanFanout);
  if (value.planFanout !== undefined) {
    if (value.phase !== "planning") {
      throw new FanoutCheckpointError("plan fan-out manifest exists outside the planning phase");
    }
    if (
      value.planRework === 1 ||
      value.reworkFeedback !== undefined ||
      value.planLimitRework === true ||
      value.planScopeRework === true
    ) {
      throw new FanoutCheckpointError("plan fan-out manifest exists on a single-planner rework path");
    }
    const planHash =
      isRecord(value.plan) && typeof value.plan.hash === "string" ? value.plan.hash : undefined;
    assertPlanFanoutManifest(value.planFanout, steps, planHash);
    assertPlanFanoutGeneration(
      value.planFanout,
      value.planFanoutGeneration as number | undefined,
      value.lastPlanFanout as PlanFanoutSummary | undefined,
    );
    assertPlanFanoutNodeSlots(value.planFanout, steps);
  } else {
    assertPlanFanoutGeneration(
      undefined,
      value.planFanoutGeneration as number | undefined,
      value.lastPlanFanout as PlanFanoutSummary | undefined,
    );
    assertNoOrphanPlanFanoutSlots(steps, value.lastPlanFanout as PlanFanoutSummary | undefined);
  }

  if (value.phase === "discover") return;
  if (value.phase === "awaiting_spec") {
    assertSpecRef(value.spec);
    assertQuestions(value.questions);
    return;
  }
  if (
    value.phase !== "planning" &&
    value.phase !== "plan_review" &&
    value.phase !== "implementing" &&
    value.phase !== "verifying" &&
    value.phase !== "replanning" &&
    value.phase !== "closing"
  ) {
    throw new Error(`stack checkpoint has unknown phase "${String(value.phase)}"`);
  }

  assertSpecRef(value.spec);
  assertQuestions(value.questions);
  assertApproval(value.approval);
  if (value.planLimitRework !== undefined && typeof value.planLimitRework !== "boolean") {
    throw new Error("stack checkpoint planLimitRework is invalid");
  }
  if (value.planScopeRework !== undefined && typeof value.planScopeRework !== "boolean") {
    throw new Error("stack checkpoint planScopeRework is invalid");
  }
  assertRework(value.planRework);
  if (value.phase === "planning") {
    if (value.planRework === 1) requiredString(value.reworkFeedback, "stack checkpoint reworkFeedback");
    return;
  }
  assertPlanRef(value.plan);
  if (value.phase === "plan_review") return;
  requiredString(value.acceptedAt, "stack checkpoint acceptedAt");
  if (value.phase === "replanning") {
    assertReplanProgress(value);
    return;
  }
  if (value.phase === "implementing") {
    const hasProgress =
      value.currentCard !== undefined ||
      value.cardRework !== undefined ||
      value.cardPlanRework !== undefined ||
      value.cardEscalated !== undefined ||
      value.escalationFeedback !== undefined ||
      value.verifiedPlanHash !== undefined ||
      value.gateAttempt !== undefined ||
      value.preCardFingerprint !== undefined ||
      value.preCardBaseline !== undefined ||
      value.reworkFeedback !== undefined ||
      value.gateFeedback !== undefined;
    if (hasProgress) assertCardProgress(value);
    return;
  }
  assertCardProgress(value);
  if (value.phase === "closing" && value.closedAt !== undefined) {
    requiredString(value.closedAt, "stack checkpoint closedAt");
  }
}

/**
 * R4: the manifest owns exactly the node slots of its own generation. A missing
 * slot would make resume guess; an extra one would be rewritten silently.
 */
function assertFanoutNodeSlots(manifest: FanoutManifest, steps: readonly StepExecution[]): void {
  const expected = new Set(manifest.nodes.map((node) => node.stepId));
  for (const stepId of expected) {
    if (!steps.some((step) => step.stepId === stepId)) {
      throw new FanoutCheckpointError(`fanout manifest node slot is missing: ${stepId}`);
    }
  }
  const generationTag =
    manifest.phase === "verifying"
      ? `verify-${manifest.card}-g${manifest.generation}-node-`
      : `plan-review-g${manifest.generation}-node-`;
  for (const step of steps) {
    if (step.stepId.startsWith(generationTag) && !expected.has(step.stepId)) {
      throw new FanoutCheckpointError(`fanout checkpoint has an unexpected node slot: ${step.stepId}`);
    }
  }
}

const FANOUT_NODE_SLOT = /^(?:plan-review|verify-.+)-g(\d+)-node-/;

/**
 * M2: without a manifest, a node slot newer than every summarized generation
 * has no owner. Resume must fail closed instead of guessing a layout.
 */
function assertNoOrphanFanoutSlots(
  steps: readonly StepExecution[],
  summaries: readonly FanoutSummary[] | undefined,
): void {
  let maxGeneration = 0;
  for (const summary of summaries ?? []) {
    if (summary.generation > maxGeneration) maxGeneration = summary.generation;
  }
  for (const step of steps) {
    const match = FANOUT_NODE_SLOT.exec(step.stepId);
    if (match === null) continue;
    if (Number(match[1]) > maxGeneration) {
      throw new FanoutCheckpointError(`fanout checkpoint has a node slot without a manifest: ${step.stepId}`);
    }
  }
}

/**
 * SPEC §4.10: a resumed aggregate must be re-proved from the slot, not guessed.
 * A summary is compared only when one exists for this generation — blocked-by-
 * routing keeps the manifest but writes no summary (R9/R12).
 */
function assertFanoutAggregateSlot(
  state: RunState,
  stack: StackState,
  aggregateStepId: string,
  manifest: FanoutManifest,
  verifyCard: string | undefined,
): void {
  const aggregate = manifest.aggregate;
  if (aggregate === undefined) {
    throw new FanoutCheckpointError("fanout manifest is aggregated without an aggregate verdict");
  }
  const slot = state.steps.find((step) => step.stepId === aggregateStepId);
  if (slot === undefined) {
    throw new FanoutCheckpointError(`fanout aggregate slot is missing: ${aggregateStepId}`);
  }
  let stored: Verdict;
  try {
    stored = parseVerdict(slot.text);
  } catch (error) {
    throw new FanoutCheckpointError(
      `fanout aggregate slot has an invalid verdict: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isDeepStrictEqual(stored, aggregate.verdict)) {
    throw new FanoutCheckpointError("fanout aggregate slot does not match the manifest verdict");
  }
  const digest = crypto.createHash("sha256").update(slot.text, "utf8").digest("hex");
  if (digest !== aggregate.aggregateHash) {
    throw new FanoutCheckpointError("fanout aggregate slot hash does not match the manifest");
  }
  const summary = (stack.lastFanout ?? []).find(
    (item) =>
      item.phase === manifest.phase &&
      item.generation === manifest.generation &&
      (verifyCard === undefined || item.card === verifyCard),
  );
  if (summary === undefined) return;
  if (
    !isDeepStrictEqual(summary.aggregate, aggregate.verdict) ||
    summary.aggregateHash !== aggregate.aggregateHash
  ) {
    throw new FanoutCheckpointError("fanout summary does not match the aggregate manifest");
  }
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

/** Strict parser: architect prose or partial JSON cannot authorize approval. */
export function parseArchitectDraft(text: string): ArchitectDraft {
  const body = stripFence(text);
  if (!body.startsWith("{") || !body.endsWith("}")) {
    throw new Error("architect response must be one JSON object, optionally in one json fence");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw new Error(`architect response is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) throw new Error("architect response must be a JSON object");

  const specMarkdown = requiredString(raw.spec_markdown, "spec_markdown");
  if (specMarkdown.length > MAX_SPEC_CHARS) {
    throw new Error(`spec_markdown must be at most ${MAX_SPEC_CHARS} characters`);
  }
  if (!Array.isArray(raw.questions) || raw.questions.length > MAX_QUESTIONS) {
    throw new Error(`questions must be an array of at most ${MAX_QUESTIONS} items`);
  }
  const questions = raw.questions.map((question, index) => {
    const value = requiredString(question, `questions[${index}]`);
    if (value.length > MAX_QUESTION_CHARS) {
      throw new Error(`questions[${index}] must be at most ${MAX_QUESTION_CHARS} characters`);
    }
    return value;
  });

  return { specMarkdown: `${specMarkdown}\n`, questions };
}

export function buildArchitectPrompt(task: string): string {
  return `Ты выполняешь фазу discover stack pipeline. Изучи проект в текущей рабочей директории и подготовь черновик SPEC.

## Задача

${task}

## Правила

- Только чтение: не изменяй файлы и не запускай команды.
- Сначала изучи существующий код, документацию и решения. Не спрашивай то, что уже можно узнать из репозитория.
- Зафиксируй проблему, сценарии, non-goals, ограничения, инварианты и проверяемые критерии приёмки.
- Если требований не хватает, сохрани черновик и перечисли конкретные вопросы в questions.
- Не создавай PLAN.md и не предлагай реализацию вместо спецификации.

## Формат ответа

Верни ТОЛЬКО один JSON-объект, без markdown и пояснений:

{"spec_markdown":"# SPEC...\\n\\n...","questions":["Конкретный вопрос пользователю"]}

questions должен быть массивом строк; если вопросов нет, используй пустой массив.`;
}

export function buildStackPlannerPrompt(
  task: string,
  specMarkdown: string,
  reworkFeedback?: string,
  questions: string[] = [],
  accentBlock = "",
): string {
  const rework = reworkFeedback
    ? `\n\n## Rework findings\n\n${reworkFeedback}\n\nИсправь план по этим findings. Верни только исправленный JSON.`
    : "";
  const acceptedQuestions =
    questions.length > 0
      ? `\n\n## Открытые вопросы, принятые при approval\n\nПользователь утвердил SPEC с этими вопросами как допущениями. Не блокируй план из-за них; если вопрос влияет на карточку, зафиксируй допущение в degradation или checks.\n\n${questions
          .map((question) => `- ${question}`)
          .join("\n")}`
      : "";
  return `Ты выполняешь фазу planning stack pipeline. Преврати утверждённый SPEC в атомарные карточки для implementer.

## Исходная задача

${task}

## Утверждённый SPEC

${specMarkdown}${acceptedQuestions}

## Правила

- Только чтение: не изменяй файлы и не запускай команды.
- От 1 до 8 карточек, в линейном порядке. DAG и joins не нужны. 8 — это потолок, а не цель: карточек должно быть столько, сколько нужно по смыслу.
- Карточка должна помещаться в одну сессию implementer'а. mechanical — один связный дифф, обычно 1–3 файла, проверки уже известны; если нужна разведка, это exploratory. exploratory — одна неопределённость на карточку.
- Каждая карточка должна быть отдельно проверяемой и иметь откат.
- dependsOn может ссылаться только на более раннюю карточку.
- checks — конкретные команды или проверяемые сценарии. Не выдумывай агентов и права.
- kind: "mechanical" — только если файлы, образец и проверка уже известны из плана/SPEC; иначе "exploratory". Верни kind в каждой карточке.
- files — только литеральные относительные пути, без glob; files обязательное для kind: "mechanical" — укажи все файлы, которые карточка затронет; для exploratory необязательное.
- SPEC.md, PLAN.md и plan.json — runner-owned артефакты. Не включай их в diff карточек и не требуй их отсутствия, неизменности или чистого git status: они появляются до реализации и не являются изменениями карточки.
- Не добавляй работу вне SPEC.
- Если задача меняет поведение/API/конфиг/инвариант, по умолчанию добавляй docs-карточку (doc-builder update-mode: затронутые доки — из INDEX.md целиком, включая статусы в DESIGN-*/ARCHITECTURE, с grep-проверками).${rework}${accentBlock}

## Формат ответа

Верни ТОЛЬКО один JSON-объект, без markdown и пояснений:

{"goal":"...","cards":[{"id":"kebab-case","title":"...","kind":"mechanical|exploratory","files":["..."],"why":"...","what":"...","how":["..."],"dependsOn":[],"degradation":"...","checks":["..."],"rollback":"..."}]}`;
}

export function buildStackReviewerPrompt(
  specMarkdown: string,
  planMarkdown: string,
  planHash: string,
  approvalNote = "",
): string {
  const approval = approvalNote.trim().length > 0 ? `\n\n## Approval\n\n${approvalNote.trim()}` : "";
  return `Ты независимо проверяешь PLAN stack pipeline. Не исправляй его и не переходи к реализации.

## Утверждённый SPEC

${specMarkdown}${approval}

## PLAN.md

SHA-256: ${planHash}

${planMarkdown}

## Правила

- Только чтение: не изменяй файлы и не запускай команды.
- Проверь соответствие SPEC, полноту acceptance-критериев, атомарность карточек, зависимости, проверки, откат и деградацию.
- Атомарность — это размер, а не слово: card должна помещаться в одну сессию implementer'а. mechanical — один связный дифф, ориентир 1–3 файла; exploratory — одна неопределённость. Слишком крупная карточка — это plan-дефект, требуй разделить; слишком мелкая и искусственно разрезанная — требуй склеить.
- Не включай стилистические придирки. Найди реальные дыры.
- Верни ТОЛЬКО один JSON-объект по контракту ниже.

{"verdict":"pass|changes_requested|blocked","defect":"code|plan|spec|environment|none","findings":[{"severity":"critical|major|minor|info","file":"PLAN.md","line":1,"problem":"...","required_change":"..."}],"evidence":["..."]}

pass требует пустой findings и defect=none. changes_requested требует хотя бы один actionable finding и defect=code|plan|spec. blocked требует finding или evidence и defect=code|spec|environment. Для ревью плана изменения карточек — defect=plan; противоречие самого SPEC — defect=spec; отсутствие evidence от окружения — defect=environment.`;
}

export function buildStackImplementPrompt(
  task: string,
  specMarkdown: string,
  planMarkdown: string,
  card: StackPlanCard,
  cardIndex: number,
  reworkFeedback?: string,
  executor: "local" | "paid" = "paid",
  escalationFeedback?: string,
): string {
  const rework = reworkFeedback
    ? `\n\n## Rework verifier findings\n\n${reworkFeedback}\n\nИсправь причину в рамках этой карточки. Верни краткий отчёт о сделанном.`
    : "";
  const localRule =
    executor === "local"
      ? `

- Ты — локальный исполнитель механической карточки. Если нужна разведка (неизвестный API, формат без описания, перебор вариантов, непонятная ошибка) — остановись и верни ровно один JSON-объект:
{"status":"blocked","defect":"needs-exploration","card":"${card.id}","evidence":["file:line — факт"],"conflict":"чего не хватает","minimal_fix":"что должен сделать платный исполнитель"}
Не угадывай API и не пиши заглушки.`
      : "";
  const escalation = escalationFeedback
    ? `\n\n## Escalation feedback\n\n${escalationFeedback}\n\nЛокальный исполнитель не справился с этой карточкой. Учти его evidence, но реши задачу сам.`
    : "";
  return `Ты выполняешь одну карточку утверждённого PLAN stack pipeline.

## Исходная задача

${task}

## Утверждённый SPEC

${specMarkdown}

## Утверждённый PLAN

SHA-256 карточек и порядка зафиксирован runner'ом.

${planMarkdown}

## Текущая карточка ${cardIndex + 1}

${JSON.stringify(card, null, 2)}

## Правила

- Реализуй только эту карточку. Не меняй SPEC.md, PLAN.md и plan.json.
- Изучи текущий diff и существующий код; предыдущие карточки уже могут быть в worktree.
- Выполни указанные проверки карточки, не удаляй и не отключай тесты ради зелёного результата.
- Не делай commit/push и не запускай следующий card: runner остановит gate после этой попытки.
- Если карточка уже реализована предыдущей попыткой, всё равно внеси только необходимые исправления; пустой diff не будет принят, если runner не сообщил обратное.${localRule}${rework}${escalation}`;
}

export function buildStackVerifierPrompt(
  specMarkdown: string,
  planMarkdown: string,
  card: StackPlanCard,
  cardIndex: number,
  diff: string,
  gate: GateResult,
): string {
  return `Ты независимо проверяешь одну реализованную карточку stack pipeline. Не исправляй код.

## Утверждённый SPEC

${specMarkdown}

## Утверждённый PLAN

${planMarkdown}

## Карточка ${cardIndex + 1}

${JSON.stringify(card, null, 2)}

## Diff после реализации и gate

${diff}

## Gate evidence

${formatGateEvidence(gate)}

## Правила

- Только чтение: не изменяй файлы и не запускай команды.
- Проверь SPEC, границы карточки, регрессии, проверки и откат/деградацию.
- Не принимай сообщение implementer как доказательство: опирайся на diff и gate evidence.
- Верни ТОЛЬКО один JSON-объект по контракту ниже.

{"verdict":"pass|changes_requested|blocked","defect":"code|plan|spec|environment|none","findings":[{"severity":"critical|major|minor|info","file":"path/to/file","line":1,"problem":"...","required_change":"..."}],"evidence":["..."]}

pass требует пустой findings и defect=none. changes_requested требует хотя бы один actionable finding и defect=code|plan|spec. blocked требует finding или evidence и defect=code|spec|environment.
Классифицируй дефект:
- code — реализация не соответствует карточке или SPEC;
- plan — реализация соответствует карточке, но карточка нарушает acceptance или non-goals SPEC;
- spec — противоречие в самом SPEC (критерий невозможен или конфликтует с non-goals);
- environment — gate/провайдер/зависимость не дали evidence.
Запрещено возвращать pass, если карточка нарушает acceptance или non-goals SPEC: это changes_requested с defect=plan.`;
}

export function buildStackCardPlanPrompt(
  task: string,
  specMarkdown: string,
  planMarkdown: string,
  card: StackPlanCard,
  cardIndex: number,
  feedback: string,
): string {
  return `Ты пересматриваешь одну карточку уже утверждённого PLAN stack pipeline. Не выполняй работу и не меняй файлы.

## Исходная задача

${task}

## Утверждённый SPEC

${specMarkdown}

## Текущий утверждённый PLAN

${planMarkdown}

## Карточка ${cardIndex + 1}

${JSON.stringify(card, null, 2)}

## Причина пересмотра

${feedback || "Карточка признана дефектной."}

## Правила

- Верни ТОЛЬКО один JSON-объект целого StackPlan: {\"goal\":\"...\",\"cards\":[...]}.
- Сохрани goal, количество карточек, порядок и id. Измени ровно одну карточку — текущую.
- Остальные карточки верни байт-в-байт как в текущем PLAN (те же поля и значения). Не добавляй им kind, если его там не было.
- Карточка должна стать выполнимой и соответствовать SPEC: acceptance, non-goals, инварианты.
- kind текущей карточки можно изменить, если она была размечена неверно; сама правка всё равно проходит review.
- В ответе верни kind у текущей карточки.
- files обязателен и непуст для kind: "mechanical": литеральные относительные пути без glob — всеми файлами, которые карточка затронет. Для kind: "exploratory" поле files необязательно.
- Не включай runner-owned файлы (SPEC.md, PLAN.md, plan.json) в diff карточки и проверки.
- Не добавляй новые карточки, не переписывай весь план, не меняй SPEC.
- Если противоречие в самом SPEC, верни вместо плана: {\"defect\":\"spec\",\"reason\":\"...\"}.`;
}

export function buildStackCardReviewPrompt(
  specMarkdown: string,
  planMarkdown: string,
  card: StackPlanCard,
  cardIndex: number,
  feedback: string,
): string {
  return `Ты проверяешь только пересмотренную карточку ${cardIndex + 1} утверждённого PLAN stack pipeline. Не исправляй файлы.

## Утверждённый SPEC

${specMarkdown}

## PLAN после точечной правки

${planMarkdown}

## Пересмотренная карточка ${cardIndex + 1}

${JSON.stringify(card, null, 2)}

## Причина пересмотра

${feedback || "Карточка признана дефектной."}

## Правила

- Проверь только эту карточку: выполнимость, соответствие SPEC, acceptance, non-goals, зависимости, проверки, откат.
- Не читай PLAN.md с диска: ниже пересмотренный план, а файл обновится только после твоего pass.
- Не пересматривай остальные карточки и не требуй полного re-review плана.
- Верни ТОЛЬКО один JSON-объект по контракту ниже.

{"verdict":"pass|changes_requested|blocked","defect":"code|plan|spec|environment|none","findings":[{"severity":"critical|major|minor|info","file":"PLAN.md","line":1,"problem":"...","required_change":"..."}],"evidence":["..."]}

pass требует пустой findings и defect=none. Изменённая карточка принимается только если она выполнима и не нарушает SPEC.
Если карточка всё ещё противоречит SPEC — changes_requested с defect=plan.
Если противоречие в самом SPEC — changes_requested с defect=spec.`;
}

export function buildStackClosePrompt(
  task: string,
  specMarkdown: string,
  planMarkdown: string,
  acceptedEvidence: string,
  diff: string,
): string {
  return `Ты выполняешь close stack pipeline после приёмки всех карточек.

## Исходная задача

${task}

## Утверждённый SPEC

${specMarkdown}

## Утверждённый PLAN

${planMarkdown}

## Evidence принятых карточек

${acceptedEvidence}

## Итоговый diff

${diff}

## Правила

- Обнови документацию и SYSTEM_INVARIANTS только там, где изменилось поведение.
- Не выдумывай evidence и не повторяй commit/push: runner сам сохранит close report и выполнит apply.
- Не меняй SPEC.md, PLAN.md и plan.json.
- Если документы уже актуальны, верни отчёт без лишних правок: close не требует обязательного diff.
- Верни краткий отчёт: что закрыто, какие проверки выполнены, какие ограничения остаются.`;
}

function discoverStep(agent: string): PipelineStepDef {
  return {
    id: "discover",
    agent,
    task: buildArchitectPrompt(""),
    permissions: stackPermissions("architect"),
  };
}

function plannerStep(agent: string, prompt: string): PipelineStepDef {
  return { id: "plan", agent, task: prompt, permissions: stackPermissions("planner") };
}

function reviewerStep(agent: string, prompt: string): PipelineStepDef {
  return { id: "plan-review", agent, task: prompt, permissions: stackPermissions("reviewer") };
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, "utf-8");
  fs.renameSync(tmp, file);
}

function hashBytes(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/* ------------------------- review-round binding ---------------------------- */

/** `<taskDir>/review-rN/packet.md` bytes hash; `undefined` when the file is absent. */
function packetFileSha256(taskDir: string, round: number): string | undefined {
  const file = path.join(taskDir, `review-r${round}`, "packet.md");
  if (!fs.existsSync(file)) return undefined;
  return hashBytes(fs.readFileSync(file));
}

/**
 * Review-round binding (SPEC «Интеграция с V2 runner»): pins the run to one
 * round packet in `run.json` before the first session, and on resume re-proves
 * the stored binding against the current packet bytes — a changed packet
 * refuses before any step (no silent restart with another packet), and a
 * rebind to another task dir or round refuses too. The stored pin is the
 * authority; `card.json` is never touched here, its single writer remains
 * `card-checkpoint.ts`. An unbound run keeps its checkpoint byte-identical.
 */
function bindReviewRound(options: RunStackOptions, state: RunState, runDir: string): void {
  const stored = state.reviewRound;
  if (stored !== undefined) {
    assertReviewRoundBinding(stored);
    const current = packetFileSha256(stored.taskDir, stored.round);
    if (current === undefined) {
      throw new ReviewRoundError(
        "review_round_packet_missing",
        `${stored.taskDir}/review-r${stored.round}/packet.md does not exist; the bound packet is gone`,
      );
    }
    if (current !== stored.packetSha256) {
      throw new ReviewRoundError(
        "review_round_packet_changed",
        `resume refused: ${stored.taskDir}/review-r${stored.round}/packet.md hash ${current} differs from run.json reviewRound.packetSha256 ${stored.packetSha256}`,
      );
    }
    const requested = options.reviewRound;
    if (requested !== undefined) {
      const taskDir = path.resolve(requested.taskDir);
      if (taskDir !== stored.taskDir || requested.round !== stored.round) {
        throw new ReviewRoundError(
          "review_round_rebind",
          `resume refused: cannot rebind the review round from ${stored.taskDir} r${stored.round} to ${taskDir} r${requested.round}`,
        );
      }
      // Same binding: the stored pin stays and the guard above proved the bytes.
    }
    return;
  }

  const requested = options.reviewRound;
  if (requested === undefined) return;

  validateReviewRound(requested.round);
  if (requested.taskDir.trim().length === 0) {
    throw new ReviewRoundError("invalid_task_dir", "reviewRound.taskDir must be a non-empty string");
  }
  const taskDir = path.resolve(requested.taskDir);
  const packetSha256 = packetFileSha256(taskDir, requested.round);
  if (packetSha256 === undefined) {
    throw new ReviewRoundError(
      "packet_missing",
      `${taskDir}/review-r${requested.round}/packet.md does not exist; run packet for round ${requested.round} first`,
    );
  }
  state.reviewRound = {
    taskDir,
    round: requested.round,
    packetSha256,
    status: requested.status === undefined ? "bound" : requiredString(requested.status, "reviewRound status"),
  };
  persistRunState(runDir, state);
}

/**
 * Fan-out A packet block (SPEC «Интеграция с V2 runner»): when the run is
 * bound to a review round, every node of the wave receives the same pinned
 * packet hash, so all lanes review one packet. Lane results stay separate
 * (`<lane>.json` per lane in the task dir); the summary is pure code per
 * `invariants/fanout.md` — `fanInLaneFindings` in review-round-closure.ts is
 * reused by `record` and is never duplicated here. An unbound run keeps its
 * byte-identical prompt.
 */
function reviewRoundPacketBlock(base: string, binding: ReviewRoundBinding | undefined): string {
  if (binding === undefined) return base;
  return `${base}

## Пакет ревью

Этот прогон привязан к одному пакету раунда; все узлы волны получают один и тот же пакет:

- taskDir: ${binding.taskDir}
- round: ${binding.round}
- packetSha256: ${binding.packetSha256}

Результат каждой линии — отдельный файл; сводку делает код по правилам fan-out:
дедуп находок по (file, line ?? 0, problem), severity — максимум, класс дефекта
по приоритету spec > environment > plan > code. Отдельной сессии-сводки нет.
`;
}

const SPEC_STATUS_LINE = /^([ \t]*>?[ \t]*Status:[ \t]*)[^\r\n]*/im;

/**
 * Approval is a runner fact, but the file is what planner/reviewer read.
 * Rewrite only the header status value, preserving every other byte. If the
 * architect omitted the line, add it after the title so approval stays visible.
 */
export function confirmSpecStatus(text: string): string {
  const match = SPEC_STATUS_LINE.exec(text);
  if (match !== null) {
    const line = text.slice(0, match.index).split(/\r?\n/).length;
    if (line <= 20) {
      return (
        text.slice(0, match.index) +
        match[1] +
        "confirmed" +
        text.slice(match.index + match[0].length)
      );
    }
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const heading = /^# .*(?:\r?\n|$)/m.exec(text);
  if (heading !== null) {
    const end = heading.index + heading[0].length;
    return (
      text.slice(0, end) +
      (heading[0].endsWith("\n") ? "" : eol) +
      `> Status: confirmed${eol}` +
      text.slice(end)
    );
  }
  return `> Status: confirmed${eol}${text}`;
}

function readSpec(state: RunState): { text: string; hash: string } {
  if (
    state.stack?.phase !== "awaiting_spec" &&
    state.stack?.phase !== "planning" &&
    state.stack?.phase !== "plan_review" &&
    state.stack?.phase !== "implementing" &&
    state.stack?.phase !== "verifying" &&
    state.stack?.phase !== "replanning" &&
    state.stack?.phase !== "closing"
  ) {
    throw new Error("stack checkpoint has no SPEC");
  }
  const file = path.join(state.workDir, state.stack.spec.path);
  if (!fs.existsSync(file)) throw new Error(`approved SPEC file is missing: ${file}`);
  const bytes = fs.readFileSync(file);
  const text = bytes.toString("utf-8");
  if (text.trim().length === 0) throw new Error(`approved SPEC file is empty: ${file}`);
  return { text, hash: hashBytes(bytes) };
}

function readApprovedSpec(state: RunState): { text: string; hash: string } {
  const current = readSpec(state);
  const stack = state.stack;
  if (
    stack === undefined ||
    (stack.phase !== "awaiting_spec" &&
      stack.phase !== "planning" &&
      stack.phase !== "plan_review" &&
      stack.phase !== "implementing" &&
      stack.phase !== "verifying" &&
      stack.phase !== "replanning" &&
      stack.phase !== "closing")
  ) {
    throw new Error("stack checkpoint has no approved SPEC");
  }
  if (
    stack.phase !== "awaiting_spec" &&
    (current.hash !== stack.approval.hash || current.hash !== stack.spec.hash)
  ) {
    throw new Error("SPEC.md changed after approval; restore it or start a new stack run");
  }
  return current;
}

function readCheckedPlan(state: RunState): { plan: StackPlan; markdown: string; hash: string } {
  if (
    state.stack?.phase !== "plan_review" &&
    state.stack?.phase !== "implementing" &&
    state.stack?.phase !== "verifying" &&
    state.stack?.phase !== "replanning" &&
    state.stack?.phase !== "closing"
  ) {
    throw new Error("stack checkpoint has no accepted PLAN");
  }
  const jsonFile = path.join(state.workDir, STACK_PLAN_JSON_PATH);
  const markdownFile = path.join(state.workDir, STACK_PLAN_PATH);
  if (!fs.existsSync(jsonFile)) throw new Error(`stack plan file is missing: ${jsonFile}`);
  if (!fs.existsSync(markdownFile)) throw new Error(`stack plan file is missing: ${markdownFile}`);

  let plan: StackPlan;
  try {
    plan = validateStackPlan(JSON.parse(fs.readFileSync(jsonFile, "utf-8")));
  } catch (error) {
    throw new Error(`stack plan.json is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const markdown = fs.readFileSync(markdownFile, "utf-8");
  const hash = hashBytes(Buffer.from(markdown, "utf-8"));
  if (hash !== state.stack.plan.hash) {
    throw new Error("PLAN.md hash changed after planning; restore it before review or implementation");
  }
  if (markdown !== renderStackPlanMarkdown(plan)) {
    throw new Error("PLAN.md does not match plan.json; restore the runner-owned plan files");
  }
  return { plan, markdown, hash };
}

/** Fresh contract check used before implementation, verification, close and apply. */
export function assertStackDocumentsUnchanged(state: RunState): void {
  readApprovedSpec(state);
  readCheckedPlan(state);
}

function writePlanFiles(workDir: string, plan: StackPlan): string {
  const markdown = renderStackPlanMarkdown(plan);
  writeAtomic(path.join(workDir, STACK_PLAN_JSON_PATH), serializeStackPlan(plan));
  writeAtomic(path.join(workDir, STACK_PLAN_PATH), markdown);
  return hashBytes(Buffer.from(markdown, "utf-8"));
}

/** Card rework returns either a full plan or a strict SPEC conflict report. */
export function parseCardPlanResponse(
  text: string,
): { kind: "plan"; plan: StackPlan } | { kind: "spec"; reason: string } {
  const body = stripFence(text);
  if (!body.startsWith("{") || !body.endsWith("}")) {
    throw new Error("card planner must return one JSON object, optionally in one json fence");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw new Error(`card planner returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (isRecord(raw) && raw.defect !== undefined) {
    if (raw.defect !== "spec") {
      throw new Error('card planner defect must be "spec" when it refuses to revise the card');
    }
    if (raw.cards !== undefined || raw.goal !== undefined) {
      throw new Error("card planner cannot combine a SPEC conflict report with plan cards");
    }
    return { kind: "spec", reason: requiredString(raw.reason, "card planner reason") };
  }
  return { kind: "plan", plan: parseStackPlan(text) };
}

function planSteps(plan: StackPlan, agents: StackAgents): PlanStep[] {
  return plan.cards.map((card) => ({
    id: card.id,
    agent: cardAgent(card, { cardRework: 0 }, agents),
    mode: "change",
    task: `${card.title}: ${card.what}`,
  }));
}

/**
 * A card rework may revise exactly one card. Order, ids, goal and every other
 * card stay byte-identical, so a planner cannot smuggle in a whole-plan rewrite.
 * `kind` is ignored for untouched cards: a planner may add the optional tag, but
 * the merged plan keeps the accepted card verbatim.
 */
function withoutKind(card: StackPlanCard): Omit<StackPlanCard, "kind"> {
  const { kind: _kind, ...rest } = card;
  return rest;
}

export function assertSingleCardRevision(
  before: StackPlan,
  after: StackPlan,
  cardIndex: number,
): void {
  if (!Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex >= before.cards.length) {
    throw new Error("card rework index is outside the accepted plan");
  }
  if (before.goal !== after.goal) {
    throw new Error("card rework changed the plan goal");
  }
  if (before.cards.length !== after.cards.length) {
    throw new Error("card rework changed the number of cards");
  }
  for (const [index, oldCard] of before.cards.entries()) {
    const newCard = after.cards[index];
    if (newCard.id !== oldCard.id) {
      throw new Error(`card rework changed card ${index + 1} id from "${oldCard.id}" to "${newCard.id}"`);
    }
    if (index === cardIndex) {
      if (isDeepStrictEqual(newCard, oldCard)) {
        throw new Error(`card rework returned card "${oldCard.id}" unchanged`);
      }
      continue;
    }
    if (!isDeepStrictEqual(withoutKind(newCard), withoutKind(oldCard))) {
      throw new Error(`card rework changed unrelated card "${oldCard.id}"`);
    }
  }
}

/** Keeps untouched cards exactly as accepted, even if the planner re-tagged them. */
export function mergeSingleCardRevision(
  before: StackPlan,
  after: StackPlan,
  cardIndex: number,
): StackPlan {
  return {
    goal: before.goal,
    cards: before.cards.map((card, index) => (index === cardIndex ? after.cards[index] : card)),
  };
}

function writeCardPlanReviewArtifact(
  runDir: string,
  cardId: string,
  result: StepExecution,
  verdict: Verdict,
  planHash: string,
): void {
  fs.writeFileSync(
    path.join(runDir, `card-plan-review-${cardId}.md`),
    `${[
      `# Card plan review — ${cardId}`,
      "",
      `- Agent: \`${result.agent}\``,
      `- Model: \`${result.model ?? "unknown"}\``,
      `- Session: \`${result.sessionID || "none"}\``,
      `- PLAN hash: \`${planHash}\``,
      "",
      "## Verdict",
      "",
      formatVerdict(verdict),
      "",
    ].join("\n")}\n`,
    "utf-8",
  );
}

function writePlanReviewArtifact(runDir: string, result: StepExecution, verdict: Verdict, planHash: string): void {
  fs.writeFileSync(
    path.join(runDir, "plan-review.md"),
    `${[
      "# Plan review",
      "",
      `- Agent: \`${result.agent}\``,
      `- Role: \`${result.role ?? "reviewer"}\``,
      `- Model: \`${result.model ?? "unknown"}\``,
      `- Session: \`${result.sessionID || "none"}\``,
      `- Status: **${result.status}**`,
      `- PLAN hash: \`${planHash}\``,
      "",
      formatVerdict(verdict),
      "",
      "## Raw output",
      "",
      result.text || "(empty)",
    ].join("\n")}\n`,
    "utf-8",
  );
}

function acceptedCardsEvidence(state: RunState, plan: StackPlan): string {
  return plan.cards.map((card, index) => {
    const result = state.steps.find((step) => step.stepId === `verify-${card.id}`);
    return [
      `### ${index + 1}. ${card.id} — ${card.title}`,
      result?.verdict ? formatVerdict(result.verdict) : "Verdict evidence is missing",
      result ? `Session: ${result.sessionID || "none"}; model: ${result.model ?? "unknown"}` : "",
    ].filter(Boolean).join("\n");
  }).join("\n\n");
}

function writeCloseReport(
  runDir: string,
  state: RunState,
  plan: StackPlan,
  closeResult: StepExecution,
  diff: string,
): void {
  const rows = plan.cards.map((card, index) => {
    const verify = state.steps.find((step) => step.stepId === `verify-${card.id}`);
    const implement = state.steps.find((step) => step.stepId === `implement-${card.id}`);
    return `| ${index + 1} | ${card.id} | ${verify?.verdict?.verdict ?? "missing"} | ${implement?.gate?.status ?? "missing"} | ${verify?.model ?? "unknown"} |`;
  });
  fs.writeFileSync(
    path.join(runDir, "close-report.md"),
    `${[
      "# Stack close report",
      "",
      `- Run: \`${state.runId}\``,
      `- Closed at: ${new Date().toISOString()}`,
      `- SPEC hash: \`${state.stack?.phase === "closing" ? state.stack.spec.hash : "unknown"}\``,
      `- PLAN hash: \`${state.stack?.phase === "closing" ? state.stack.plan.hash : "unknown"}\``,
      `- Close agent: \`${closeResult.agent}\``,
      `- Close model: \`${closeResult.model ?? "unknown"}\``,
      `- Close session: \`${closeResult.sessionID || "none"}\``,
      `- Close gate: **${closeResult.gate?.status ?? "missing"}**`,
      "",
      "## Accepted cards",
      "",
      "| # | Card | Verdict | Gate | Verifier model |",
      "|---|---|---|---|---|",
      ...rows,
      "",
      "## Close output",
      "",
      closeResult.text || "(empty)",
      "",
      "## Final diff evidence",
      "",
      diff,
    ].join("\n")}\n`,
    "utf-8",
  );
}

function failedExecution(step: PipelineStepDef, role: StackRole, error: string): StepExecution {
  const now = new Date().toISOString();
  return {
    stepId: step.id,
    agent: step.agent,
    role,
    sessionID: "",
    status: "failed",
    text: "",
    transcript: "",
    error,
    costKnown: false,
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    permissionDecisions: [],
  };
}

/** Runs and checkpoints one paid stack attempt before parsing its output. */
function formatPreflightFeedback(missing: PreflightMissing[], checks: CheckCommand[]): string {
  const lines = missing.map((entry) => {
    const requiredBy = entry.checks
      .map((name) => {
        const check = checks.find((item) => item.name === name);
        return check === undefined ? `"${name}"` : `"${name}" (${check.command})`;
      })
      .join(", ");
    return `- missing executable "${entry.executable}" required by check ${requiredBy}`;
  });
  return `Preflight: gate executables missing in the worktree:\n${lines.join("\n")}`;
}

async function executeStackStep(
  options: RunStackOptions,
  state: RunState,
  runDir: string,
  step: PipelineStepDef,
  role: StackRole,
): Promise<StackStepOutcome> {
  const existingIndex = state.steps.findIndex((item) => item.stepId === step.id);
  const index = existingIndex === -1 ? state.steps.length : existingIndex;
  const existing = state.steps[index];
  const priorCost = existing ? (existing.cost ?? 0) + (existing.priorCost ?? 0) : 0;
  const priorCostKnown = existing ? isStepCostKnown(existing) : true;
  const attempt = existing ? (existing.attempt ?? 1) + 1 : 1;

  if (role === "architect") options.onProgress?.({ type: "discover-start", attempt });
  if (role === "planner") options.onProgress?.({ type: "plan-start", attempt });
  if (role === "reviewer") options.onProgress?.({ type: "plan-review-start", attempt });
  if (role === "implementer") {
    options.onProgress?.({
      type: step.id === "close" ? "close-start" : "implement-start",
      step,
      attempt,
    });
  }
  if (role === "verifier") options.onProgress?.({ type: "verify-start", step, attempt });

  const budget = clampBudget(options.budgetFor?.(step.agent), options.maxCost);
  if (budget !== undefined) {
    const error = agentBudgetError(
      budget,
      usageOf(state.stack?.agentUsage, step.agent),
      step.agent,
      step.id,
    );
    if (error !== undefined) return { kind: "error", index, error };
  }

  if (options.maxCost !== undefined) {
    if (!isRunCostKnown(state) || !priorCostKnown) {
      return {
        kind: "error",
        index,
        error: "checkpoint cost is unknown; --max-cost cannot be enforced safely",
      };
    }
    if (totalCost(state) >= options.maxCost) {
      return {
        kind: "error",
        index,
        error: `cost cap reached before stack ${step.id}: ~$${totalCost(state).toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
      };
    }
  }

  const startedAt = new Date().toISOString();
  const started = Date.now();
  let result: StepExecution;
  try {
    result = await options.executor.run({
      step,
      prompt: step.task,
      runId: options.runId,
      index,
      workDir: state.workDir,
      timeoutMs: step.timeoutMs ?? options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    result = {
      ...failedExecution(step, role, error instanceof Error ? error.message : String(error)),
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    };
  }

  result.role = role;
  result.attempt = attempt;
  result.costKnown = isCostKnown(result);
  result.priorCost = priorCost;
  result.priorCostKnown = priorCostKnown;
  state.steps[index] = result;
  recordAgentUsage(state, result);

  if (options.signal?.aborted) {
    result.status = "failed";
    result.error = "run interrupted";
  }
  if (options.maxCost !== undefined) {
    if (!isStepCostKnown(result)) {
      result.status = "failed";
      result.error = "cost is unknown; --max-cost cannot be enforced safely";
    } else if (totalCost(state) > options.maxCost) {
      result.status = "failed";
      result.error = `cost limit exceeded: ~$${totalCost(state).toFixed(4)} > $${options.maxCost.toFixed(4)}`;
    }
  }

  const suffix = attempt > 1 ? `-attempt-${attempt}` : "";
  writeStepArtifact(runDir, index, step, result, suffix);
  persistRunState(runDir, state);

  if (role === "architect") options.onProgress?.({ type: "discover-end", result });
  if (role === "planner") options.onProgress?.({ type: "plan-end", result });
  if (role === "reviewer") options.onProgress?.({ type: "plan-review-end", result });
  if (role === "implementer") {
    options.onProgress?.({
      type: step.id === "close" ? "close-end" : "implement-end",
      step,
      result,
    });
  }
  if (role === "verifier") options.onProgress?.({ type: "verify-end", step, result });
  return { kind: "result", index, result };
}

function fanoutNodePrompt(
  base: string,
  focus: readonly string[],
  partition: "area" | "angle",
): string {
  const list =
    focus.length > 0
      ? focus.map((item) => `- \`${item}\``).join("\n")
      : partition === "angle"
        ? "- (в этом focus нет углов)"
        : "- (в этом focus нет карточек)";
  const subject =
    partition === "angle"
      ? "Твои углы проверки:"
      : "Твой непрерывный диапазон карточек плана (id):";
  const outside =
    partition === "angle"
      ? "Critical-проблему вне своих углов обязан вернуть finding'ом с пометкой `outside focus`; не игнорируй её."
      : "Critical-проблему вне своего focus обязан вернуть finding'ом с пометкой `outside focus`; не игнорируй её.";
  return `${base}

## Focus

${subject}

${list}

## Обязательное правило

${outside}`;
}

function fanoutPendingSlot(stepId: string, agent: string, role: StackRole): StepExecution {
  const now = new Date().toISOString();
  return {
    stepId,
    agent,
    role,
    sessionID: "",
    status: "failed",
    text: "",
    transcript: "",
    error: "fanout node pending",
    cost: 0,
    costKnown: true,
    attempt: 1,
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    permissionDecisions: [],
  };
}

type FanoutPhaseOutcome =
  | { kind: "continue" }
  | { kind: "return"; result: StackResult }
  | { kind: "rework" };

/** One phase's parameters for the shared fan-out wave (SPEC §4.3–4.11). */
type FanoutPhaseEntry =
  | {
      phase: "plan_review";
      settings: FanoutPhaseSettings | undefined;
    }
  | {
      phase: "verifying";
      settings: FanoutPhaseSettings | undefined;
      card: StackPlanCard;
      cardIndex: number;
      gate: GateResult;
      diff: string;
      diffArtifact: string;
    };

/**
 * Drives one fan-out phase (SPEC §4.3–4.11): layout, pending slots, one
 * read-only wave, hash/fingerprint guard, code fan-in and phase routing.
 * `plan_review` and `verifying` share the wave; only prompts, step ids,
 * artifacts and routing differ. `run.json` is written only through
 * `persistRunState` here.
 */
async function runFanoutPhase(
  options: RunStackOptions,
  state: RunState,
  runDir: string,
  entry: FanoutPhaseEntry,
  finish: (status: RunState["status"], error?: string) => StackResult,
): Promise<FanoutPhaseOutcome> {
  const phase = entry.phase;
  const verifying = entry.phase === "verifying";
  const agent = verifying ? options.agents.verifier : options.agents.reviewer;
  const role: StackRole = verifying ? "verifier" : "reviewer";
  const phaseLabel = verifying ? "fanout verify" : "fanout plan review";
  const legacyStepId = verifying ? `verify-${entry.card.id}` : "plan-review";
  const aggregateStepId = legacyStepId;
  const defaultPartition: "area" | "angle" = verifying ? "angle" : "area";

  const live = (): StackState => {
    const stack = state.stack;
    if (stack?.phase !== phase) {
      throw new FanoutCheckpointError(`fanout ${phase} phase changed during execution`);
    }
    return stack;
  };
  const matchesSummary = (summary: FanoutSummary): boolean =>
    summary.phase === phase &&
    (!verifying || summary.card === entry.card.id);

  let spec: { text: string; hash: string };
  let checkedPlan: { plan: StackPlan; markdown: string; hash: string };
  try {
    spec = readApprovedSpec(state);
    checkedPlan = readCheckedPlan(state);
    if (!verifying) {
      assertMechanicalAgents(checkedPlan.plan, options.agents, options.modelExplicit === true);
    }
  } catch (error) {
    return { kind: "return", result: finish("failed", error instanceof Error ? error.message : String(error)) };
  }

  const settings = entry.settings;
  const effectiveN = settings?.n ?? 1;
  const partition = settings?.partition ?? defaultPartition;
  const seed = settings?.seed ?? 0;
  const pool =
    partition === "angle"
      ? [...(settings?.angles ?? [])]
      : checkedPlan.plan.cards.map((card) => card.id);

  const slotIndex = (stepId: string): number => state.steps.findIndex((step) => step.stepId === stepId);
  const slotOf = (stepId: string): StepExecution | undefined => {
    const index = slotIndex(stepId);
    return index === -1 ? undefined : state.steps[index];
  };

  const basePrompt = (): string => {
    if (entry.phase === "verifying") {
      return buildStackVerifierPrompt(
        spec.text,
        checkedPlan.markdown,
        entry.card,
        entry.cardIndex,
        entry.diff,
        entry.gate,
      );
    }
    const stack = live();
    const questionNote =
      stack.phase === "plan_review" && stack.questions.length > 0
        ? `Пользователь утвердил SPEC с открытыми вопросами (${stack.questions.length}) как допущениями. Вопросы не являются основанием для blocked плана; проверяй сам план.`
        : "";
    return buildStackReviewerPrompt(spec.text, checkedPlan.markdown, checkedPlan.hash, questionNote);
  };

  const nodeStep = (node: FanoutManifest["nodes"][number]): PipelineStepDef => ({
    id: node.stepId,
    agent,
    // Fan-out A: every node of the wave receives the same pinned packet hash
    // when the run is bound to a review round; unbound runs stay byte-identical.
    task: reviewRoundPacketBlock(fanoutNodePrompt(basePrompt(), node.focus, partition), state.reviewRound),
    permissions: stackPermissions(role),
  });

  let manifest = live().fanout;
  if (manifest !== undefined) {
    if (manifest.phase !== phase) {
      throw new FanoutInputError("invalid_input", `fanout manifest belongs to ${manifest.phase}, not ${phase}`);
    }
    if (verifying && manifest.card !== entry.card.id) {
      throw new FanoutInputError(
        "invalid_input",
        `fanout manifest belongs to card ${manifest.card ?? "none"}, not ${entry.card.id}`,
      );
    }
    if (live().fanoutGeneration !== manifest.generation) {
      throw new FanoutInputError(
        "invalid_input",
        `fanout generation changed: manifest generation=${manifest.generation}, checkpoint fanoutGeneration=${String(live().fanoutGeneration)}`,
      );
    }
    if (manifest.n !== effectiveN) {
      throw new FanoutInputError(
        "invalid_input",
        `fanout config changed: manifest n=${manifest.n}, configured n=${effectiveN}`,
      );
    }
    if (manifest.partition !== partition || manifest.seed !== seed) {
      throw new FanoutInputError("invalid_input", "fanout config changed: manifest partition/seed differ from deus.json");
    }
    if (manifest.pool.length !== pool.length || manifest.pool.some((item, index) => item !== pool[index])) {
      throw new FanoutInputError("invalid_input", "fanout config changed: manifest pool differs from the accepted plan");
    }
  } else {
    if (effectiveN <= 1) {
      throw new FanoutInputError("invalid_input", `fanout ${phase} requires n > 1`);
    }
    const hasLegacySlot = state.steps.some((step) => step.stepId === legacyStepId);
    const hasSummary = (live().lastFanout ?? []).some(matchesSummary);
    if (hasLegacySlot && !hasSummary) {
      throw new FanoutInputError(
        "invalid_input",
        `cannot enable fan-out on a legacy ${legacyStepId} checkpoint; start a new stack run`,
      );
    }

    let layout;
    try {
      layout = planFanout(pool, effectiveN, seed);
    } catch (error) {
      if (error instanceof FanoutInputError) throw error;
      throw new FanoutInputError("invalid_input", error instanceof Error ? error.message : String(error));
    }
    const fingerprintBefore = stackFingerprint(state.workDir);
    if (fingerprintBefore === undefined) {
      return {
        kind: "return",
        result: finish("failed", "read-only fingerprint is unavailable; fan-out requires a git worktree"),
      };
    }
    const generation = (live().fanoutGeneration ?? 0) + 1;
    manifest = {
      generation,
      phase,
      ...(verifying ? { card: entry.card.id } : {}),
      n: effectiveN,
      partition,
      seed,
      pool: [...pool],
      nodes: layout.map((node) => ({
        index: node.index,
        stepId: `${legacyStepId}-g${generation}-node-${node.index}`,
        focus: [...node.focus],
        state: "pending",
      })),
      status: "planned",
      hashBefore: { spec: spec.hash, plan: checkedPlan.hash },
      fingerprintBefore,
    };

    const steps = manifest.nodes.map((node) => nodeStep(node));
    preflightCostCap(
      options.maxCost,
      steps.map((step) => options.modelFor?.(step) ?? options.model),
      `${phaseLabel} nodes`,
    );

    const stack = live();
    stack.agentUsage ??= emptyAgentUsage();
    state.stack = { ...stack, fanout: manifest, fanoutGeneration: generation };
    for (const node of manifest.nodes) {
      state.steps.push(fanoutPendingSlot(node.stepId, agent, role));
    }
    persistRunState(runDir, state);
  }

  // Resume always re-proves the read-only contract against the stored baseline.
  if (spec.hash !== manifest.hashBefore.spec || checkedPlan.hash !== manifest.hashBefore.plan) {
    return {
      kind: "return",
      result: finish("failed", "SPEC.md or PLAN.md changed during fan-out; restore it or start a new stack run"),
    };
  }
  const fingerprintBefore = stackFingerprint(state.workDir);
  if (fingerprintBefore === undefined) {
    return {
      kind: "return",
      result: finish("failed", "read-only fingerprint is unavailable; fan-out requires a git worktree"),
    };
  }
  if (fingerprintBefore !== manifest.fingerprintBefore) {
    return { kind: "return", result: finish("failed", "read-only violation: worktree changed during fan-out") };
  }

  const routePlanReview = (
    aggregate: { verdict: Verdict; aggregateHash: string; uncovered: CoverageGap[] },
    current: FanoutManifest,
  ): FanoutPhaseOutcome => {
    const stack = live();
    if (stack.phase !== "plan_review") {
      throw new FanoutCheckpointError("fanout plan_review phase changed during routing");
    }
    const blockedByRouting =
      aggregate.verdict.verdict === "blocked" ||
      (aggregate.verdict.verdict === "changes_requested" && stack.planRework === 1);
    if (blockedByRouting) {
      state.stack = { ...stack, fanout: current, fanoutGeneration: current.generation };
      persistRunState(runDir, state);
      const message =
        aggregate.verdict.verdict === "changes_requested"
          ? `plan rework limit reached\n\n${formatVerdict(aggregate.verdict)}`
          : formatVerdict(aggregate.verdict);
      return { kind: "return", result: finish("blocked", message) };
    }

    const summary = buildFanoutSummary(current, aggregate, slotOf);
    const rest = (stack.lastFanout ?? []).filter((item) => item.phase !== "plan_review");
    if (aggregate.verdict.verdict === "pass") {
      state.stack = {
        ...stack,
        phase: "implementing",
        acceptedAt: new Date().toISOString(),
        fanout: undefined,
        lastFanout: [...rest, summary],
        fanoutGeneration: current.generation,
      };
      options.onProgress?.({ type: "phase-change", phase: "implementing" });
      persistRunState(runDir, state);
      return { kind: "continue" };
    }

    state.plan = undefined;
    state.stack = {
      ...stack,
      phase: "planning",
      planRework: 1,
      reworkFeedback: formatVerdict(aggregate.verdict),
      fanout: undefined,
      lastFanout: [...rest, summary],
      fanoutGeneration: current.generation,
    };
    options.onProgress?.({ type: "phase-change", phase: "planning" });
    persistRunState(runDir, state);
    return { kind: "rework" };
  };

  const routeVerify = (
    aggregate: { verdict: Verdict; aggregateHash: string; uncovered: CoverageGap[] },
    current: FanoutManifest,
  ): FanoutPhaseOutcome => {
    const stack = live();
    if (stack.phase !== "verifying") {
      throw new FanoutCheckpointError("fanout verifying phase changed during routing");
    }
    const verdict = aggregate.verdict;
    const summarize = (): { summary: FanoutSummary; rest: FanoutSummary[] } => ({
      summary: buildFanoutSummary(current, aggregate, slotOf),
      rest: (stack.lastFanout ?? []).filter(
        (item) => !(item.phase === "verifying" && item.card === current.card),
      ),
    });
    // R9: routing into blocked keeps the manifest aggregated and records no
    // summary, so resume returns the same blocked verdict without sessions.
    const keepBlocked = (message: string): FanoutPhaseOutcome => {
      state.stack = {
        ...stack,
        fanout: current,
        fanoutGeneration: current.generation,
        verifiedPlanHash: checkedPlan.hash,
      };
      persistRunState(runDir, state);
      return { kind: "return", result: finish("blocked", message) };
    };

    if (verdict.verdict === "blocked") {
      return keepBlocked(formatVerdict(verdict));
    }

    if (verdict.verdict === "changes_requested") {
      const defect = verdict.defect;
      if (defect === "spec" || defect === "environment") {
        return keepBlocked(`card verify defect: ${defect}\n\n${formatVerdict(verdict)}`);
      }
      if (defect === "plan") {
        if (stack.cardPlanRework >= 1) {
          return keepBlocked(`card plan rework limit reached\n\n${formatVerdict(verdict)}`);
        }
        const { summary, rest } = summarize();
        state.stack = {
          ...stack,
          phase: "replanning",
          currentCard: stack.currentCard,
          cardPlanRework: 1,
          reworkFeedback: formatVerdict(verdict),
          fanout: undefined,
          lastFanout: [...rest, summary],
          fanoutGeneration: current.generation,
        };
        options.onProgress?.({ type: "phase-change", phase: "replanning" });
        persistRunState(runDir, state);
        return { kind: "rework" };
      }
      if (stack.cardRework === 1) {
        return keepBlocked(`card rework limit reached\n\n${formatVerdict(verdict)}`);
      }
      const { summary, rest } = summarize();
      state.stack = {
        ...stack,
        phase: "implementing",
        cardRework: 1,
        cardPlanRework: stack.cardPlanRework,
        verifiedPlanHash: undefined,
        gateAttempt: 0,
        preCardFingerprint: stackFingerprint(state.workDir),
        preCardBaseline: stack.preCardBaseline,
        reworkFeedback: formatVerdict(verdict),
        escalationFeedback: undefined,
        gateFeedback: undefined,
        fanout: undefined,
        lastFanout: [...rest, summary],
        fanoutGeneration: current.generation,
      };
      if (state.plan !== undefined) {
        state.plan[stack.currentCard] = {
          ...state.plan[stack.currentCard],
          agent: options.agents.implementer,
        };
      }
      options.onProgress?.({ type: "phase-change", phase: "implementing" });
      persistRunState(runDir, state);
      return { kind: "rework" };
    }

    const { summary, rest } = summarize();
    const lastCard = stack.currentCard === checkedPlan.plan.cards.length - 1;
    const nextBaseline = cardChangeBaseline(state.workDir);
    state.stack = {
      ...stack,
      phase: lastCard ? "closing" : "implementing",
      currentCard: lastCard ? stack.currentCard : stack.currentCard + 1,
      cardRework: 0,
      cardPlanRework: 0,
      cardEscalated: false,
      verifiedPlanHash: undefined,
      gateAttempt: 0,
      preCardFingerprint: nextBaseline.preCardFingerprint,
      preCardBaseline: nextBaseline.preCardBaseline,
      reworkFeedback: undefined,
      escalationFeedback: undefined,
      gateFeedback: undefined,
      fanout: undefined,
      lastFanout: [...rest, summary],
      fanoutGeneration: current.generation,
      ...(lastCard ? { closedAt: undefined } : {}),
    };
    options.onProgress?.({ type: "phase-change", phase: lastCard ? "closing" : "implementing" });
    persistRunState(runDir, state);
    return { kind: "rework" };
  };

  const routing = verifying ? routeVerify : routePlanReview;

  if (manifest.status === "aggregated") {
    if (manifest.aggregate === undefined) {
      throw new FanoutCheckpointError("fanout manifest is aggregated without an aggregate verdict");
    }
    assertFanoutAggregateSlot(
      state,
      live(),
      aggregateStepId,
      manifest,
      verifying ? entry.card.id : undefined,
    );
    return routing(
      {
        verdict: manifest.aggregate.verdict,
        aggregateHash: manifest.aggregate.aggregateHash,
        uncovered: manifest.coverage ?? [],
      },
      manifest,
    );
  }

  const runnable = manifest.nodes.filter((node) => {
    const slot = slotOf(node.stepId);
    return slot === undefined || slot.status !== "succeeded";
  });

  if (runnable.length > 0) {
    const budget = clampBudget(options.budgetFor?.(agent), options.maxCost);
    const usage = usageOf(live().agentUsage, agent);
    if (budget?.maxSteps !== undefined && usage.sessions + runnable.length > budget.maxSteps) {
      throw new FanoutInputError(
        "invalid_input",
        `${phaseLabel} needs ${runnable.length} ${role} session(s) but the step limit leaves ${Math.max(0, budget.maxSteps - usage.sessions)}`,
      );
    }
    // Per-agent maxCost/unknown-cost check; the wave calls executor.run directly
    // and would otherwise bypass executeStackStep's agentBudgetError.
    const budgetError = agentBudgetError(budget, usage, agent, phaseLabel);
    if (budgetError !== undefined) {
      return { kind: "return", result: finish("failed", budgetError) };
    }
    if (options.maxCost !== undefined) {
      if (!isRunCostKnown(state)) {
        return {
          kind: "return",
          result: finish("failed", "checkpoint cost is unknown; --max-cost cannot be enforced safely"),
        };
      }
      if (totalCost(state) >= options.maxCost) {
        return {
          kind: "return",
          result: finish(
            "failed",
            `cost cap reached before ${phaseLabel}: ~$${totalCost(state).toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
          ),
        };
      }
    }
  }

  if (manifest.status === "planned") {
    manifest.status = "running";
    state.stack = { ...live(), fanout: manifest };
    persistRunState(runDir, state);
  }

  const wave = runnable.map((node) => {
    const index = slotIndex(node.stepId);
    const existing = index === -1 ? undefined : state.steps[index];
    const firstRun = existing === undefined || existing.error === "fanout node pending";
    const attempt = firstRun ? 1 : (existing.attempt ?? 1) + 1;
    const priorCost = firstRun ? 0 : (existing.cost ?? 0) + (existing.priorCost ?? 0);
    const priorCostKnown = firstRun ? true : isStepCostKnown(existing);
    const step = nodeStep(node);
    const now = new Date().toISOString();
    const inflight: StepExecution = {
      stepId: node.stepId,
      agent,
      role,
      sessionID: "",
      status: "failed",
      text: "",
      transcript: "",
      error: "fanout node in-flight",
      costKnown: false,
      attempt,
      priorCost,
      priorCostKnown,
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      permissionDecisions: [],
    };
    if (index === -1) state.steps.push(inflight);
    else state.steps[index] = inflight;
    node.state = "inflight";
    state.stack = { ...live(), fanout: manifest };
    persistRunState(runDir, state);

    const stepIndex = slotIndex(node.stepId);
    options.onProgress?.({
      type: "fanout-node-start",
      phase,
      index: node.index,
      n: manifest.n,
      focus: [...node.focus],
      card: manifest.card,
    });

    return (async () => {
      const startedAt = new Date().toISOString();
      const started = Date.now();
      let result: StepExecution;
      try {
        result = await options.executor.run({
          step,
          prompt: step.task,
          runId: options.runId,
          index: stepIndex,
          workDir: state.workDir,
          timeoutMs: step.timeoutMs ?? options.timeoutMs,
          signal: options.signal,
        });
      } catch (error) {
        result = failedExecution(step, role, error instanceof Error ? error.message : String(error));
      }
      result.role = role;
      result.attempt = attempt;
      result.costKnown = isCostKnown(result);
      result.priorCost = priorCost;
      result.priorCostKnown = priorCostKnown;
      if (result.status === "succeeded") {
        try {
          result.verdict = parseVerdict(result.text);
        } catch (error) {
          result.status = "failed";
          result.error = `${role} returned invalid verdict: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (options.signal?.aborted) {
        result.status = "failed";
        result.error = "run interrupted";
      }
      result.startedAt = result.startedAt ?? startedAt;
      result.endedAt = new Date().toISOString();
      result.durationMs = Date.now() - started;

      state.steps[stepIndex] = result;
      node.state = "done";
      recordAgentUsage(state, result);
      if (state.steps.every(isStepCostKnown)) state.costKnown = undefined;
      writeStepArtifact(runDir, stepIndex, step, result, attempt > 1 ? `-attempt-${attempt}` : "");
      state.stack = { ...live(), fanout: manifest };
      persistRunState(runDir, state);
      options.onProgress?.({
        type: "fanout-node-end",
        phase,
        index: node.index,
        n: manifest.n,
        result,
        card: manifest.card,
      });
    })();
  });

  await Promise.all(wave);

  if (options.signal?.aborted) {
    return { kind: "return", result: finish("interrupted", "run interrupted") };
  }

  if (options.maxCost !== undefined) {
    const unknown = manifest.nodes.find((node) => {
      const slot = slotOf(node.stepId);
      return slot === undefined || !isStepCostKnown(slot);
    });
    if (unknown !== undefined) {
      return {
        kind: "return",
        result: finish("failed", `fanout node ${unknown.index} cost is unknown; --max-cost cannot be enforced safely`),
      };
    }
  }

  const nodes = manifest.nodes.map((node) => {
    const slot = slotOf(node.stepId);
    if (slot === undefined || slot.status !== "succeeded") {
      return {
        kind: "failed" as const,
        index: node.index,
        focus: [...node.focus],
        error: slot?.error ?? "fanout node produced no result",
      };
    }
    if (slot.verdict === undefined) {
      return {
        kind: "failed" as const,
        index: node.index,
        focus: [...node.focus],
        error: "fanout node produced no verdict",
      };
    }
    return {
      kind: "succeeded" as const,
      index: node.index,
      focus: [...node.focus],
      verdict: slot.verdict,
    };
  });

  const outcome = aggregateFanout({
    phase,
    partition: manifest.partition,
    pool: manifest.pool,
    nodes,
  });
  if (outcome.kind === "failed") {
    return { kind: "return", result: finish("failed", outcome.error) };
  }

  let afterSpec: { text: string; hash: string };
  let afterPlan: { plan: StackPlan; markdown: string; hash: string };
  try {
    afterSpec = readApprovedSpec(state);
    afterPlan = readCheckedPlan(state);
  } catch (error) {
    return { kind: "return", result: finish("failed", error instanceof Error ? error.message : String(error)) };
  }
  if (afterSpec.hash !== manifest.hashBefore.spec || afterPlan.hash !== manifest.hashBefore.plan) {
    return {
      kind: "return",
      result: finish("failed", "SPEC.md or PLAN.md changed during fan-out; restore it or start a new stack run"),
    };
  }

  const fingerprintAfter = stackFingerprint(state.workDir);
  if (fingerprintAfter === undefined) {
    return {
      kind: "return",
      result: finish("failed", "read-only fingerprint is unavailable after fan-out"),
    };
  }
  if (fingerprintAfter !== manifest.fingerprintBefore) {
    return { kind: "return", result: finish("failed", "read-only violation: worktree changed during fan-out") };
  }

  manifest.status = "aggregated";
  manifest.aggregate = { verdict: outcome.verdict, aggregateHash: outcome.aggregateHash };
  manifest.hashAfter = { spec: afterSpec.hash, plan: afterPlan.hash };
  manifest.fingerprintAfter = fingerprintAfter;
  manifest.coverage = outcome.artifact.uncovered;
  state.stack = { ...live(), fanout: manifest };
  commitFanoutAggregate(options, state, runDir, manifest, outcome.verdict, outcome.text, afterPlan.hash, slotIndex, {
    stepId: aggregateStepId,
    agent,
    role,
    ...(entry.phase === "verifying"
      ? {
          verifyCard: entry.card,
          verifyCardIndex: entry.cardIndex,
          verifyGate: entry.gate,
          verifyDiffArtifact: entry.diffArtifact,
        }
      : {}),
  });
  writeFanoutArtifacts(runDir, manifest, outcome.verdict, slotOf);
  return routing(
    { verdict: outcome.verdict, aggregateHash: outcome.aggregateHash, uncovered: outcome.artifact.uncovered },
    manifest,
  );
}

function planFanoutPendingSlot(stepId: string, agent: string): StepExecution {
  const now = new Date().toISOString();
  return {
    stepId,
    agent,
    role: "planner",
    sessionID: "",
    status: "failed",
    text: "",
    transcript: "",
    error: PLAN_FANOUT_PENDING_ERROR,
    cost: 0,
    costKnown: true,
    attempt: 1,
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    permissionDecisions: [],
  };
}

type PlanFanoutOutcome =
  | { kind: "continue" }
  | { kind: "return"; result: StackResult };

/**
 * Writes one candidate evidence artifact (mode B). The slot in `state.steps`
 * stays the source of truth on resume; this file is evidence only.
 */
function writePlanCandidateArtifact(
  runDir: string,
  node: PlanFanoutManifest["nodes"][number],
  result: StepExecution,
  valid: boolean,
  invalidReason: string | undefined,
  plan: StackPlan | undefined,
  attempt: number,
): void {
  const file =
    attempt > 1
      ? `plan-candidate-${node.index}-attempt-${attempt}.json`
      : `plan-candidate-${node.index}.json`;
  fs.writeFileSync(
    path.join(runDir, file),
    `${JSON.stringify(
      {
        index: node.index,
        stepId: node.stepId,
        accent: node.accent,
        text: result.text,
        valid,
        ...(invalidReason !== undefined ? { invalidReason } : {}),
        plan: plan ?? null,
        model: result.model ?? null,
        sessionID: result.sessionID,
        cost: result.cost ?? null,
        costKnown: isCostKnown(result),
        usage: result.tokens ?? null,
        attempt,
        status: result.status,
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
}

/**
 * Drives one mode-B plan fan-out wave (SPEC §4.2–§4.6): N planner candidates,
 * one reviewer judge session, deterministic selection and writing exactly the
 * winner plan. `runStack` stays the only writer of `run.json`; candidate and
 * judge sessions never write it. Initial planning only (Q7) — the caller
 * routes rework back to the single planner path.
 */
async function runPlanFanout(
  options: RunStackOptions,
  state: RunState,
  runDir: string,
  finish: (status: RunState["status"], error?: string) => StackResult,
): Promise<PlanFanoutOutcome> {
  const plannerAgent = options.agents.planner;
  const reviewerAgent = options.agents.reviewer;
  const configuredN = options.fanout?.plan?.n ?? 1;
  const configuredSelect = options.fanout?.plan?.select ?? "rubric";

  type PlanningStack = Extract<StackState, { phase: "planning" }>;
  const live = (): PlanningStack => {
    const stack = state.stack;
    if (stack?.phase !== "planning") {
      throw new FanoutCheckpointError("plan fan-out phase changed during execution");
    }
    return stack;
  };
  const slotIndex = (stepId: string): number =>
    state.steps.findIndex((step) => step.stepId === stepId);
  const slotOf = (stepId: string): StepExecution | undefined => {
    const index = slotIndex(stepId);
    return index === -1 ? undefined : state.steps[index];
  };
  const clearStickyIfKnown = (): void => {
    if (state.steps.every(isStepCostKnown)) state.costKnown = undefined;
  };

  let manifest = live().planFanout;
  let spec: { text: string; hash: string };
  try {
    spec = readApprovedSpec(state);
  } catch (error) {
    return { kind: "return", result: finish("blocked", error instanceof Error ? error.message : String(error)) };
  }

  if (manifest !== undefined) {
    if (manifest.n !== configuredN || manifest.select !== configuredSelect) {
      throw new FanoutInputError(
        "invalid_input",
        `plan fan-out config changed: manifest n=${manifest.n} select=${manifest.select}, configured n=${configuredN} select=${configuredSelect}`,
      );
    }
    if (live().planFanoutGeneration !== manifest.generation) {
      throw new FanoutCheckpointError(
        `plan fan-out generation changed: manifest generation=${manifest.generation}, checkpoint planFanoutGeneration=${String(live().planFanoutGeneration)}`,
      );
    }
  } else {
    if (configuredN <= 1) {
      throw new FanoutInputError("invalid_input", "plan fan-out requires n > 1");
    }
    if (state.steps.some((step) => step.stepId === "plan")) {
      throw new FanoutInputError(
        "invalid_input",
        "cannot enable plan fan-out on a legacy plan checkpoint; start a new stack run",
      );
    }
    const generation = (live().planFanoutGeneration ?? 0) + 1;
    manifest = {
      generation,
      n: configuredN,
      select: "rubric",
      nodes: Array.from({ length: configuredN }, (_unused, index) => ({
        index,
        stepId: `plan-g${generation}-node-${index}`,
        accent: formatPlanAccent(index),
        state: "pending" as const,
      })),
      status: "planned",
      hashBefore: { spec: spec.hash },
    };
    const judgeStepId = `plan-g${generation}-judge`;
    const candidateModels = manifest.nodes.map(
      (node) => options.modelFor?.({ id: node.stepId, agent: plannerAgent, task: "" }) ?? options.model,
    );
    const judgeModel =
      options.modelFor?.({ id: judgeStepId, agent: reviewerAgent, task: "" }) ?? options.model;
    preflightCostCap(options.maxCost, [...new Set([...candidateModels, judgeModel])], "plan fan-out");

    const stack = live();
    stack.agentUsage ??= emptyAgentUsage();
    state.stack = { ...stack, planFanout: manifest, planFanoutGeneration: generation };
    for (const node of manifest.nodes) {
      state.steps.push(planFanoutPendingSlot(node.stepId, plannerAgent));
    }
    persistRunState(runDir, state);
  }

  const generation = manifest.generation;
  const judgeStepId = `plan-g${generation}-judge`;
  const judgeModel =
    manifest.judge?.model ??
    options.modelFor?.({ id: judgeStepId, agent: reviewerAgent, task: "" }) ??
    options.model;

  const nodeStep = (node: PlanFanoutManifest["nodes"][number]): PipelineStepDef => ({
    id: node.stepId,
    agent: plannerAgent,
    task: buildStackPlannerPrompt(
      state.task,
      spec.text,
      live().reworkFeedback,
      live().questions,
      planAccentBlock(node.index),
    ),
    permissions: stackPermissions("planner"),
  });

  /**
   * Source of truth on resume is the slot: valid candidates are re-parsed
   * from `slot.text`. A `valid === false` done slot is a legitimately invalid
   * paid answer and is excluded without a reparse; a `valid === true` slot
   * that no longer parses is a broken checkpoint, never an empty list.
   */
  const collectValidCandidates = (): { index: number; plan: StackPlan }[] => {
    const valid: { index: number; plan: StackPlan }[] = [];
    for (const node of [...manifest.nodes].sort((a, b) => a.index - b.index)) {
      if (node.state !== "done") continue;
      const slot = slotOf(node.stepId);
      if (node.valid === false) continue;
      if (slot === undefined || slot.status !== "succeeded") continue;
      try {
        const plan = parseStackPlan(slot.text);
        assertMechanicalScope(plan);
        valid.push({ index: node.index, plan });
      } catch (error) {
        if (error instanceof PlanScopeError) {
          // A stale `valid: true` slot from before the scope check is not a
          // broken checkpoint: the candidate simply stops being valid.
          node.valid = false;
          node.invalidReason = error.message;
          continue;
        }
        if (node.valid === true) {
          throw new FanoutCheckpointError(
            `plan fan-out candidate ${node.index} slot does not parse: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        // Legacy done slot without a recorded verdict: unparseable is invalid.
      }
    }
    return valid;
  };

  const writeWinnerPlan = (
    validCandidates: { index: number; plan: StackPlan }[],
  ): PlanFanoutOutcome => {
    let currentSpec: { text: string; hash: string };
    try {
      currentSpec = readApprovedSpec(state);
    } catch (error) {
      return { kind: "return", result: finish("failed", error instanceof Error ? error.message : String(error)) };
    }
    if (currentSpec.hash !== manifest.hashBefore.spec) {
      return {
        kind: "return",
        result: finish("failed", "SPEC.md changed during plan fan-out; restore it or start a new stack run"),
      };
    }
    if (manifest.scores === undefined) {
      throw new FanoutCheckpointError("plan fan-out selected without judge scores");
    }
    const selection = selectPlanWinner(manifest.scores);
    if (manifest.winner !== undefined && manifest.winner !== selection.winner) {
      throw new FanoutCheckpointError(
        `plan fan-out stored winner ${manifest.winner} does not match recomputed winner ${selection.winner}`,
      );
    }
    const winnerPlan = validCandidates.find((candidate) => candidate.index === selection.winner)?.plan;
    if (winnerPlan === undefined) {
      throw new FanoutCheckpointError(`plan fan-out winner ${selection.winner} has no valid candidate slot`);
    }
    try {
      assertMechanicalAgents(winnerPlan, options.agents, options.modelExplicit === true);
      assertMechanicalScope(winnerPlan);
    } catch (error) {
      return { kind: "return", result: finish("failed", error instanceof Error ? error.message : String(error)) };
    }

    const planHash = writePlanFiles(state.workDir, winnerPlan);
    const totals = selection.totals;
    const summary: PlanFanoutSummary = {
      generation,
      n: manifest.n,
      specHash: manifest.hashBefore.spec,
      nodes: manifest.nodes.map((node) => {
        const slot = slotOf(node.stepId);
        return {
          index: node.index,
          accent: node.accent,
          valid: node.valid === true,
          ...(node.invalidReason !== undefined ? { invalidReason: node.invalidReason } : {}),
          ...(totals[node.index] !== undefined ? { total: totals[node.index] } : {}),
          cost: slot?.cost ?? 0,
          costKnown: slot !== undefined ? isStepCostKnown(slot) : false,
          model: slot?.model ?? options.model,
          sessionID: slot?.sessionID ?? "",
        };
      }),
      scores: manifest.scores,
      winner: selection.winner,
      tieBreak: selection.tieBreak,
    };
    const phaseArtifact = {
      generation,
      n: manifest.n,
      select: manifest.select,
      status: "selected",
      hashBefore: manifest.hashBefore,
      nodes: summary.nodes.map((node) => ({
        ...node,
        stepId: manifest.nodes[node.index].stepId,
        state: manifest.nodes[node.index].state,
      })),
      judge: manifest.judge ?? null,
      scores: manifest.scores,
      winner: selection.winner,
      tieBreak: selection.tieBreak,
      selectedAt: manifest.selectedAt ?? null,
      planHash,
    };
    fs.writeFileSync(path.join(runDir, "plan-fanout.json"), `${JSON.stringify(phaseArtifact, null, 2)}\n`, "utf-8");
    fs.writeFileSync(
      path.join(runDir, "plan-fanout.md"),
      [
        "# Plan fan-out",
        "",
        `- Generation: ${generation}`,
        `- Candidates: ${manifest.n}`,
        `- Winner: candidate ${selection.winner} (score ${totals[selection.winner]}/20, tie-break ${selection.tieBreak})`,
        `- Judge session: ${manifest.judge?.sessionID || "none"}`,
        `- SPEC hash before wave: \`${manifest.hashBefore.spec}\``,
        `- PLAN.md hash: \`${planHash}\``,
        "",
        "## Scores",
        "",
        ...manifest.scores.map(
          (score) =>
            `- candidate ${score.index}: ${totals[score.index]}/20 (specCoverage ${score.specCoverage}, atomicity ${score.atomicity}, verifiability ${score.verifiability}, riskAndRollback ${score.riskAndRollback}) — ${score.comment}`,
        ),
        "",
      ].join("\n"),
      "utf-8",
    );

    state.plan = planSteps(winnerPlan, options.agents);
    state.stack = {
      ...live(),
      phase: "plan_review",
      plan: { path: STACK_PLAN_PATH, hash: planHash },
      planFanout: undefined,
      planFanoutGeneration: generation,
      lastPlanFanout: summary,
    };
    options.onProgress?.({ type: "phase-change", phase: "plan_review" });
    persistRunState(runDir, state);
    return { kind: "continue" };
  };

  // PLAN §1.1(г): from `judging` candidates never run again — only the
  // reparse/judge path below. The wave runs only from `planned|running`
  // (`selected` writes the winner directly), independently of the manifest
  // assert, so a stray judging checkpoint cannot spend planner sessions.
  if (manifest.status === "planned" || manifest.status === "running") {
    // Snapshot before the wave (PLAN §1.1): failed/interrupted slots rerun
    // only when no valid candidate exists yet.
    const validBeforeWave = collectValidCandidates().length;
    const runnable = manifest.nodes.filter((node) => {
      const slot = slotOf(node.stepId);
      if (slot === undefined) return true;
      if (node.state === "pending" || node.state === "inflight") return true;
      if (node.state === "done") return slot.status !== "succeeded" && validBeforeWave === 0;
      return true;
    });

    if (runnable.length > 0) {
      const budget = clampBudget(options.budgetFor?.(plannerAgent), options.maxCost);
      const usage = usageOf(live().agentUsage, plannerAgent);
      if (budget?.maxSteps !== undefined && usage.sessions + runnable.length > budget.maxSteps) {
        throw new FanoutInputError(
          "invalid_input",
          `plan fan-out needs ${runnable.length} planner session(s) but the step limit leaves ${Math.max(0, budget.maxSteps - usage.sessions)}`,
        );
      }
      const budgetError = agentBudgetError(budget, usage, plannerAgent, "plan fan-out");
      if (budgetError !== undefined) {
        return { kind: "return", result: finish("failed", budgetError) };
      }
      if (options.maxCost !== undefined) {
        if (!isRunCostKnown(state)) {
          return {
            kind: "return",
            result: finish("failed", "checkpoint cost is unknown; --max-cost cannot be enforced safely"),
          };
        }
        if (totalCost(state) >= options.maxCost) {
          return {
            kind: "return",
            result: finish(
              "failed",
              `cost cap reached before plan fan-out: ~$${totalCost(state).toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
            ),
          };
        }
      }
    }

    if (manifest.status === "planned") {
      manifest.status = "running";
      state.stack = { ...live(), planFanout: manifest };
      persistRunState(runDir, state);
    }

    const wave = runnable.map((node) => {
      const index = slotIndex(node.stepId);
      const existing = index === -1 ? undefined : state.steps[index];
      const firstRun =
        existing === undefined ||
        existing.error === PLAN_FANOUT_PENDING_ERROR ||
        node.state === "pending";
      const attempt = firstRun ? 1 : (existing.attempt ?? 1) + 1;
      const priorCost = firstRun ? 0 : (existing.cost ?? 0) + (existing.priorCost ?? 0);
      const priorCostKnown = firstRun ? true : isStepCostKnown(existing);
      const step = nodeStep(node);
      const now = new Date().toISOString();
      const inflight: StepExecution = {
        stepId: node.stepId,
        agent: plannerAgent,
        role: "planner",
        sessionID: "",
        status: "failed",
        text: "",
        transcript: "",
        error: "plan fan-out node in-flight",
        costKnown: false,
        attempt,
        priorCost,
        priorCostKnown,
        startedAt: now,
        endedAt: now,
        durationMs: 0,
        permissionDecisions: [],
      };
      if (index === -1) state.steps.push(inflight);
      else state.steps[index] = inflight;
      node.state = "inflight";
      state.stack = { ...live(), planFanout: manifest };
      persistRunState(runDir, state);

      const stepIndex = slotIndex(node.stepId);
      options.onProgress?.({
        type: "plan-fanout-node-start",
        index: node.index,
        n: manifest.n,
        accent: node.accent,
        stepId: node.stepId,
      });

      return (async () => {
        const startedAt = new Date().toISOString();
        const started = Date.now();
        let result: StepExecution;
        try {
          result = await options.executor.run({
            step,
            prompt: step.task,
            runId: options.runId,
            index: stepIndex,
            workDir: state.workDir,
            timeoutMs: step.timeoutMs ?? options.timeoutMs,
            signal: options.signal,
          });
        } catch (error) {
          result = failedExecution(
            step,
            "planner",
            error instanceof Error ? error.message : String(error),
          );
        }
        result.role = "planner";
        result.attempt = attempt;
        result.costKnown = isCostKnown(result);
        result.priorCost = priorCost;
        result.priorCostKnown = priorCostKnown;

        let valid = false;
        let invalidReason: string | undefined;
        let parsedPlan: StackPlan | undefined;
        if (options.signal?.aborted) {
          result.status = "failed";
          result.error = "run interrupted";
          invalidReason = "run interrupted";
        } else if (result.status !== "succeeded") {
          invalidReason = result.error ?? "planner session failed";
        } else {
          try {
            parsedPlan = parseStackPlan(result.text);
            assertMechanicalScope(parsedPlan);
            valid = true;
          } catch (error) {
            invalidReason = error instanceof Error ? error.message : String(error);
          }
        }
        result.startedAt = result.startedAt ?? startedAt;
        result.endedAt = new Date().toISOString();
        result.durationMs = Date.now() - started;

        state.steps[stepIndex] = result;
        node.state = "done";
        node.valid = valid;
        node.invalidReason = valid ? undefined : invalidReason;
        recordAgentUsage(state, result);
        clearStickyIfKnown();
        writeStepArtifact(runDir, stepIndex, step, result, attempt > 1 ? `-attempt-${attempt}` : "");
        writePlanCandidateArtifact(runDir, node, result, valid, invalidReason, parsedPlan, attempt);
        state.stack = { ...live(), planFanout: manifest };
        persistRunState(runDir, state);
        options.onProgress?.({
          type: "plan-fanout-node-end",
          index: node.index,
          n: manifest.n,
          accent: node.accent,
          valid,
          ...(invalidReason !== undefined ? { invalidReason } : {}),
          result,
        });
      })();
    });

    await Promise.all(wave);

    if (options.signal?.aborted) {
      return { kind: "return", result: finish("interrupted", "run interrupted") };
    }

    if (options.maxCost !== undefined) {
      const unknown = manifest.nodes.find((node) => {
        const slot = slotOf(node.stepId);
        return slot === undefined || !isStepCostKnown(slot);
      });
      if (unknown !== undefined) {
        return {
          kind: "return",
          result: finish(
            "failed",
            `plan fan-out candidate ${unknown.index} cost is unknown; --max-cost cannot be enforced safely`,
          ),
        };
      }
    }
  }

  const validCandidates = collectValidCandidates();

  if (manifest.status === "selected") {
    return writeWinnerPlan(validCandidates);
  }

  if (validCandidates.length === 0) {
    const reasons = manifest.nodes
      .map((node) => {
        const slot = slotOf(node.stepId);
        return `candidate ${node.index}: ${node.invalidReason ?? slot?.error ?? "no valid plan"}`;
      })
      .join("; ");
    return {
      kind: "return",
      result: finish("failed", `plan fan-out produced no valid candidate (${reasons})`),
    };
  }

  let currentSpec: { text: string; hash: string };
  try {
    currentSpec = readApprovedSpec(state);
  } catch (error) {
    return { kind: "return", result: finish("failed", error instanceof Error ? error.message : String(error)) };
  }
  if (currentSpec.hash !== manifest.hashBefore.spec) {
    return {
      kind: "return",
      result: finish("failed", "SPEC.md changed during plan fan-out; restore it or start a new stack run"),
    };
  }
  spec = currentSpec;

  const validIndices = validCandidates.map((candidate) => candidate.index);
  const existingJudgeSlot = slotOf(judgeStepId);

  const commitSelection = (scores: PlanJudgeScore[]): PlanFanoutOutcome => {
    const selection = selectPlanWinner(scores);
    manifest.scores = scores;
    manifest.winner = selection.winner;
    manifest.tieBreak = selection.tieBreak;
    manifest.selectedAt = new Date().toISOString();
    manifest.status = "selected";
    clearStickyIfKnown();
    state.stack = { ...live(), planFanout: manifest };
    persistRunState(runDir, state);
    options.onProgress?.({
      type: "plan-fanout-selected",
      winner: selection.winner,
      n: manifest.n,
      score: selection.totals[selection.winner],
      maxScore: 20,
      tieBreak: selection.tieBreak,
    });
    return writeWinnerPlan(validCandidates);
  };

  // Free resume branches first (PLAN §1.4/P14): a stored succeeded judge
  // slot is revalidated (cost post-check, adapted) and reparsed before any
  // budget gate, so an exhausted budget cannot strand a paid judge answer.
  if (existingJudgeSlot?.status === "succeeded" && manifest.scores === undefined) {
    if (
      options.maxCost !== undefined &&
      (!isStepCostKnown(existingJudgeSlot) || totalCost(state) > options.maxCost)
    ) {
      existingJudgeSlot.status = "failed";
      existingJudgeSlot.error = !isStepCostKnown(existingJudgeSlot)
        ? "cost is unknown; --max-cost cannot be enforced safely"
        : `cost limit exceeded: ~$${totalCost(state).toFixed(4)} > $${options.maxCost.toFixed(4)}`;
      if (manifest.judge !== undefined) {
        manifest.judge = {
          ...manifest.judge,
          sessionID: existingJudgeSlot.sessionID,
          cost: existingJudgeSlot.cost ?? 0,
          costKnown: isCostKnown(existingJudgeSlot),
        };
      }
      clearStickyIfKnown();
      state.stack = { ...live(), planFanout: manifest };
      persistRunState(runDir, state);
      return { kind: "return", result: finish("failed", existingJudgeSlot.error) };
    }
    let scores: PlanJudgeScore[];
    try {
      scores = parsePlanJudgeScores(existingJudgeSlot.text, validIndices);
    } catch (error) {
      existingJudgeSlot.status = "failed";
      existingJudgeSlot.error = `judge returned invalid scores: ${error instanceof Error ? error.message : String(error)}`;
      if (manifest.judge !== undefined) {
        manifest.judge = {
          ...manifest.judge,
          sessionID: existingJudgeSlot.sessionID,
          cost: existingJudgeSlot.cost ?? 0,
          costKnown: isCostKnown(existingJudgeSlot),
        };
      }
      clearStickyIfKnown();
      state.stack = { ...live(), planFanout: manifest };
      persistRunState(runDir, state);
      return { kind: "return", result: finish("failed", existingJudgeSlot.error) };
    }
    return commitSelection(scores);
  }

  if (manifest.scores !== undefined) {
    return writeWinnerPlan(validCandidates);
  }

  // Budget gates only when a judge session really starts (slot-first, S1:
  // post-session conversions happen in memory before the single persist).
  const judgeBudget = clampBudget(options.budgetFor?.(reviewerAgent), options.maxCost);
  const judgeUsage = usageOf(live().agentUsage, reviewerAgent);
  if (judgeBudget?.maxSteps !== undefined && judgeUsage.sessions + 1 > judgeBudget.maxSteps) {
    throw new FanoutInputError(
      "invalid_input",
      `plan fan-out judge needs 1 reviewer session(s) but the step limit leaves ${Math.max(0, judgeBudget.maxSteps - judgeUsage.sessions)}`,
    );
  }
  const judgeBudgetError = agentBudgetError(judgeBudget, judgeUsage, reviewerAgent, "plan fan-out judge");
  if (judgeBudgetError !== undefined) {
    return { kind: "return", result: finish("failed", judgeBudgetError) };
  }
  const priorJudgeCostKnown = existingJudgeSlot === undefined ? true : isStepCostKnown(existingJudgeSlot);
  if (options.maxCost !== undefined) {
    if (!isRunCostKnown(state) || !priorJudgeCostKnown) {
      return {
        kind: "return",
        result: finish("failed", "checkpoint cost is unknown; --max-cost cannot be enforced safely"),
      };
    }
    if (totalCost(state) >= options.maxCost) {
      return {
        kind: "return",
        result: finish(
          "failed",
          `cost cap reached before plan fan-out judge: ~$${totalCost(state).toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
        ),
      };
    }
  }

  const previousAttempt = manifest.judge?.attempt ?? existingJudgeSlot?.attempt;
  const judgeAttempt = previousAttempt === undefined ? 1 : previousAttempt + 1;
  const judgePriorCost =
    existingJudgeSlot === undefined
      ? 0
      : (existingJudgeSlot.cost ?? 0) + (existingJudgeSlot.priorCost ?? 0);
  const judgePriorCostKnown =
    existingJudgeSlot === undefined ? true : isStepCostKnown(existingJudgeSlot);
  const judgeStep: PipelineStepDef = {
    id: judgeStepId,
    agent: reviewerAgent,
    task: buildPlanJudgePrompt(spec.text, validCandidates),
    permissions: stackPermissions("reviewer"),
  };

  const judgeNow = new Date().toISOString();
  const judgeInflight: StepExecution = {
    stepId: judgeStepId,
    agent: reviewerAgent,
    role: "reviewer",
    sessionID: "",
    status: "failed",
    text: "",
    transcript: "",
    error: PLAN_FANOUT_JUDGE_INFLIGHT_ERROR,
    costKnown: false,
    attempt: judgeAttempt,
    priorCost: judgePriorCost,
    priorCostKnown: judgePriorCostKnown,
    startedAt: judgeNow,
    endedAt: judgeNow,
    durationMs: 0,
    permissionDecisions: [],
  };
  const judgeEntryIndex = slotIndex(judgeStepId);
  if (judgeEntryIndex === -1) state.steps.push(judgeInflight);
  else state.steps[judgeEntryIndex] = judgeInflight;
  manifest.status = "judging";
  manifest.judge = {
    stepId: judgeStepId,
    model: judgeModel,
    attempt: judgeAttempt,
    sessionID: "",
    cost: 0,
    costKnown: false,
  };
  state.stack = { ...live(), planFanout: manifest };
  persistRunState(runDir, state);

  const judgeIndex = slotIndex(judgeStepId);
  const judgeStartedAt = new Date().toISOString();
  const judgeStarted = Date.now();
  let judgeResult: StepExecution;
  try {
    judgeResult = await options.executor.run({
      step: judgeStep,
      prompt: judgeStep.task,
      runId: options.runId,
      index: judgeIndex,
      workDir: state.workDir,
      timeoutMs: judgeStep.timeoutMs ?? options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    judgeResult = failedExecution(
      judgeStep,
      "reviewer",
      error instanceof Error ? error.message : String(error),
    );
  }
  judgeResult.role = "reviewer";
  judgeResult.attempt = judgeAttempt;
  judgeResult.costKnown = isCostKnown(judgeResult);
  judgeResult.priorCost = judgePriorCost;
  judgeResult.priorCostKnown = judgePriorCostKnown;
  judgeResult.startedAt = judgeResult.startedAt ?? judgeStartedAt;
  judgeResult.endedAt = new Date().toISOString();
  judgeResult.durationMs = Date.now() - judgeStarted;
  state.steps[judgeIndex] = judgeResult;
  recordAgentUsage(state, judgeResult);
  // Post-checks convert the result in memory BEFORE the single persist of
  // the session commit (mode-A sample, stack.ts executeStackStep), so a
  // succeeded-unknown judge slot never reaches disk.
  if (options.signal?.aborted) {
    judgeResult.status = "failed";
    judgeResult.error = "run interrupted";
  }
  if (options.maxCost !== undefined && judgeResult.status === "succeeded") {
    if (!isStepCostKnown(judgeResult)) {
      judgeResult.status = "failed";
      judgeResult.error = "cost is unknown; --max-cost cannot be enforced safely";
    } else if (totalCost(state) > options.maxCost) {
      judgeResult.status = "failed";
      judgeResult.error = `cost limit exceeded: ~$${totalCost(state).toFixed(4)} > $${options.maxCost.toFixed(4)}`;
    }
  }
  manifest.judge = {
    stepId: judgeStepId,
    model: judgeModel,
    attempt: judgeAttempt,
    sessionID: judgeResult.sessionID,
    cost: judgeResult.cost ?? 0,
    costKnown: isCostKnown(judgeResult),
  };
  clearStickyIfKnown();
  writeStepArtifact(
    runDir,
    judgeIndex,
    judgeStep,
    judgeResult,
    judgeAttempt > 1 ? `-attempt-${judgeAttempt}` : "",
  );
  state.stack = { ...live(), planFanout: manifest };
  persistRunState(runDir, state);
  options.onProgress?.({ type: "plan-fanout-judge", result: judgeResult });

  if (judgeResult.status !== "succeeded") {
    return {
      kind: "return",
      result: finish(
        options.signal?.aborted ? "interrupted" : "failed",
        judgeResult.error ?? "plan fan-out judge failed",
      ),
    };
  }

  let scores: PlanJudgeScore[];
  try {
    scores = parsePlanJudgeScores(judgeResult.text, validIndices);
  } catch (error) {
    judgeResult.status = "failed";
    judgeResult.error = `judge returned invalid scores: ${error instanceof Error ? error.message : String(error)}`;
    writeStepArtifact(
      runDir,
      judgeIndex,
      judgeStep,
      judgeResult,
      judgeAttempt > 1 ? `-attempt-${judgeAttempt}` : "",
    );
    state.stack = { ...live(), planFanout: manifest };
    persistRunState(runDir, state);
    return { kind: "return", result: finish("failed", judgeResult.error) };
  }

  return commitSelection(scores);
}

interface FanoutAggregateContext {
  stepId: string;
  agent: string;
  role: StackRole;
  verifyCard?: StackPlanCard;
  verifyCardIndex?: number;
  verifyGate?: GateResult;
  verifyDiffArtifact?: string;
}

function commitFanoutAggregate(
  options: RunStackOptions,
  state: RunState,
  runDir: string,
  manifest: FanoutManifest,
  verdict: Verdict,
  text: string,
  planHash: string,
  slotIndex: (stepId: string) => number,
  context: FanoutAggregateContext,
): StepExecution {
  const now = new Date().toISOString();
  const firstNode = manifest.nodes[0];
  const firstSlot = firstNode === undefined ? undefined : state.steps.find((step) => step.stepId === firstNode.stepId);
  const model =
    firstSlot?.model ??
    options.modelFor?.({ id: context.stepId, agent: context.agent, task: "" }) ??
    options.model;
  const result: StepExecution = {
    stepId: context.stepId,
    agent: context.agent,
    role: context.role,
    model,
    sessionID: "",
    status: "succeeded",
    text,
    transcript: text,
    verdict,
    cost: 0,
    costKnown: true,
    attempt: manifest.generation,
    priorCost: 0,
    priorCostKnown: true,
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    permissionDecisions: [],
  };
  const index = slotIndex(context.stepId);
  if (index === -1) state.steps.push(result);
  else state.steps[index] = result;
  const aggregateStep: PipelineStepDef = {
    id: context.stepId,
    agent: context.agent,
    task: "",
    permissions: stackPermissions(context.role),
  };
  const aggregateIndex = slotIndex(context.stepId);
  writeStepArtifact(runDir, aggregateIndex, aggregateStep, result, manifest.generation > 1 ? `-attempt-${manifest.generation}` : "");
  if (
    context.verifyCard !== undefined &&
    context.verifyCardIndex !== undefined &&
    context.verifyGate !== undefined &&
    context.verifyDiffArtifact !== undefined
  ) {
    writeCardVerificationArtifact(
      runDir,
      context.verifyCardIndex,
      context.verifyCard,
      result,
      verdict,
      context.verifyGate,
      context.verifyDiffArtifact,
    );
  } else {
    writePlanReviewArtifact(runDir, result, verdict, planHash);
  }
  options.onProgress?.({ type: "fanout-aggregate", phase: manifest.phase, result, card: manifest.card });
  return result;
}

function buildFanoutSummary(
  manifest: FanoutManifest,
  aggregate: { verdict: Verdict; aggregateHash: string; uncovered: CoverageGap[] },
  slotOf: (stepId: string) => StepExecution | undefined,
): FanoutSummary {
  const nodes: FanoutSummaryNode[] = manifest.nodes.map((node) => {
    const slot = slotOf(node.stepId);
    return {
      index: node.index,
      focus: [...node.focus],
      status: slot?.status === "succeeded" ? "succeeded" : "failed",
      verdict: slot?.verdict?.verdict,
      defect: slot?.verdict?.defect,
      cost: slot?.cost,
      costKnown: slot === undefined ? false : isStepCostKnown(slot),
      model: slot?.model,
      sessionID: slot?.sessionID,
    };
  });
  return {
    phase: manifest.phase,
    ...(manifest.card !== undefined ? { card: manifest.card } : {}),
    generation: manifest.generation,
    n: manifest.n,
    partition: manifest.partition,
    seed: manifest.seed,
    aggregate: aggregate.verdict,
    aggregateHash: aggregate.aggregateHash,
    nodes,
    hashBefore: manifest.hashBefore,
    hashAfter: manifest.hashAfter ?? manifest.hashBefore,
    fingerprintBefore: manifest.fingerprintBefore,
    fingerprintAfter: manifest.fingerprintAfter ?? manifest.fingerprintBefore,
    coverage: aggregate.uncovered,
  };
}

function writeFanoutArtifacts(
  runDir: string,
  manifest: FanoutManifest,
  verdict: Verdict,
  slotOf: (stepId: string) => StepExecution | undefined,
): void {
  const rows = manifest.nodes.map((node) => {
    const slot = slotOf(node.stepId);
    return {
      index: node.index,
      stepId: node.stepId,
      focus: node.focus,
      status: slot?.status ?? "missing",
      verdict: slot?.verdict?.verdict,
      defect: slot?.verdict?.defect,
      cost: slot?.cost,
      costKnown: slot === undefined ? false : isStepCostKnown(slot),
      model: slot?.model,
      sessionID: slot?.sessionID,
    };
  });
  const document = {
    phase: manifest.phase,
    generation: manifest.generation,
    n: manifest.n,
    partition: manifest.partition,
    seed: manifest.seed,
    pool: manifest.pool,
    nodes: rows,
    aggregate: { verdict, aggregateHash: manifest.aggregate?.aggregateHash },
    coverage: { complete: (manifest.coverage ?? []).length === 0, uncovered: manifest.coverage ?? [] },
    hashBefore: manifest.hashBefore,
    hashAfter: manifest.hashAfter,
    fingerprintBefore: manifest.fingerprintBefore,
    fingerprintAfter: manifest.fingerprintAfter,
  };
  const suffix = manifest.card !== undefined ? `-${manifest.card}` : "";
  const base = `fanout-${manifest.phase}${suffix}`;
  fs.writeFileSync(
    path.join(runDir, `${base}.json`),
    `${JSON.stringify(document, null, 2)}\n`,
    "utf-8",
  );
  const table = rows.map(
    (row) =>
      `| ${row.index} | ${row.focus.join(", ") || "—"} | ${row.verdict ?? row.status} | ${row.defect ?? "—"} | ${row.costKnown ? (row.cost === undefined ? "unknown" : `$${row.cost.toFixed(4)}`) : "unknown"} | ${row.model ?? "unknown"} |`,
  );
  fs.writeFileSync(
    path.join(runDir, `${base}.md`),
    `${[
      `# Fan-out ${manifest.phase}${manifest.card !== undefined ? ` — ${manifest.card}` : ""}`,
      "",
      `- Generation: ${manifest.generation}`,
      `- Nodes: ${manifest.n}`,
      `- Partition: ${manifest.partition} (seed ${manifest.seed})`,
      `- Aggregate: **${verdict.verdict}** (\`${manifest.aggregate?.aggregateHash ?? "unknown"}\`)`,
      `- SPEC hash: \`${manifest.hashBefore.spec}\``,
      `- PLAN hash: \`${manifest.hashBefore.plan}\``,
      "",
      "| # | Focus | Verdict | Defect | Cost | Model |",
      "|---|---|---|---|---|---|",
      ...table,
      "",
    ].join("\n")}\n`,
    "utf-8",
  );
}

/** Owns stack checkpoint and transitions; no implementation starts before C5. */
export async function runStack(options: RunStackOptions): Promise<StackResult> {
  const preflightSteps = [
    discoverStep(options.agents.architect),
    plannerStep(options.agents.planner, ""),
    reviewerStep(options.agents.reviewer, ""),
    { id: "implement", agent: options.agents.implementer, task: "" },
    ...(options.agents.implementerLocal === undefined
      ? []
      : [
          {
            id: "implement-local",
            agent: options.agents.implementerLocal,
            task: "",
            model: options.agents.implementerLocalModel,
          },
        ]),
    { id: "verify", agent: options.agents.verifier, task: "", permissions: stackPermissions("verifier") },
  ];
  preflightCostCap(
    options.maxCost,
    preflightSteps.map((step) => options.modelFor?.(step) ?? options.model),
    "stack phases",
  );

  const runDir = runDirFor(options.projectDir, options.runId);
  fs.mkdirSync(runDir, { recursive: true });
  if (!fs.existsSync(options.workDir)) {
    throw new Error(`work dir does not exist: ${options.workDir}`);
  }

  let state: RunState;
  if (options.resume) {
    if (options.resume.pipeline !== "stack") {
      throw new Error("--approve-spec is only valid for a stack pipeline resume");
    }
    if (options.resume.runId !== options.runId) {
      throw new Error("cannot resume: checkpoint run id does not match --resume");
    }
    assertStackState(options.resume.stack, options.resume.steps);
    state = {
      ...options.resume,
      model: options.model,
      status: "running",
      error: undefined,
      steps: [...options.resume.steps],
    };
    if (options.modelExplicit !== undefined) {
      state.modelExplicit = options.modelExplicit ? true : undefined;
    }
  } else {
    if (options.approveSpec) throw new Error("--approve-spec requires --resume");
    const now = new Date().toISOString();
    state = {
      version: 1,
      runId: options.runId,
      projectDir: options.projectDir,
      workDir: options.workDir,
      worktree: options.worktree,
      baseCommit: options.baseCommit,
      baseBranch: options.baseBranch,
      pipeline: "stack",
      task: options.task,
      model: options.model,
      ...(options.modelExplicit ? { modelExplicit: true } : {}),
      status: "running",
      createdAt: now,
      updatedAt: now,
      steps: [],
      stack: { version: 1, phase: "discover", agents: options.agents },
    };
  }

  // Review-round binding: pinned before the first session; on resume the
  // stored packet hash is re-proved before any step starts.
  bindReviewRound(options, state, runDir);

  if (state.stack !== undefined && state.stack.agentUsage === undefined && state.steps.length > 0) {
    state.stack.agentUsage = deriveAgentUsage(state.steps);
    options.onLog?.(
      "agent usage rebuilt from a legacy checkpoint; cost and sessions are approximate",
    );
  }

  const finish = (status: RunState["status"], error?: string): StackResult => {
    state.status = status;
    state.error = error;
    persistRunState(runDir, state);
    options.onProgress?.({ type: "run-end", state });
    return { runDir, state };
  };

  const checks = options.checks ?? [];
  // Executables proven by green gates during this call; the confirmed set is
  // rebuilt lazily at each preflight point from baseline + step gates.
  const preflightConfirmed = new Set<string>();
  const effectiveBaseline = (): GateResult | undefined =>
    options.baseline === false ? undefined : state.baseline;
  const cardProgress = (): StackCardProgress => {
    const stack = state.stack;
    if (
      stack === undefined ||
      (stack.phase !== "implementing" && stack.phase !== "verifying" && stack.phase !== "closing") ||
      stack.currentCard === undefined ||
      stack.cardRework === undefined ||
      stack.gateAttempt === undefined
    ) {
      throw new Error("stack checkpoint has no valid card progress");
    }
    return {
      currentCard: stack.currentCard,
      cardRework: stack.cardRework,
      cardPlanRework: stack.cardPlanRework ?? 0,
      cardEscalated: stack.cardEscalated ?? false,
      escalationFeedback: stack.escalationFeedback,
      verifiedPlanHash: stack.verifiedPlanHash,
      gateAttempt: stack.gateAttempt,
      preCardFingerprint: stack.preCardFingerprint,
      preCardBaseline: stack.preCardBaseline,
      reworkFeedback: stack.reworkFeedback,
      gateFeedback: stack.gateFeedback,
    };
  };
  const replanProgress = (): { currentCard: number; cardPlanRework: number; reworkFeedback?: string } => {
    const stack = state.stack;
    if (stack === undefined || stack.phase !== "replanning") {
      throw new Error("stack checkpoint is not replanning");
    }
    return {
      currentCard: stack.currentCard,
      cardPlanRework: stack.cardPlanRework,
      reworkFeedback: stack.reworkFeedback,
    };
  };
  const updateCardProgress = (patch: Partial<StackCardProgress>): void => {
    const stack = state.stack;
    if (stack === undefined || (stack.phase !== "implementing" && stack.phase !== "verifying" && stack.phase !== "closing")) {
      throw new Error("stack checkpoint cannot update card progress");
    }
    state.stack = { ...stack, ...patch };
  };

  const runChangeStep = async (
    step: PipelineStepDef,
    initialFeedback: string,
    scope?: { cardId: string; files: string[] },
  ): Promise<
    | { kind: "ready"; result: StepExecution; gate: GateResult; diff: string }
    | { kind: "blocked"; result: StepExecution; report: ImplementerBlock }
    | { kind: "preflight"; missing: PreflightMissing[] }
    | { kind: "failed"; error: string; interrupted: boolean }
  > => {
    let index = state.steps.findIndex((item) => item.stepId === step.id);
    const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
    let result = index === -1 ? undefined : state.steps[index];
    let feedback = initialFeedback;
    const pendingAttempt =
      result?.error === "card rework attempt pending" ||
      result?.error === "gate retry attempt pending";
    let retryingGate = result?.gate?.status === "failed" && !pendingAttempt;
    let shouldExecute =
      result === undefined ||
      result.status !== "succeeded" ||
      retryingGate ||
      cardProgress().gateAttempt === 0;

    if (retryingGate && result && cardProgress().gateAttempt >= maxAttempts) {
      const error = result.gate?.error ?? "checks failed";
      result.status = "failed";
      result.error = error;
      writeStepArtifact(runDir, index, step, result);
      persistRunState(runDir, state);
      return { kind: "failed", error, interrupted: false };
    }

    for (;;) {
      if (shouldExecute) {
        // Preflight runs before any pending mutation, on every paid attempt:
        // a missing gate executable must not create a session, a pending
        // marker, a fingerprint snapshot or a gateAttempt increment.
        if (step.id !== "close" && step.agent !== options.agents.implementerLocal && checks.length > 0) {
          const confirmed = confirmedExecutables([
            state.baseline,
            ...state.steps.map((item) => item.gate),
          ]);
          for (const executable of preflightConfirmed) confirmed.add(executable);
          const preflight = resolveCheckPreflight(checks, state.workDir, confirmed);
          if (!preflight.ok) return { kind: "preflight", missing: preflight.missing };
        }
        // Snapshot the scope baseline before the card's first session only.
        // A completed session (record exists) with no baseline is a legacy
        // checkpoint: never snapshot post-session, that would launder the
        // rogue files of the first attempt into the baseline.
        if (
          scope !== undefined &&
          cardProgress().preCardBaseline === undefined &&
          !state.steps.some((item) => item.stepId === `implement-${scope.cardId}`)
        ) {
          updateCardProgress({ preCardBaseline: collectStackChangedPaths(state.workDir) });
        }
        if (result?.status === "succeeded" && (retryingGate || cardProgress().gateAttempt === 0)) {
          // Persist a pending retry before the paid call. A crash between this
          // checkpoint and session creation must not reuse the prior gate result.
          result.status = "failed";
          result.error = retryingGate ? "gate retry attempt pending" : "card rework attempt pending";
          state.steps[index] = result;
        }
        const attempt = retryingGate ? cardProgress().gateAttempt + 1 : Math.max(1, cardProgress().gateAttempt);
        updateCardProgress({
          gateAttempt: attempt,
          preCardFingerprint: stackFingerprint(state.workDir),
          gateFeedback: feedback || undefined,
        });
        persistRunState(runDir, state);
        const attemptStep = feedback
          ? {
              ...step,
              task: `${step.task}\n\n## Gate retry feedback\n\n${feedback}\n\nИсправь причину падения проверок, не отключай проверки.`,
            }
          : step;
        const outcome = await executeStackStep(options, state, runDir, attemptStep, "implementer");
        if (outcome.kind === "error") return { kind: "failed", error: outcome.error, interrupted: false };
        index = outcome.index;
        result = outcome.result;
        if (result.status !== "succeeded") {
          return {
            kind: "failed",
            error: result.error ?? `${step.id} failed`,
            interrupted: options.signal?.aborted === true || result.error === "run interrupted",
          };
        }
        shouldExecute = false;
      }

      if (result === undefined) throw new Error("stack change attempt produced no result");
      try {
        const report = parseImplementerBlock(result.text);
        if (report) return { kind: "blocked", result, report };
      } catch (error) {
        result.status = "failed";
        result.error = error instanceof Error ? error.message : String(error);
        writeStepArtifact(runDir, index, step, result);
        persistRunState(runDir, state);
        return { kind: "failed", error: result.error, interrupted: false };
      }
      if (step.requireChanges && result.gate === undefined) {
        const before = cardProgress().preCardFingerprint;
        const after = stackFingerprint(state.workDir);
        if (before !== undefined && after !== undefined && before === after) {
          result.status = "failed";
          result.error = "step produced no changes";
          writeStepArtifact(runDir, index, step, result);
          persistRunState(runDir, state);
          return { kind: "failed", error: result.error, interrupted: false };
        }
      }

      if (result.gate === undefined) {
        let scopeSkippedLegacy = false;
        let scopeGate: GateResult | undefined;
        if (scope !== undefined) {
          const changed = collectStackChangedPaths(state.workDir);
          if (changed !== undefined) {
            const baseline = cardProgress().preCardBaseline;
            if (baseline === undefined) {
              // Legacy checkpoint whose card session already ran: skip this
              // attempt instead of treating the baseline as empty.
              scopeSkippedLegacy = true;
            } else {
              const violations = scopeViolations(scope.files, changed, baseline);
              if (violations.length > 0) scopeGate = scopeViolationGate(violations, scope.cardId);
            }
          }
        }
        if (scopeGate !== undefined) {
          result.gate = scopeGate;
        } else {
          options.onProgress?.({ type: "gate-start", step, attempt: result.attempt ?? 1 });
          const current = await runGate(checks, state.workDir, {
            timeoutMs: options.checkTimeoutMs,
            stopOnFirstFailure: effectiveBaseline()?.status !== "failed",
            signal: options.signal,
          });
          result.gate = applyBaseline(effectiveBaseline(), current);
          if (scopeSkippedLegacy) {
            result.gate.warnings = [
              ...(result.gate.warnings ?? []),
              "scope check skipped: no baseline (legacy)",
            ];
          }
        }
        options.onProgress?.({ type: "gate-end", step, gate: result.gate });
        if (options.signal?.aborted || result.gate.aborted) {
          result.status = "failed";
          result.error = "run interrupted";
          writeStepArtifact(runDir, index, step, result);
          persistRunState(runDir, state);
          return { kind: "failed", error: "run interrupted", interrupted: true };
        }
        writeStepArtifact(runDir, index, step, result);
        persistRunState(runDir, state);
      }

      const gate = result.gate;
      if (gate.status !== "failed") {
        for (const executable of confirmedExecutables([gate])) preflightConfirmed.add(executable);
        return { kind: "ready", result, gate, diff: collectStackDiff(state.workDir) };
      }
      if (cardProgress().gateAttempt >= maxAttempts) {
        result.status = "failed";
        result.error = gate.error ?? "checks failed";
        writeStepArtifact(runDir, index, step, result);
        persistRunState(runDir, state);
        return { kind: "failed", error: result.error, interrupted: false };
      }

      feedback = formatGateFeedback(gate);
      writeStepArtifact(runDir, index, step, result, `-attempt-${result.attempt ?? 1}`);
      retryingGate = true;
      shouldExecute = true;
    }
  };

  if (state.stack?.phase === "awaiting_spec") {
    if (!options.approveSpec) return finish("waiting");
    let approved: { text: string; hash: string };
    try {
      const current = readSpec(state);
      const confirmed = confirmSpecStatus(current.text);
      if (confirmed !== current.text) {
        writeAtomic(path.join(state.workDir, state.stack.spec.path), confirmed);
      }
      approved = readSpec(state);
      if (state.stack.questions.length > 0) {
        writeAtomic(
          path.join(runDir, "questions.md"),
          `# SPEC questions\n\n> Task: ${state.task}\n\n${state.stack.questions
            .map((question, index) => `${index + 1}. ${question}`)
            .join("\n")}\n`,
        );
      }
    } catch (error) {
      return finish("blocked", error instanceof Error ? error.message : String(error));
    }
    state.stack = {
      ...state.stack,
      phase: "planning",
      spec: { path: STACK_SPEC_PATH, hash: approved.hash },
      approval: { hash: approved.hash, approvedAt: new Date().toISOString() },
      planRework: 0,
    };
    if (state.stack.questions.length > 0) {
      options.onLog?.(
        `SPEC approved with ${state.stack.questions.length} open question(s); see questions.md`,
      );
    }
    options.onProgress?.({ type: "phase-change", phase: "planning" });
    persistRunState(runDir, state);
  }

  if (state.stack?.phase === "planning") {
    const planFanoutN = options.fanout?.plan?.n ?? 1;
    const planSinglePath =
      planFanoutN <= 1 ||
      (state.stack.planRework ?? 0) >= 1 ||
      state.stack.reworkFeedback !== undefined ||
      state.stack.planLimitRework === true ||
      state.stack.planScopeRework === true;
    if (state.stack.planFanout !== undefined || !planSinglePath) {
      const fanoutOutcome = await runPlanFanout(options, state, runDir, finish);
      if (fanoutOutcome.kind === "return") return fanoutOutcome.result;
    } else {
    let spec: { text: string; hash: string };
    try {
      spec = readApprovedSpec(state);
    } catch (error) {
      return finish("blocked", error instanceof Error ? error.message : String(error));
    }
    const step = plannerStep(
      options.agents.planner,
      buildStackPlannerPrompt(
        state.task,
        spec.text,
        state.stack.reworkFeedback,
        state.stack.questions,
      ),
    );
    const outcome = await executeStackStep(options, state, runDir, step, "planner");
    if (outcome.kind === "error") return finish("failed", outcome.error);
    const { index, result } = outcome;
    if (result.status !== "succeeded") {
      return finish(options.signal?.aborted ? "interrupted" : "failed", result.error ?? "planner failed");
    }

    let plan: StackPlan;
    try {
      plan = parseStackPlan(result.text);
      assertMechanicalScope(plan);
    } catch (error) {
      if (error instanceof PlanScopeError && state.stack.phase === "planning") {
        result.status = "failed";
        result.error = `planner returned mechanical cards without files: ${error.message}`;
        writeStepArtifact(runDir, index, step, result);
        if (state.stack.planScopeRework !== true) {
          const feedback = `Карточки mechanical без объявленного scope: ${error.cards.join(", ")}. Для каждой mechanical-карточки заполни поле files литеральными относительными путями (без glob) — всеми файлами, которые карточка затронет. Если файлы заранее не известны, измени kind на exploratory.`;
          state.stack = {
            ...state.stack,
            planScopeRework: true,
            reworkFeedback: feedback,
          };
          persistRunState(runDir, state);
          return runStack({ ...options, resume: state, approveSpec: false });
        }
        return finish("blocked", `plan rework limit reached\n\n${result.error}`);
      }
      if (error instanceof PlanCardLimitError && state.stack.phase === "planning") {
        result.status = "failed";
        result.error = `planner returned too many cards: ${error.message}`;
        writeStepArtifact(runDir, index, step, result);
        if (state.stack.planLimitRework !== true) {
          const feedback = `План содержит ${error.count} карточек при потолке 8. Объедини связанные карточки и верни не больше восьми. Если задача не помещается в восемь карточек, сократи скоуп до SPEC, а не дроби карточки ниже одной сессии.`;
          state.stack = {
            ...state.stack,
            planLimitRework: true,
            reworkFeedback: feedback,
          };
          persistRunState(runDir, state);
          return runStack({ ...options, resume: state, approveSpec: false });
        }
        return finish("blocked", `plan rework limit reached\n\n${result.error}`);
      }
      result.status = "failed";
      result.error = `planner returned invalid stack plan: ${error instanceof Error ? error.message : String(error)}`;
      writeStepArtifact(runDir, index, step, result);
      return finish("failed", result.error);
    }
    try {
      assertMechanicalAgents(plan, options.agents, options.modelExplicit === true);
    } catch (error) {
      result.status = "failed";
      result.error = error instanceof Error ? error.message : String(error);
      writeStepArtifact(runDir, index, step, result);
      return finish("failed", result.error);
    }

    const planHash = writePlanFiles(state.workDir, plan);
    state.plan = planSteps(plan, options.agents);
    state.stack = {
      ...state.stack,
      phase: "plan_review",
      plan: { path: STACK_PLAN_PATH, hash: planHash },
    };
    writeStepArtifact(runDir, index, step, result);
    options.onProgress?.({ type: "phase-change", phase: "plan_review" });
    persistRunState(runDir, state);
    }
  }

  if (state.stack?.phase === "plan_review") {
    const reviewSettings = options.fanout?.review;
    const reviewN = reviewSettings?.n ?? 1;
    const activeManifest = state.stack.fanout;
    if (activeManifest === undefined && reviewN <= 1) {
      const hasSummary = (state.stack.lastFanout ?? []).some((summary) => summary.phase === "plan_review");
      if (hasSummary) {
        throw new FanoutInputError(
          "invalid_input",
          "cannot resume a completed fan-out plan_review phase with n=1; start a new stack run",
        );
      }
    }
    if (activeManifest !== undefined || reviewN > 1) {
      const fanoutOutcome = await runFanoutPhase(
        options,
        state,
        runDir,
        { phase: "plan_review", settings: reviewSettings },
        finish,
      );
      if (fanoutOutcome.kind === "return") return fanoutOutcome.result;
      if (fanoutOutcome.kind === "rework") {
        return runStack({ ...options, resume: state, approveSpec: false });
      }
      // `pass` moved the checkpoint to `implementing`; fall through to that branch.
    } else {
    let spec: { text: string; hash: string };
    let checkedPlan: { plan: StackPlan; markdown: string; hash: string };
    try {
      spec = readApprovedSpec(state);
      checkedPlan = readCheckedPlan(state);
      assertMechanicalAgents(checkedPlan.plan, options.agents, options.modelExplicit === true);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    const step = reviewerStep(
      options.agents.reviewer,
      buildStackReviewerPrompt(
        spec.text,
        checkedPlan.markdown,
        checkedPlan.hash,
        state.stack.questions.length > 0
          ? `Пользователь утвердил SPEC с открытыми вопросами (${state.stack.questions.length}) как допущениями. Вопросы не являются основанием для blocked плана; проверяй сам план.`
          : "",
      ),
    );
    const outcome = await executeStackStep(options, state, runDir, step, "reviewer");
    if (outcome.kind === "error") return finish("failed", outcome.error);
    const { index, result } = outcome;
    if (result.status !== "succeeded") {
      return finish(options.signal?.aborted ? "interrupted" : "failed", result.error ?? "plan reviewer failed");
    }

    let verdict: Verdict;
    try {
      verdict = parseVerdict(result.text);
    } catch (error) {
      result.status = "failed";
      result.error = `plan reviewer returned invalid verdict: ${error instanceof Error ? error.message : String(error)}`;
      writeStepArtifact(runDir, index, step, result);
      return finish("failed", result.error);
    }
    try {
      readApprovedSpec(state);
      const currentPlan = readCheckedPlan(state);
      if (currentPlan.hash !== checkedPlan.hash) {
        throw new Error("PLAN.md changed during review; restore it before accepting the verdict");
      }
    } catch (error) {
      result.status = "failed";
      result.error = error instanceof Error ? error.message : String(error);
      writeStepArtifact(runDir, index, step, result);
      return finish("failed", result.error);
    }

    result.verdict = verdict;
    writeStepArtifact(runDir, index, step, result);
    writePlanReviewArtifact(runDir, result, verdict, checkedPlan.hash);

    if (verdict.verdict === "pass") {
      state.stack = {
        ...state.stack,
        phase: "implementing",
        acceptedAt: new Date().toISOString(),
      };
      options.onProgress?.({ type: "phase-change", phase: "implementing" });
      persistRunState(runDir, state);
    } else {
      if (verdict.verdict === "blocked") {
        return finish("blocked", formatVerdict(verdict));
      }
      if (state.stack.planRework === 1) {
        return finish("blocked", `plan rework limit reached\n\n${formatVerdict(verdict)}`);
      }

      state.plan = undefined;
      state.stack = {
        ...state.stack,
        phase: "planning",
        planRework: 1,
        reworkFeedback: formatVerdict(verdict),
      };
      writeStepArtifact(runDir, index, step, result);
      options.onProgress?.({ type: "phase-change", phase: "planning" });
      persistRunState(runDir, state);
      return runStack({ ...options, resume: state, approveSpec: false });
    }
    }
  }

  if (state.stack?.phase === "implementing") {
    let checkedPlan: { plan: StackPlan; markdown: string; hash: string };
    try {
      assertStackDocumentsUnchanged(state);
      checkedPlan = readCheckedPlan(state);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }

    if (checks.length > 0 && options.baseline !== false && !state.baseline) {
      const legacyBoundary =
        state.stack.currentCard === undefined &&
        !state.steps.some((step) => step.role === "implementer");
      if (options.resume && !legacyBoundary) {
        state.baseline = {
          status: "skipped",
          checks: [],
          durationMs: 0,
          warnings: ["baseline is unavailable for this checkpoint; checks are strict"],
        };
        persistRunState(runDir, state);
      } else {
        options.onProgress?.({ type: "baseline-start" });
        const baseline = await runGate(checks, state.workDir, {
          timeoutMs: options.checkTimeoutMs,
          stopOnFirstFailure: false,
          signal: options.signal,
        });
        if (baseline.aborted || options.signal?.aborted) {
          state.baseline = {
            status: "skipped",
            checks: [],
            durationMs: 0,
            warnings: ["baseline was interrupted; resumed checks are strict"],
          };
          persistRunState(runDir, state);
          return finish("interrupted", "run interrupted");
        }
        state.baseline = baseline;
        options.onProgress?.({ type: "baseline-end", gate: baseline });
        persistRunState(runDir, state);
      }
    }

    try {
      assertStackDocumentsUnchanged(state);
      checkedPlan = readCheckedPlan(state);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    if (state.stack.currentCard === undefined) {
      const firstBaseline = cardChangeBaseline(state.workDir);
      state.stack = {
        ...state.stack,
        currentCard: 0,
        cardRework: 0,
        cardPlanRework: 0,
        gateAttempt: 0,
        preCardFingerprint: firstBaseline.preCardFingerprint,
        preCardBaseline: firstBaseline.preCardBaseline,
      };
      persistRunState(runDir, state);
    }

    const progress = cardProgress();
    const card = checkedPlan.plan.cards[progress.currentCard];
    if (!card) return finish("failed", "stack checkpoint currentCard is outside the accepted PLAN");
    try {
      assertMechanicalAgents(checkedPlan.plan, options.agents, options.modelExplicit === true, progress);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    const agent = cardAgent(card, progress, options.agents);
    if (state.plan === undefined || state.plan.length !== checkedPlan.plan.cards.length) {
      state.plan = planSteps(checkedPlan.plan, options.agents);
    }
    state.plan[progress.currentCard] = { ...state.plan[progress.currentCard], agent };
    const step: PipelineStepDef = {
      id: `implement-${card.id}`,
      agent,
      model: agent === options.agents.implementerLocal ? options.agents.implementerLocalModel : undefined,
      task: buildStackImplementPrompt(
        state.task,
        readApprovedSpec(state).text,
        checkedPlan.markdown,
        card,
        progress.currentCard,
        progress.reworkFeedback,
        agent === options.agents.implementerLocal ? "local" : "paid",
        progress.escalationFeedback,
      ),
      permissions: stackPermissions("implementer"),
      gate: true,
      // A revised card may already be satisfied by the existing diff; gate and
      // verifier still decide, so an empty diff is not itself a failure. The
      // same applies after escalation: the local executor may have left a diff.
      requireChanges: progress.cardPlanRework === 0 && progress.cardEscalated !== true,
    };
    const outcome = await runChangeStep(
      step,
      progress.gateFeedback ?? "",
      card.files === undefined ? undefined : { cardId: card.id, files: card.files },
    );
    if (outcome.kind === "preflight") {
      const feedback = formatPreflightFeedback(outcome.missing, checks);
      if (progress.cardPlanRework >= 1) {
        return finish("blocked", `card plan rework limit reached\n\n${feedback}`);
      }
      state.stack = {
        ...state.stack,
        phase: "replanning",
        currentCard: progress.currentCard,
        cardPlanRework: 1,
        reworkFeedback: feedback,
      };
      options.onProgress?.({ type: "phase-change", phase: "replanning" });
      persistRunState(runDir, state);
      return runStack({ ...options, resume: state, approveSpec: false });
    }
    if (outcome.kind === "blocked") {
      const report = outcome.report;
      const fromLocal =
        options.agents.implementerLocal !== undefined &&
        outcome.result.agent === options.agents.implementerLocal;
      if (fromLocal) {
        if (progress.cardEscalated === true) {
          return finish(
            "failed",
            `agent "${IMPLEMENTER_LOCAL}" blocked an already escalated card\n\n${formatImplementerBlock(report)}`,
          );
        }
        // The local executor cannot judge the plan; hand the card to the paid
        // implementer and checkpoint the pending paid call first.
        outcome.result.status = "failed";
        outcome.result.error = "escalation pending";
        const failedIndex = state.steps.findIndex((item) => item.stepId === step.id);
        writeStepArtifact(runDir, failedIndex, step, outcome.result, "-escalation-pending");
        state.stack = {
          ...state.stack,
          phase: "implementing",
          currentCard: progress.currentCard,
          cardEscalated: true,
          escalationFeedback: formatImplementerBlock(report),
          gateAttempt: 0,
          preCardFingerprint: stackFingerprint(state.workDir),
          preCardBaseline: progress.preCardBaseline,
        };
        if (state.plan !== undefined) {
          state.plan[progress.currentCard] = {
            ...state.plan[progress.currentCard],
            agent: options.agents.implementer,
          };
        }
        options.onProgress?.({ type: "phase-change", phase: "implementing" });
        persistRunState(runDir, state);
        return runStack({ ...options, resume: state, approveSpec: false });
      }
      const defect = report.defect === "needs-exploration" ? "plan" : report.defect;
      if (defect === "spec") {
        return finish("blocked", formatImplementerBlock(report));
      }
      if (progress.cardPlanRework >= 1) {
        return finish(
          "blocked",
          `card plan rework limit reached\n\n${formatImplementerBlock(report)}`,
        );
      }
      state.stack = {
        ...state.stack,
        phase: "replanning",
        currentCard: progress.currentCard,
        cardPlanRework: 1,
        reworkFeedback: formatImplementerBlock(report),
      };
      options.onProgress?.({ type: "phase-change", phase: "replanning" });
      persistRunState(runDir, state);
      return runStack({ ...options, resume: state, approveSpec: false });
    }
    if (outcome.kind === "failed") {
      return finish(outcome.interrupted ? "interrupted" : "failed", outcome.error);
    }
    if (options.signal?.aborted) return finish("interrupted", "run interrupted");

    writeCardDiffArtifact(
      runDir,
      progress.currentCard,
      card,
      outcome.result,
      outcome.gate,
      outcome.diff,
    );
    try {
      assertStackDocumentsUnchanged(state);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    const completedProgress = cardProgress();
    state.stack = {
      ...state.stack,
      phase: "verifying",
      currentCard: completedProgress.currentCard,
      cardRework: completedProgress.cardRework,
      cardPlanRework: completedProgress.cardPlanRework,
      cardEscalated: completedProgress.cardEscalated,
      escalationFeedback: completedProgress.escalationFeedback,
      verifiedPlanHash: completedProgress.verifiedPlanHash,
      gateAttempt: completedProgress.gateAttempt,
      preCardFingerprint: completedProgress.preCardFingerprint,
      preCardBaseline: completedProgress.preCardBaseline,
      reworkFeedback: completedProgress.reworkFeedback,
      gateFeedback: completedProgress.gateFeedback,
    };
    options.onProgress?.({ type: "phase-change", phase: "verifying" });
    persistRunState(runDir, state);
    return runStack({ ...options, resume: state, approveSpec: false });
  }

  if (state.stack?.phase === "replanning") {
    let spec: { text: string; hash: string };
    let checkedPlan: { plan: StackPlan; markdown: string; hash: string };
    let progress: { currentCard: number; cardPlanRework: number; reworkFeedback?: string };
    try {
      spec = readApprovedSpec(state);
      checkedPlan = readCheckedPlan(state);
      progress = replanProgress();
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    const card = checkedPlan.plan.cards[progress.currentCard];
    if (!card) return finish("failed", "stack checkpoint currentCard is outside the accepted PLAN");

    const planStep: PipelineStepDef = {
      id: `card-plan-${card.id}`,
      agent: options.agents.planner,
      task: buildStackCardPlanPrompt(
        state.task,
        spec.text,
        checkedPlan.markdown,
        card,
        progress.currentCard,
        progress.reworkFeedback ?? "",
      ),
      permissions: stackPermissions("planner"),
    };
    let plannerIndex = state.steps.findIndex((item) => item.stepId === planStep.id);
    let plannerResult = plannerIndex === -1 ? undefined : state.steps[plannerIndex];
    if (plannerResult?.status !== "succeeded") {
      const outcome = await executeStackStep(options, state, runDir, planStep, "planner");
      if (outcome.kind === "error") return finish("failed", outcome.error);
      plannerIndex = outcome.index;
      plannerResult = outcome.result;
      if (plannerResult.status !== "succeeded") {
        return finish(
          options.signal?.aborted ? "interrupted" : "failed",
          plannerResult.error ?? "card planner failed",
        );
      }
    }

    let revised: StackPlan;
    try {
      const parsed = parseCardPlanResponse(plannerResult.text);
      if (parsed.kind === "spec") {
        return finish("blocked", `card planner reported a SPEC conflict\n\n${parsed.reason}`);
      }
      revised = parsed.plan;
    } catch (error) {
      plannerResult.status = "failed";
      plannerResult.error = `card planner returned invalid plan: ${error instanceof Error ? error.message : String(error)}`;
      writeStepArtifact(runDir, plannerIndex, planStep, plannerResult);
      return finish("failed", plannerResult.error);
    }

    try {
      assertSingleCardRevision(checkedPlan.plan, revised, progress.currentCard);
      revised = mergeSingleCardRevision(checkedPlan.plan, revised, progress.currentCard);
    } catch (error) {
      return finish(
        "blocked",
        `card plan rework rejected: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // Scope is checked only on the merged revised card (D9): a legacy neighbour
    // mechanical card without files must not block a valid replanning.
    try {
      assertMechanicalScope({
        goal: revised.goal,
        cards: [revised.cards[progress.currentCard]],
      });
    } catch (error) {
      if (error instanceof PlanScopeError) {
        return finish("blocked", error.message);
      }
      throw error;
    }
    try {
      assertMechanicalAgents(revised, options.agents, options.modelExplicit === true);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }

    const revisedMarkdown = renderStackPlanMarkdown(revised);
    const reviewStep: PipelineStepDef = {
      id: `card-plan-review-${card.id}`,
      agent: options.agents.reviewer,
      task: buildStackCardReviewPrompt(
        spec.text,
        revisedMarkdown,
        revised.cards[progress.currentCard],
        progress.currentCard,
        progress.reworkFeedback ?? "",
      ),
      permissions: stackPermissions("reviewer"),
    };
    let reviewIndex = state.steps.findIndex((item) => item.stepId === reviewStep.id);
    let reviewResult = reviewIndex === -1 ? undefined : state.steps[reviewIndex];
    let verdict = reviewResult?.status === "succeeded" ? reviewResult.verdict : undefined;
    if (!verdict) {
      if (reviewResult?.status !== "succeeded") {
        const outcome = await executeStackStep(options, state, runDir, reviewStep, "reviewer");
        if (outcome.kind === "error") return finish("failed", outcome.error);
        reviewIndex = outcome.index;
        reviewResult = outcome.result;
        if (reviewResult.status !== "succeeded") {
          return finish(
            options.signal?.aborted ? "interrupted" : "failed",
            reviewResult.error ?? "card plan reviewer failed",
          );
        }
      }
      try {
        verdict = parseVerdict(reviewResult.text);
      } catch (error) {
        reviewResult.status = "failed";
        reviewResult.error = `card plan reviewer returned invalid verdict: ${
          error instanceof Error ? error.message : String(error)
        }`;
        writeStepArtifact(runDir, reviewIndex, reviewStep, reviewResult);
        return finish("failed", reviewResult.error);
      }
    } else {
      verdict = normalizeLegacyVerdict(verdict);
    }

    if (reviewResult === undefined) throw new Error("card plan reviewer produced no result");
    reviewResult.verdict = verdict;
    writeStepArtifact(runDir, reviewIndex, reviewStep, reviewResult);
    const revisedHash = hashBytes(Buffer.from(revisedMarkdown, "utf-8"));
    writeCardPlanReviewArtifact(runDir, card.id, reviewResult, verdict, revisedHash);
    persistRunState(runDir, state);

    if (verdict.verdict !== "pass") {
      return finish("blocked", `card plan rework limit reached\n\n${formatVerdict(verdict)}`);
    }

    const planHash = writePlanFiles(state.workDir, revised);
    state.plan = planSteps(revised, options.agents);
    state.stack = {
      ...state.stack,
      phase: "implementing",
      plan: { path: STACK_PLAN_PATH, hash: planHash },
      currentCard: progress.currentCard,
      cardRework: 0,
      cardPlanRework: 1,
      cardEscalated: false,
      verifiedPlanHash: undefined,
      gateAttempt: 0,
      preCardFingerprint: stackFingerprint(state.workDir),
      preCardBaseline: state.stack.preCardBaseline,
      reworkFeedback: undefined,
      escalationFeedback: undefined,
      gateFeedback: undefined,
    };
    options.onProgress?.({ type: "phase-change", phase: "implementing" });
    persistRunState(runDir, state);
    return runStack({ ...options, resume: state, approveSpec: false });
  }

  if (state.stack?.phase === "verifying") {
    let spec: { text: string; hash: string };
    let checkedPlan: { plan: StackPlan; markdown: string; hash: string };
    let progress: StackCardProgress;
    try {
      spec = readApprovedSpec(state);
      checkedPlan = readCheckedPlan(state);
      progress = cardProgress();
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    const card = checkedPlan.plan.cards[progress.currentCard];
    const implement = state.steps.find((step) => step.stepId === `implement-${card?.id}`);
    if (!card || !implement || implement.status !== "succeeded" || !implement.gate) {
      return finish("failed", "stack verification has no successful implementation gate evidence");
    }

    const diff = collectStackDiff(state.workDir);
    const diffArtifact = writeCardDiffArtifact(
      runDir,
      progress.currentCard,
      card,
      implement,
      implement.gate,
      diff,
    );

    const verifySettings = options.fanout?.verify;
    const verifyN = verifySettings?.n ?? 1;
    const activeManifest = state.stack.fanout;
    if (activeManifest === undefined && verifyN <= 1) {
      const hasSummary = (state.stack.lastFanout ?? []).some(
        (summary) => summary.phase === "verifying" && summary.card === card.id,
      );
      if (hasSummary) {
        throw new FanoutInputError(
          "invalid_input",
          `cannot resume a completed fan-out verifying phase for card ${card.id} with n=1; start a new stack run`,
        );
      }
    }
    if (activeManifest !== undefined || verifyN > 1) {
      const fanoutOutcome = await runFanoutPhase(
        options,
        state,
        runDir,
        {
          phase: "verifying",
          settings: verifySettings,
          card,
          cardIndex: progress.currentCard,
          gate: implement.gate,
          diff,
          diffArtifact,
        },
        finish,
      );
      if (fanoutOutcome.kind === "return") return fanoutOutcome.result;
      return runStack({ ...options, resume: state, approveSpec: false });
    }

    const step: PipelineStepDef = {
      id: `verify-${card.id}`,
      agent: options.agents.verifier,
      task: buildStackVerifierPrompt(
        spec.text,
        checkedPlan.markdown,
        card,
        progress.currentCard,
        diff,
        implement.gate,
      ),
      permissions: stackPermissions("verifier"),
    };
    const existingIndex = state.steps.findIndex((item) => item.stepId === step.id);
    let index = existingIndex;
    let result = existingIndex === -1 ? undefined : state.steps[existingIndex];
    const staleReworkVerdict =
      result?.status === "succeeded" &&
      result.verdict !== undefined &&
      ((result.attempt ?? 1) !== progress.cardRework + 1 ||
        progress.verifiedPlanHash !== state.stack.plan.hash);
    if (result?.status !== "succeeded" || staleReworkVerdict) {
      const outcome = await executeStackStep(options, state, runDir, step, "verifier");
      if (outcome.kind === "error") return finish("failed", outcome.error);
      index = outcome.index;
      result = outcome.result;
      if (result.status !== "succeeded") {
        return finish(options.signal?.aborted ? "interrupted" : "failed", result.error ?? "verifier failed");
      }
    }

    let verdict = result.verdict;
    if (!verdict) {
      try {
        verdict = parseVerdict(result.text);
      } catch (error) {
        result.status = "failed";
        result.error = `verifier returned invalid verdict: ${error instanceof Error ? error.message : String(error)}`;
        writeStepArtifact(runDir, index, step, result);
        return finish("failed", result.error);
      }
    } else {
      verdict = normalizeLegacyVerdict(verdict);
    }
    try {
      assertStackDocumentsUnchanged(state);
    } catch (error) {
      result.status = "failed";
      result.error = error instanceof Error ? error.message : String(error);
      writeStepArtifact(runDir, index, step, result);
      return finish("failed", result.error);
    }

    if (options.signal?.aborted) {
      result.status = "failed";
      result.error = "run interrupted";
      writeStepArtifact(runDir, index, step, result);
      return finish("interrupted", "run interrupted");
    }

    result.verdict = verdict;
    updateCardProgress({ verifiedPlanHash: state.stack.plan.hash });
    writeStepArtifact(runDir, index, step, result);
    writeCardVerificationArtifact(runDir, progress.currentCard, card, result, verdict, implement.gate, diffArtifact);
    persistRunState(runDir, state);

    if (verdict.verdict === "blocked") return finish("blocked", formatVerdict(verdict));
    if (verdict.verdict === "changes_requested") {
      if (verdict.defect === "spec" || verdict.defect === "environment") {
        return finish(
          "blocked",
          `card verify defect: ${verdict.defect}\n\n${formatVerdict(verdict)}`,
        );
      }
      if (verdict.defect === "plan") {
        if (progress.cardPlanRework >= 1) {
          return finish("blocked", `card plan rework limit reached\n\n${formatVerdict(verdict)}`);
        }
        state.stack = {
          ...state.stack,
          phase: "replanning",
          currentCard: progress.currentCard,
          cardPlanRework: 1,
          reworkFeedback: formatVerdict(verdict),
        };
        options.onProgress?.({ type: "phase-change", phase: "replanning" });
        persistRunState(runDir, state);
        return runStack({ ...options, resume: state, approveSpec: false });
      }
      if (progress.cardRework === 1) {
        return finish("blocked", `card rework limit reached\n\n${formatVerdict(verdict)}`);
      }
      writeStepArtifact(runDir, index, step, result, `-attempt-${result.attempt ?? 1}`);
      state.stack = {
        ...state.stack,
        phase: "implementing",
        cardRework: 1,
        cardPlanRework: progress.cardPlanRework,
        verifiedPlanHash: undefined,
        gateAttempt: 0,
        preCardFingerprint: stackFingerprint(state.workDir),
        preCardBaseline: progress.preCardBaseline,
        reworkFeedback: formatVerdict(verdict),
        escalationFeedback: undefined,
        gateFeedback: undefined,
      };
      if (state.plan !== undefined) {
        state.plan[progress.currentCard] = {
          ...state.plan[progress.currentCard],
          agent: options.agents.implementer,
        };
      }
      options.onProgress?.({ type: "phase-change", phase: "implementing" });
      persistRunState(runDir, state);
      return runStack({ ...options, resume: state, approveSpec: false });
    }

    const lastCard = progress.currentCard === checkedPlan.plan.cards.length - 1;
    const nextBaseline = cardChangeBaseline(state.workDir);
    state.stack = {
      ...state.stack,
      phase: lastCard ? "closing" : "implementing",
      currentCard: lastCard ? progress.currentCard : progress.currentCard + 1,
      cardRework: 0,
      cardPlanRework: 0,
      cardEscalated: false,
      verifiedPlanHash: undefined,
      gateAttempt: 0,
      preCardFingerprint: nextBaseline.preCardFingerprint,
      preCardBaseline: nextBaseline.preCardBaseline,
      reworkFeedback: undefined,
      escalationFeedback: undefined,
      gateFeedback: undefined,
      ...(lastCard ? { closedAt: undefined } : {}),
    };
    options.onProgress?.({ type: "phase-change", phase: lastCard ? "closing" : "implementing" });
    persistRunState(runDir, state);
    return runStack({ ...options, resume: state, approveSpec: false });
  }

  if (state.stack?.phase === "closing") {
    let spec: { text: string; hash: string };
    let checkedPlan: { plan: StackPlan; markdown: string; hash: string };
    try {
      assertStackDocumentsUnchanged(state);
      spec = readApprovedSpec(state);
      checkedPlan = readCheckedPlan(state);
      cardProgress();
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    if (state.stack.closedAt) return finish("succeeded");

    const progress = cardProgress();
    const step: PipelineStepDef = {
      id: "close",
      agent: options.agents.implementer,
      task: buildStackClosePrompt(
        state.task,
        spec.text,
        checkedPlan.markdown,
        acceptedCardsEvidence(state, checkedPlan.plan),
        collectStackDiff(state.workDir),
      ),
      permissions: stackPermissions("implementer"),
      gate: true,
    };
    const outcome = await runChangeStep(step, progress.gateFeedback ?? "");
    if (outcome.kind === "preflight") {
      // Unreachable: close steps never get preflight. Fail closed if that changes.
      return finish("failed", formatPreflightFeedback(outcome.missing, checks));
    }
    if (outcome.kind === "blocked") {
      return finish("blocked", formatImplementerBlock(outcome.report));
    }
    if (outcome.kind === "failed") {
      return finish(outcome.interrupted ? "interrupted" : "failed", outcome.error);
    }
    if (options.signal?.aborted) return finish("interrupted", "run interrupted");
    try {
      assertStackDocumentsUnchanged(state);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    writeCloseReport(runDir, state, checkedPlan.plan, outcome.result, outcome.diff);
    state.stack = { ...state.stack, closedAt: new Date().toISOString() };
    persistRunState(runDir, state);
    return finish("succeeded");
  }

  if (state.stack?.phase !== "discover") {
    throw new Error("unsupported stack checkpoint phase");
  }
  if (options.signal?.aborted) return finish("interrupted", "run interrupted");

  const step: PipelineStepDef = {
    ...discoverStep(options.agents.architect),
    task: buildArchitectPrompt(state.task),
  };
  const outcome = await executeStackStep(options, state, runDir, step, "architect");
  if (outcome.kind === "error") return finish("failed", outcome.error);
  const { index, result } = outcome;
  if (result.status !== "succeeded") {
    return finish(options.signal?.aborted ? "interrupted" : "failed", result.error ?? "architect failed");
  }

  let draft: ArchitectDraft;
  try {
    draft = parseArchitectDraft(result.text);
  } catch (error) {
    result.status = "failed";
    result.error = `architect returned invalid SPEC draft: ${error instanceof Error ? error.message : String(error)}`;
    writeStepArtifact(runDir, index, step, result);
    return finish("failed", result.error);
  }

  writeAtomic(path.join(state.workDir, STACK_SPEC_PATH), draft.specMarkdown);
  state.stack = {
    ...state.stack,
    phase: "awaiting_spec",
    spec: { path: STACK_SPEC_PATH, hash: hashBytes(Buffer.from(draft.specMarkdown, "utf-8")) },
    questions: draft.questions,
  };
  writeStepArtifact(runDir, index, step, result);
  options.onProgress?.({ type: "phase-change", phase: "awaiting_spec" });
  return finish("waiting");
}
