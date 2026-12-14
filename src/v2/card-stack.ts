import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { TaskFlow } from "./board.ts";
import {
  approveSpec,
  CardCheckpointError,
  CardConflictError,
  cardDirFor,
  completeUsage,
  readCard,
  reserveUsage,
  updateCard,
  type CardCheckpoint,
  type CardPhase,
  type CardSnapshot,
  type CardUsage,
} from "./card-checkpoint.ts";
import { formatImplementerBlock, parseImplementerBlock } from "./block.ts";
import { isStepCostKnown } from "./pricing.ts";
import { applyBaseline, runGate } from "./gate.ts";
import { formatGateFeedback } from "./pipeline.ts";
import {
  confirmedExecutables,
  resolveCheckPreflight,
  type PreflightMissing,
} from "./preflight.ts";
import { stackPermissions, type StackAgents } from "./roles.ts";
import {
  buildArchitectPrompt,
  buildStackCardPlanPrompt,
  buildStackCardReviewPrompt,
  buildStackClosePrompt,
  buildStackImplementPrompt,
  buildStackPlannerPrompt,
  buildStackReviewerPrompt,
  buildStackVerifierPrompt,
  assertSingleCardRevision,
  mergeSingleCardRevision,
  parseArchitectDraft,
  parseCardPlanResponse,
} from "./stack.ts";
import {
  assertMechanicalAgents,
  cardAgent,
  cardKind,
  collectStackChangedPaths,
  collectStackDiff,
  formatGateEvidence,
  resolveImplementerModel,
  scopeViolationGate,
  scopeViolations,
  stackFingerprint,
  writeCardDiffArtifact,
  writeCardVerificationArtifact,
} from "./stack-card.ts";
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
} from "./stack-plan.ts";
import type { AgentBudget, AgentUsage } from "./registry.ts";
import type { Executor, CheckCommand, GateResult, PipelineStepDef, StepExecution } from "./types.ts";
import { formatVerdict, parseVerdict, type Verdict } from "./verdict.ts";

/**
 * Phase 2b executor for `flow=stack|stack_strict` cards. It runs discover,
 * approval, planning, plan review, implementing, verifying and closing; it
 * never touches the board, and the external commit/merge/accept belongs to
 * team. Every paid session is preceded by a durable `card.json` and each
 * session appends to the ledger.
 */
export interface CardStackTask {
  id: string;
  flow: TaskFlow;
  attempt: number;
  title: string;
  goal: string;
  /** Board card assignee; affects only the implementer session (Q5). */
  assignee?: string;
  /** Board card model override; affects only the implementer session (Q5). */
  model?: string;
}

export interface CardStackOptions {
  projectDir: string;
  task: CardStackTask;
  stackRun: string;
  runId: string;
  workDir: string;
  cardDir: string;
  agents: StackAgents;
  executor: Executor;
  /** The single per-step model resolver; the usage bookkeeping model comes from it. */
  modelFor: (step: PipelineStepDef) => string;
  /** Base run model when the card has no override. */
  runModel?: string;
  modelExplicit?: boolean;
  /** Per-agent budget from the run registry; the caller's gate clamps it. */
  budgetFor?: (agent: string) => AgentBudget | undefined;
  /** Per-agent spend state the caller's `beforeSession` gate reads. */
  agentUsage?: Readonly<Record<string, AgentUsage>>;
  /** Live agent models by id; the same source the team preflight validates. */
  agentModels?: Readonly<Record<string, string | undefined>>;
  /** Board card assignee/model overrides; Q5 applies them to the implementer. */
  assignee?: string;
  model?: string;
  checks?: CheckCommand[];
  baseline?: boolean;
  checkTimeoutMs?: number;
  /** Gate attempts per implementer/closing step. */
  maxAttempts?: number;
  /** Test seam for the emergency transition cap. */
  maxPhaseTransitions?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * Safe-boundary cancel (SPEC §3.5.6): the runner reads the board and returns
   * true when the card was cancelled. The stack itself never opens the board.
   */
  isCancelled?: () => boolean;
  onProgress?: (event: CardStackProgress) => void;
  /** Called after a session's usage entry is completed durably. */
  onUsageRecorded?: (card: CardCheckpoint) => void;
  /**
   * Pre-session budget gate (SPEC §1.4 п.4). Runs before the pending
   * reservation and before `executor.run`; a denial leaves no ledger entry and
   * no session. Required when `maxCost` is set.
   */
  beforeSession?: (input: {
    role: string;
    agent: string;
    model: string;
    usageKey: string;
  }) => { ok: boolean; reason?: string };
  /** Phase 2b guard: any cap is refused before a session until 2c. */
  maxCost?: number;
}

export type CardStackResultStatus =
  | "awaiting_spec"
  | "blocked"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "succeeded";

export interface CardStackClosingEvidence {
  gate: GateResult;
  sessionID: string;
  agent: string;
  model: string;
}

export interface CardStackResult {
  status: CardStackResultStatus;
  /** Absent only when no checkpoint could be read. */
  card: CardCheckpoint | undefined;
  error?: string;
  /** Closing evidence for the external submit/finalizer; never written to card.json. */
  closing?: CardStackClosingEvidence;
  /**
   * Sum of known complete usage entries added by this invocation; the prior
   * ledger is not duplicated here. Unknown entries are excluded.
   */
  cost?: number;
  /** True only when the card's whole observed ledger is known. */
  costKnown: boolean;
}

export type CardStackProgress =
  | { type: "discover-start"; attempt: number }
  | { type: "discover-end"; result: StepExecution }
  | { type: "phase-change"; phase: CardPhase };

const DISCOVER_ARTIFACT = /^discover-attempt-(\d+)\.md$/;
const PLAN_ARTIFACT = /^plan-attempt-(\d+)\.md$/;
const PLAN_REVIEW_ARTIFACT = /^plan-review-attempt-(\d+)\.md$/;
const RESUMABLE_STATUSES = new Set(["blocked", "failed", "interrupted"]);
const CARD_STACK_FLOWS: readonly TaskFlow[] = ["stack", "stack_strict"];
/** Emergency absolute cap; the normal budget is computed per accepted plan. */
export const MAX_PHASE_TRANSITIONS = 128;
/**
 * Step ids a `stepModels` override can statically address on the stack path.
 * `implement-<id>`/`verify-<id>` depend on the accepted plan, so they are
 * rejected as unknown keys before claim.
 */
export const STACK_STEP_MODELS_IDS = ["discover", "plan", "plan-review", "close"] as const;
/** Below the accepted plan the run can only discover/plan/review. */
const MIN_PHASE_TRANSITIONS = 16;

/**
 * N1: one transition covers an advance plus a session/gate step. The per-card
 * allowance leaves room for implement, verify, one rework and one plan rework.
 */
export function phaseTransitionBudget(cardCount: number): number {
  const count =
    Number.isFinite(cardCount) && cardCount > 0 ? Math.floor(cardCount) : 0;
  return Math.min(MAX_PHASE_TRANSITIONS, Math.max(MIN_PHASE_TRANSITIONS, 8 * count + 8));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hashBytes(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, "utf-8");
  fs.renameSync(tmp, file);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Unknown ≠ 0: a ledger is known only when every entry is complete and known. */
function ledgerKnown(usage: ReadonlyArray<CardUsage>): boolean {
  return usage.every((entry) => entry.state === "complete" && entry.costKnown === true);
}

/** Sum of known complete entries added since `initialUsageCount`. */
function newKnownCost(usage: ReadonlyArray<CardUsage>, initialUsageCount: number): number {
  let cost = 0;
  for (const entry of usage.slice(initialUsageCount)) {
    if (entry.state === "complete" && entry.costKnown === true) cost += entry.cost ?? 0;
  }
  return cost;
}

function result(
  status: CardStackResultStatus,
  card: CardCheckpoint | undefined,
  error?: string,
  closing?: CardStackClosingEvidence,
): CardStackResult {
  const base: CardStackResult = {
    status,
    card,
    cost: 0,
    costKnown: card !== undefined && ledgerKnown(card.usage),
  };
  if (error !== undefined) base.error = error;
  if (closing !== undefined) base.closing = closing;
  return base;
}

/** Attach the cost of new entries after `dispatch`; knownness is already ledger-wide. */
function withInvocationCost(
  outcome: CardStackResult,
  initialUsageCount: number,
): CardStackResult {
  if (outcome.card !== undefined) {
    outcome.cost = newKnownCost(outcome.card.usage, initialUsageCount);
  }
  return outcome;
}

function blocked(card: CardCheckpoint | undefined, message: string): CardStackResult {
  return result("blocked", card, `invalid_checkpoint: ${message}`);
}

/**
 * Runs the SPEC/PLAN guard before a paid session and turns a mismatch into a
 * durable blocked card. The caller returns the result immediately, so no
 * session starts after drift.
 */
function guardCardDocuments(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): CardStackResult | undefined {
  try {
    assertCardDocumentsUnchanged(snapshot.card, options.cardDir);
    return undefined;
  } catch (error) {
    if (!(error instanceof CardCheckpointError)) throw error;
    const stopped = persist(options, snapshot, { ...snapshot.card, status: "blocked" });
    return blocked(stopped.card, error.message);
  }
}

/**
 * Cancellation boundary: runs before every implementer/verifier/closing session.
 * The board is the source of truth (the CLI may have cancelled the task and is
 * about to tombstone the card), so a board-cancelled or aborted run never opens
 * a paid session. The card is re-read so a tombstone written by the CLI is
 * reported even when the caller's snapshot is stale.
 */
function assertNotCancelled(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): CardStackResult | undefined {
  let latest = snapshot;
  try {
    latest = readCard(options.projectDir, options.stackRun, options.task.id) ?? snapshot;
  } catch {
    // An unreadable checkpoint is not a cancel; the phase guard reports it.
  }
  if (options.isCancelled?.() === true || latest.card.status === "cancelled") {
    return result("cancelled", latest.card);
  }
  if (options.signal?.aborted) {
    const stopped = persist(options, latest, { ...latest.card, status: "interrupted" });
    return result("interrupted", stopped.card, "run interrupted");
  }
  return undefined;
}

interface DiscoverArtifact {
  number: number;
  file: string;
}

function listDiscoverArtifacts(cardDir: string): DiscoverArtifact[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cardDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const artifacts: DiscoverArtifact[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = DISCOVER_ARTIFACT.exec(entry.name);
    if (match === null) continue;
    artifacts.push({
      number: Number(match[1]),
      file: path.join(cardDir, entry.name),
    });
  }
  return artifacts.sort((left, right) => left.number - right.number);
}

function specFile(cardDir: string): string {
  return path.join(cardDir, "SPEC.md");
}

function questionsFile(cardDir: string): string {
  return path.join(cardDir, "questions.md");
}

function readSpecBytes(cardDir: string): Buffer | undefined {
  try {
    return fs.readFileSync(specFile(cardDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function writeQuestions(cardDir: string, questions: string[]): void {
  const lines =
    questions.length === 0
      ? ["# Discover questions", "", "No open questions."]
      : ["# Discover questions", "", ...questions.map((question) => `- ${question}`)];
  writeAtomic(questionsFile(cardDir), `${lines.join("\n")}\n`);
}

function artifactName(number: number): string {
  return `discover-attempt-${number}.md`;
}

function artifactMarkdown(number: number, result: StepExecution): string {
  return [
    `# Discover attempt ${number}`,
    "",
    `- Agent: \`${result.agent}\``,
    `- Model: \`${result.model ?? "unknown"}\``,
    `- Session: \`${result.sessionID || "none"}\``,
    `- Status: **${result.status}**`,
    result.error ? `- Error: ${result.error}` : undefined,
    "",
    "## Output",
    "",
    result.text || "(empty)",
    "",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function nextArtifactNumber(cardDir: string, pattern: RegExp): number {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cardDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 1;
    throw error;
  }
  let max = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = pattern.exec(entry.name);
    if (match !== null) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function stepArtifactMarkdown(
  role: string,
  number: number,
  result: StepExecution,
  extra: string[] = [],
): string {
  return [
    `# ${role} attempt ${number}`,
    "",
    `- Agent: \`${result.agent}\``,
    `- Model: \`${result.model ?? "unknown"}\``,
    `- Session: \`${result.sessionID || "none"}\``,
    `- Status: **${result.status}**`,
    result.error ? `- Error: ${result.error}` : undefined,
    ...extra,
    "",
    "## Output",
    "",
    result.text || "(empty)",
    "",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

/** Durable feedback for a pending planner retry; survives resume. */
function planFeedbackOf(card: CardCheckpoint): string | undefined {
  const value = card.planFeedback;
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

type SpecRead =
  | { ok: true; text: string; hash: string }
  | { ok: false; message: string };

/** The approved SPEC bytes are the contract: both hashes must match them. */
function readApprovedSpec(cardDir: string, card: CardCheckpoint): SpecRead {
  if (card.spec === undefined || card.approval === undefined) {
    return { ok: false, message: "approved SPEC is missing from the checkpoint" };
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(specFile(cardDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, message: "approved SPEC.md is missing" };
    }
    throw error;
  }
  const hash = hashBytes(bytes);
  if (card.spec.hash !== hash || card.approval.hash !== hash) {
    return {
      ok: false,
      message: "SPEC.md changed after approval; restore it or reset the stack",
    };
  }
  return { ok: true, text: bytes.toString("utf-8"), hash };
}

type PlanPairRead =
  | { kind: "absent" }
  | { kind: "valid"; plan: StackPlan; markdown: string; hash: string }
  | { kind: "error"; message: string };

/** Reads PLAN.md + plan.json and verifies that they describe the same plan. */
function readPlanPair(cardDir: string): PlanPairRead {
  const markdownFile = path.join(cardDir, STACK_PLAN_PATH);
  const jsonFile = path.join(cardDir, STACK_PLAN_JSON_PATH);
  const markdownExists = fs.existsSync(markdownFile);
  const jsonExists = fs.existsSync(jsonFile);
  if (!markdownExists && !jsonExists) return { kind: "absent" };
  if (!markdownExists || !jsonExists) {
    return {
      kind: "error",
      message: `${STACK_PLAN_PATH}/${STACK_PLAN_JSON_PATH} is incomplete; restore or reset the plan files`,
    };
  }

  let plan: StackPlan;
  try {
    plan = validateStackPlan(JSON.parse(fs.readFileSync(jsonFile, "utf-8")));
  } catch (error) {
    return {
      kind: "error",
      message: `${STACK_PLAN_JSON_PATH} is invalid: ${errorMessage(error)}`,
    };
  }
  const markdown = fs.readFileSync(markdownFile, "utf-8");
  if (markdown !== renderStackPlanMarkdown(plan)) {
    return {
      kind: "error",
      message: `${STACK_PLAN_PATH} does not match ${STACK_PLAN_JSON_PATH}; restore the runner-owned plan files`,
    };
  }
  return { kind: "valid", plan, markdown, hash: hashBytes(Buffer.from(markdown, "utf-8")) };
}

/**
 * SPEC §8.3: every implementer/verifier/closing session and the external
 * finalizer re-check the approved contract. SPEC is compared as exact bytes;
 * PLAN.md and plan.json must still render the same plan and match the card hash.
 * Mismatch is fail-closed: the caller blocks the card before spending a session.
 */
export function assertCardDocumentsUnchanged(card: CardCheckpoint, cardDir: string): void {
  if (card.spec === undefined || card.approval === undefined) {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      "approved SPEC is missing from the checkpoint",
    );
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(specFile(cardDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CardCheckpointError("invalid_checkpoint", "approved SPEC.md is missing");
    }
    throw error;
  }
  const specHash = hashBytes(bytes);
  if (card.spec.hash !== specHash || card.approval.hash !== specHash) {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      "SPEC.md changed after approval; restore it or reset the stack",
    );
  }

  if (card.plan === undefined) {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      "approved PLAN is missing from the checkpoint",
    );
  }
  const pair = readPlanPair(cardDir);
  if (pair.kind === "absent") {
    throw new CardCheckpointError("invalid_checkpoint", "approved PLAN.md is missing");
  }
  if (pair.kind === "error") {
    throw new CardCheckpointError("invalid_checkpoint", pair.message);
  }
  if (pair.hash !== card.plan.hash) {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      "PLAN.md changed after approval; restore it or reset the stack",
    );
  }
}

/** Reviewer input: the card's accepted plan hash must match the files on disk. */
function readAcceptedPlan(
  cardDir: string,
  card: CardCheckpoint,
): { ok: true; plan: StackPlan; markdown: string; hash: string } | { ok: false; message: string } {
  if (card.plan === undefined) {
    return { ok: false, message: "plan_review requires an accepted plan reference" };
  }
  const pair = readPlanPair(cardDir);
  if (pair.kind === "absent") {
    return { ok: false, message: `${STACK_PLAN_PATH} is missing for plan review` };
  }
  if (pair.kind === "error") return { ok: false, message: pair.message };
  if (pair.hash !== card.plan.hash) {
    return {
      ok: false,
      message: "PLAN.md hash changed after planning; restore it before review",
    };
  }
  return { ok: true, plan: pair.plan, markdown: pair.markdown, hash: pair.hash };
}

function writePlanFiles(cardDir: string, plan: StackPlan): { markdown: string; hash: string } {
  const markdown = renderStackPlanMarkdown(plan);
  // Each file is atomic; adoption of a partial pair fails closed.
  writeAtomic(path.join(cardDir, STACK_PLAN_JSON_PATH), serializeStackPlan(plan));
  writeAtomic(path.join(cardDir, STACK_PLAN_PATH), markdown);
  return { markdown, hash: hashBytes(Buffer.from(markdown, "utf-8")) };
}

function planRef(hash: string): { path: string; planJsonPath: string; hash: string } {
  return { path: STACK_PLAN_PATH, planJsonPath: STACK_PLAN_JSON_PATH, hash };
}

function validateOptions(options: CardStackOptions): string | undefined {
  if (!isNonEmpty(options.projectDir)) return "projectDir must be a non-empty string";
  if (!isNonEmpty(options.stackRun)) return "stackRun must be a non-empty string";
  if (!isNonEmpty(options.runId)) return "runId must be a non-empty string";
  if (!isNonEmpty(options.workDir)) return "workDir must be a non-empty string";
  if (!isNonEmpty(options.cardDir)) return "cardDir must be a non-empty string";
  if (!isRecord(options.task)) return "task must be an object";
  if (!isNonEmpty(options.task.id)) return "task.id must be a non-empty string";
  if (!CARD_STACK_FLOWS.includes(options.task.flow)) {
    return `task.flow must be one of ${CARD_STACK_FLOWS.join(", ")}`;
  }
  if (!Number.isInteger(options.task.attempt) || options.task.attempt < 1) {
    return "task.attempt must be a positive integer";
  }
  if (!isNonEmpty(options.task.title)) return "task.title must be a non-empty string";
  if (!isNonEmpty(options.task.goal)) return "task.goal must be a non-empty string";
  if (options.executor === undefined || typeof options.executor.run !== "function") {
    return "executor is required";
  }
  if (typeof options.modelFor !== "function") {
    return "modelFor is required";
  }
  if (options.agents === undefined || !isNonEmpty(options.agents.architect)) {
    return "agents.architect is required";
  }
  if (typeof options.timeoutMs !== "number" || !Number.isFinite(options.timeoutMs)) {
    return "timeoutMs must be a finite number";
  }
  return undefined;
}

function taskText(options: CardStackOptions): string {
  return `${options.task.title}\n\n${options.task.goal}`;
}

/** Executor failures become a failed execution; the ledger still records the attempt. */
async function execute(options: CardStackOptions, step: PipelineStepDef, index: number): Promise<StepExecution> {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    return await options.executor.run({
      step,
      prompt: step.task,
      runId: options.runId,
      index,
      workDir: options.workDir,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    return {
      stepId: step.id,
      agent: step.agent,
      sessionID: "",
      status: "failed",
      text: "",
      transcript: "",
      error: errorMessage(error),
      costKnown: false,
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      permissionDecisions: [],
    };
  }
}

/**
 * One caller hash, one lock section, one CAS write. `next` is derived from the
 * snapshot the caller read; `expectedFileHash` proves the file still matches it
 * inside the lock, so a second writer conflicts instead of overwriting.
 */
function persist(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  next: CardCheckpoint,
): CardSnapshot {
  const written = updateCard(
    options.projectDir,
    snapshot.card.stackRun,
    snapshot.card.taskId,
    () => next,
    { expectedFileHash: snapshot.fileHash },
  );
  if (written === undefined) {
    throw new CardCheckpointError("invalid_checkpoint", "card update did not write");
  }
  return written;
}

/** Retry normalizes a resumable phase back to running before any session. */
function normalizeResumable(options: CardStackOptions, snapshot: CardSnapshot): CardSnapshot {
  if (!RESUMABLE_STATUSES.has(snapshot.card.status)) return snapshot;
  const normalized = persist(options, snapshot, { ...snapshot.card, status: "running" });
  options.onProgress?.({ type: "phase-change", phase: normalized.card.phase });
  return normalized;
}

/** Model recorded on the pending entry before the session reports its actual model. */
function reserveModel(options: CardStackOptions, step: PipelineStepDef): string {
  return options.modelFor(step);
}

function failedExecution(step: PipelineStepDef, message: string): StepExecution {
  const now = new Date().toISOString();
  return {
    stepId: step.id,
    agent: step.agent,
    sessionID: "",
    status: "failed",
    text: "",
    transcript: "",
    error: message,
    costKnown: false,
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    permissionDecisions: [],
  };
}

type ReserveOutcome =
  | { kind: "reserved"; snapshot: CardSnapshot; usageKey: string }
  | { kind: "stopped"; result: CardStackResult };

/**
 * Persist the pending entry under the card lock before any paid call. A cancel
 * that committed first wins; a concurrent writer costs one re-read. The lock is
 * released before the session starts.
 */
function reserveSession(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  step: PipelineStepDef,
  role: string,
): ReserveOutcome {
  let expectedFileHash = snapshot.fileHash;
  for (let attempt = 1; ; attempt++) {
    let usageKey: string | undefined;
    let cancelled = false;
    try {
      const written = updateCard(
        options.projectDir,
        options.stackRun,
        options.task.id,
        (card) => {
          if (card.status === "cancelled") {
            cancelled = true;
            return undefined;
          }
          const reserved = reserveUsage(card, {
            role,
            agent: step.agent,
            model: reserveModel(options, step),
            attempt: card.attempt,
            phase: card.phase,
          });
          usageKey = reserved.usageKey;
          return reserved.card;
        },
        { expectedFileHash },
      );
      if (cancelled) {
        const latest =
          readCard(options.projectDir, options.stackRun, options.task.id) ?? snapshot;
        return { kind: "stopped", result: result("cancelled", latest.card) };
      }
      if (written === undefined || usageKey === undefined) {
        throw new CardCheckpointError(
          "invalid_checkpoint",
          "usage reservation did not write",
        );
      }
      return { kind: "reserved", snapshot: written, usageKey };
    } catch (error) {
      if (!(error instanceof CardConflictError) || attempt >= 2) throw error;
      const current = readCard(options.projectDir, options.stackRun, options.task.id);
      if (current === undefined) throw error;
      if (current.card.status === "cancelled") {
        return { kind: "stopped", result: result("cancelled", current.card) };
      }
      expectedFileHash = current.fileHash;
    }
  }
}

/**
 * Complete the same key after the session. A cancel during the session is
 * preserved: the re-read card is completed in place, never rewritten to
 * `running`. A key already complete for this session is an idempotent no-op;
 * an empty `sessionID` leaves the entry pending.
 */
function completeSession(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  usageKey: string,
  execution: StepExecution,
): CardSnapshot {
  if (!isNonEmpty(execution.sessionID)) return snapshot;
  const sessionId = execution.sessionID;
  const costKnown = isStepCostKnown(execution);
  let expectedFileHash = snapshot.fileHash;

  for (let attempt = 1; ; attempt++) {
    try {
      const written = updateCard(
        options.projectDir,
        options.stackRun,
        options.task.id,
        (card) => {
          const entry = card.usage.find((item) => item.usageKey === usageKey);
          if (entry === undefined) {
            throw new CardCheckpointError(
              "invalid_input",
              `usageKey ${usageKey} is not reserved on this card`,
            );
          }
          if (entry.state === "complete") {
            if (entry.sessionId === sessionId) return undefined;
            throw new CardCheckpointError(
              "invalid_checkpoint",
              `usageKey ${usageKey} is already complete for another session`,
            );
          }
          return completeUsage(card, usageKey, {
            sessionId,
            cost: execution.cost,
            costKnown,
          });
        },
        { expectedFileHash },
      );
      const latest =
        written ?? readCard(options.projectDir, options.stackRun, options.task.id);
      if (latest === undefined) {
        throw new CardCheckpointError(
          "invalid_checkpoint",
          "usage completion lost the card",
        );
      }
      options.onUsageRecorded?.(latest.card);
      return latest;
    } catch (error) {
      if (!(error instanceof CardConflictError) || attempt >= 2) throw error;
      const current = readCard(options.projectDir, options.stackRun, options.task.id);
      if (current === undefined) throw error;
      expectedFileHash = current.fileHash;
    }
  }
}

type SessionOutcome =
  | { kind: "session"; execution: StepExecution; snapshot: CardSnapshot }
  | { kind: "stopped"; result: CardStackResult };

/**
 * The single paid-session path for every stack role: pre-session gate → pending
 * reservation → `executor.run` outside the lock → complete the same key.
 * A denial or a reserve failure never opens a session.
 */
async function sessionWithUsage(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  step: PipelineStepDef,
  index: number,
  role: string,
): Promise<SessionOutcome> {
  const cancelled = assertNotCancelled(options, snapshot);
  if (cancelled !== undefined) return { kind: "stopped", result: cancelled };

  const hook = options.beforeSession;
  if (hook !== undefined) {
    const usageKey = `${snapshot.card.stackRun}/${snapshot.card.taskId}/${snapshot.card.usage.length + 1}`;
    const decision = hook({
      role,
      agent: step.agent,
      model: reserveModel(options, step),
      usageKey,
    });
    if (!decision.ok) {
      const reason = decision.reason ?? "pre-session gate denied the session";
      return { kind: "session", execution: failedExecution(step, reason), snapshot };
    }
  }

  const reserved = reserveSession(options, snapshot, step, role);
  if (reserved.kind === "stopped") return reserved;

  const execution = await execute(options, step, index);
  const completed = completeSession(
    options,
    reserved.snapshot,
    reserved.usageKey,
    execution,
  );
  return { kind: "session", execution, snapshot: completed };
}

function architectStep(options: CardStackOptions): PipelineStepDef {
  return {
    id: "discover",
    agent: options.agents.architect,
    task: buildArchitectPrompt(taskText(options)),
    permissions: stackPermissions("architect"),
  };
}

/**
 * Adoption and fresh discover share the same tail: persist SPEC/questions, then
 * auto-approve stack-without-questions or park in awaiting_spec.
 */
function finalizeDiscover(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  specMarkdown: string,
  questions: string[],
): PhaseOutcome {
  const bytes = fs.readFileSync(specFile(options.cardDir));
  const hash = hashBytes(bytes);
  if (bytes.toString("utf-8") !== specMarkdown) {
    return blocked(
      snapshot.card,
      "SPEC.md does not match the parsed discover artifact; restore or reset the stack",
    );
  }

  const withSpec = persist(options, snapshot, {
    ...snapshot.card,
    spec: { path: "SPEC.md", hash },
    questions,
  });

  if (withSpec.card.flow === "stack" && questions.length === 0) {
    // Auto-approval continues in the same dispatch: planning is the next
    // phase, not a terminal result.
    const approved = approveSpec(withSpec, options.cardDir, "auto");
    options.onProgress?.({ type: "phase-change", phase: "planning" });
    return { advance: approved };
  }

  writeQuestions(options.cardDir, questions);
  const awaiting = persist(options, withSpec, {
    ...withSpec.card,
    phase: "awaiting_spec",
    status: "waiting",
  });
  options.onProgress?.({ type: "phase-change", phase: "awaiting_spec" });
  return result("awaiting_spec", awaiting.card);
}

function adoptDiscover(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  draft: { specMarkdown: string; questions: string[] },
): PhaseOutcome {
  const existing = readSpecBytes(options.cardDir);
  if (existing !== undefined) {
    if (existing.toString("utf-8") !== draft.specMarkdown) {
      return blocked(
        snapshot.card,
        "SPEC.md does not match the last discover artifact; restore or reset the stack",
      );
    }
  } else {
    writeAtomic(specFile(options.cardDir), draft.specMarkdown);
  }
  return finalizeDiscover(options, snapshot, draft.specMarkdown, draft.questions);
}

async function runDiscover(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): Promise<PhaseOutcome> {
  const normalized = normalizeResumable(options, snapshot);
  const card = normalized.card;
  if (card.approval !== undefined) {
    return blocked(card, "discover checkpoint already has a SPEC approval");
  }

  const artifacts = listDiscoverArtifacts(options.cardDir);
  const existingSpec = readSpecBytes(options.cardDir);

  if (artifacts.length > 0) {
    const latest = artifacts[artifacts.length - 1];
    let draft: { specMarkdown: string; questions: string[] };
    try {
      draft = parseArchitectDraft(fs.readFileSync(latest.file, "utf-8"));
    } catch (error) {
      return blocked(
        card,
        `discover artifact ${path.basename(latest.file)} is invalid: ${errorMessage(error)}`,
      );
    }
    return adoptDiscover(options, normalized, draft);
  }

  if (existingSpec !== undefined) {
    return blocked(card, "SPEC.md exists without a valid discover artifact");
  }
  if (fs.existsSync(questionsFile(options.cardDir))) {
    return blocked(card, "questions.md exists without a discover artifact");
  }

  const step = architectStep(options);
  const attempt = card.attempt;
  options.onProgress?.({ type: "discover-start", attempt });
  const session = await sessionWithUsage(
    options,
    normalized,
    step,
    normalized.card.usage.length,
    "architect",
  );
  if (session.kind === "stopped") return session.result;
  const execution = session.execution;
  const withUsage = session.snapshot;
  options.onProgress?.({ type: "discover-end", result: execution });

  if (options.signal?.aborted) {
    const interrupted = persist(options, withUsage, {
      ...withUsage.card,
      status: "interrupted",
    });
    return result("interrupted", interrupted.card, "run interrupted");
  }
  if (execution.status !== "succeeded") {
    const failed = persist(options, withUsage, {
      ...withUsage.card,
      status: "failed",
    });
    return result("failed", failed.card, execution.error ?? "discover session failed");
  }

  const number = artifacts.length + 1;
  const artifact = path.join(options.cardDir, artifactName(number));
  writeAtomic(artifact, artifactMarkdown(number, execution));

  let draft: { specMarkdown: string; questions: string[] };
  try {
    draft = parseArchitectDraft(execution.text);
  } catch (error) {
    const invalid = persist(options, withUsage, {
      ...withUsage.card,
      status: "blocked",
    });
    return blocked(invalid.card, `discover response is invalid: ${errorMessage(error)}`);
  }

  writeAtomic(specFile(options.cardDir), draft.specMarkdown);
  return finalizeDiscover(options, withUsage, draft.specMarkdown, draft.questions);
}

type PhaseOutcome = CardStackResult | { advance: CardSnapshot };

function isAdvance(outcome: PhaseOutcome): outcome is { advance: CardSnapshot } {
  return "advance" in outcome;
}

function runAwaitingSpec(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): PhaseOutcome {
  const card = snapshot.card;
  if (card.approval === undefined) {
    return result("awaiting_spec", card);
  }

  const spec = readApprovedSpec(options.cardDir, card);
  if (!spec.ok) {
    return blocked(card, spec.message);
  }

  const planning = persist(options, snapshot, {
    ...card,
    phase: "planning",
    status: "running",
  });
  options.onProgress?.({ type: "phase-change", phase: "planning" });
  return { advance: planning };
}

function plannerStep(options: CardStackOptions, task: string): PipelineStepDef {
  return {
    id: "plan",
    agent: options.agents.planner,
    task,
    permissions: stackPermissions("planner"),
  };
}

function reviewerStep(options: CardStackOptions, task: string): PipelineStepDef {
  return {
    id: "plan-review",
    agent: options.agents.reviewer,
    task,
    permissions: stackPermissions("reviewer"),
  };
}

async function runPlanning(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): Promise<PhaseOutcome> {
  const normalized = normalizeResumable(options, snapshot);
  let current = normalized;
  let card = current.card;

  const spec = readApprovedSpec(options.cardDir, card);
  if (!spec.ok) return blocked(card, spec.message);

  // Window between writing the plan files and the card: adopt without a session.
  // Pending rework feedback marks the on-disk plan as stale.
  if (planFeedbackOf(card) === undefined) {
    const existing = readPlanPair(options.cardDir);
    if (existing.kind === "valid") {
      const adopted = persist(options, current, {
        ...card,
        phase: "plan_review",
        status: "running",
        plan: planRef(existing.hash),
      });
      options.onProgress?.({ type: "phase-change", phase: "plan_review" });
      return { advance: adopted };
    }
    if (existing.kind === "error") {
      return blocked(card, existing.message);
    }
  }

  // Budget per source (D7): reviewer, limit and scope each get one rework, so
  // the loop ceiling is the number of sources plus the accepted plan.
  for (let attempt = 0; attempt < 3; attempt++) {
    const number = nextArtifactNumber(options.cardDir, PLAN_ARTIFACT);
    const step = plannerStep(
      options,
      buildStackPlannerPrompt(
        taskText(options),
        spec.text,
        planFeedbackOf(card),
        card.questions,
      ),
    );
    const session = await sessionWithUsage(
      options,
      current,
      step,
      current.card.usage.length,
      "planner",
    );
    if (session.kind === "stopped") return session.result;
    const execution = session.execution;
    const withUsage = session.snapshot;
    writeAtomic(
      path.join(options.cardDir, `plan-attempt-${number}.md`),
      stepArtifactMarkdown("Plan attempt", number, execution),
    );

    if (options.signal?.aborted) {
      const interrupted = persist(options, withUsage, {
        ...withUsage.card,
        status: "interrupted",
      });
      return result("interrupted", interrupted.card, "run interrupted");
    }
    if (execution.status !== "succeeded") {
      const failed = persist(options, withUsage, {
        ...withUsage.card,
        status: "failed",
      });
      return result("failed", failed.card, execution.error ?? "planner session failed");
    }

    let plan: StackPlan;
    try {
      plan = parseStackPlan(execution.text);
      assertMechanicalScope(plan);
    } catch (error) {
      if (error instanceof PlanScopeError) {
        if (card.planScopeRework !== true) {
          const feedback = `Карточки mechanical без объявленного scope: ${error.cards.join(", ")}. Для каждой mechanical-карточки заполни поле files литеральными относительными путями (без glob) — всеми файлами, которые карточка затронет. Если файлы заранее не известны, измени kind на exploratory.`;
          const retry = persist(options, withUsage, {
            ...withUsage.card,
            planScopeRework: true,
            planFeedback: feedback,
          });
          current = retry;
          card = retry.card;
          continue;
        }
        const stopped = persist(options, withUsage, {
          ...withUsage.card,
          status: "blocked",
        });
        return blocked(stopped.card, `plan rework limit reached\n\n${error.message}`);
      }
      if (error instanceof PlanCardLimitError) {
        if (card.planLimitRework !== true) {
          const feedback = `План содержит ${error.count} карточек при потолке 8. Объедини связанные карточки и верни не больше восьми. Если задача не помещается в восемь карточек, сократи скоуп до SPEC, а не дроби карточки ниже одной сессии.`;
          const retry = persist(options, withUsage, {
            ...withUsage.card,
            planLimitRework: true,
            planFeedback: feedback,
          });
          current = retry;
          card = retry.card;
          continue;
        }
        const stopped = persist(options, withUsage, {
          ...withUsage.card,
          status: "blocked",
        });
        return blocked(stopped.card, `plan rework limit reached\n\n${error.message}`);
      }
      const stopped = persist(options, withUsage, {
        ...withUsage.card,
        status: "blocked",
      });
      return blocked(
        stopped.card,
        `planner response is invalid: ${errorMessage(error)}`,
      );
    }

    const files = writePlanFiles(options.cardDir, plan);
    const planned = persist(options, withUsage, {
      ...withUsage.card,
      phase: "plan_review",
      status: "running",
      plan: planRef(files.hash),
      planFeedback: undefined,
    });
    options.onProgress?.({ type: "phase-change", phase: "plan_review" });
    return { advance: planned };
  }

  return blocked(card, "plan rework limit reached");
}

function writePlanReviewArtifact(
  cardDir: string,
  number: number,
  execution: StepExecution,
  verdict: Verdict,
  planHash: string,
): void {
  writeAtomic(
    path.join(cardDir, `plan-review-attempt-${number}.md`),
    stepArtifactMarkdown("Plan review attempt", number, execution, [
      `- PLAN hash: \`${planHash}\``,
      "",
      formatVerdict(verdict),
    ]),
  );
}

async function runPlanReview(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): Promise<PhaseOutcome> {
  const normalized = normalizeResumable(options, snapshot);
  let current = normalized;
  const card = current.card;

  const spec = readApprovedSpec(options.cardDir, card);
  if (!spec.ok) return blocked(card, spec.message);
  const accepted = readAcceptedPlan(options.cardDir, card);
  if (!accepted.ok) return blocked(card, accepted.message);

  const number = nextArtifactNumber(options.cardDir, PLAN_REVIEW_ARTIFACT);
  const step = reviewerStep(
    options,
    buildStackReviewerPrompt(
      spec.text,
      accepted.markdown,
      accepted.hash,
      card.questions.length > 0
        ? `Пользователь утвердил SPEC с открытыми вопросами (${card.questions.length}) как допущениями. Вопросы не являются основанием для blocked плана; проверяй сам план.`
        : "",
    ),
  );
  const session = await sessionWithUsage(
    options,
    current,
    step,
    current.card.usage.length,
    "reviewer",
  );
  if (session.kind === "stopped") return session.result;
  const execution = session.execution;
  const withUsage = session.snapshot;

  if (options.signal?.aborted) {
    const interrupted = persist(options, withUsage, {
      ...withUsage.card,
      status: "interrupted",
    });
    return result("interrupted", interrupted.card, "run interrupted");
  }
  if (execution.status !== "succeeded") {
    const failed = persist(options, withUsage, {
      ...withUsage.card,
      status: "failed",
    });
    return result("failed", failed.card, execution.error ?? "plan reviewer session failed");
  }

  let verdict: Verdict;
  try {
    verdict = parseVerdict(execution.text);
  } catch (error) {
    const stopped = persist(options, withUsage, {
      ...withUsage.card,
      status: "blocked",
    });
    return blocked(
      stopped.card,
      `plan reviewer response is invalid: ${errorMessage(error)}`,
    );
  }

  // A contract edited during review invalidates the verdict.
  const specAfter = readApprovedSpec(options.cardDir, card);
  const planAfter = readPlanPair(options.cardDir);
  if (
    !specAfter.ok ||
    planAfter.kind !== "valid" ||
    planAfter.hash !== accepted.hash
  ) {
    const stopped = persist(options, withUsage, {
      ...withUsage.card,
      status: "blocked",
    });
    return blocked(
      stopped.card,
      "SPEC.md or PLAN.md changed during plan review; restore them before accepting the verdict",
    );
  }

  writePlanReviewArtifact(
    options.cardDir,
    number,
    execution,
    verdict,
    accepted.hash,
  );

  if (verdict.verdict === "pass") {
    // Continue in the same dispatch: implementing is the next phase, not a
    // terminal result. The transition budget grows once the plan is durable.
    const acceptedCard = persist(options, withUsage, {
      ...withUsage.card,
      phase: "implementing",
      status: "running",
      plan: planRef(accepted.hash),
      currentCard: withUsage.card.currentCard ?? 0,
      cardRework: 0,
      cardPlanRework: 0,
      gateAttempt: 0,
      cardEscalated: false,
      verifiedPlanHash: undefined,
      reworkFeedback: undefined,
      escalationFeedback: undefined,
      gateFeedback: undefined,
      preCardBaseline: collectStackChangedPaths(options.workDir),
    });
    options.onProgress?.({ type: "phase-change", phase: "implementing" });
    return { advance: acceptedCard };
  }

  if (verdict.verdict === "blocked") {
    const stopped = persist(options, withUsage, {
      ...withUsage.card,
      status: "blocked",
    });
    return result(
      "blocked",
      stopped.card,
      `plan review blocked\n\n${formatVerdict(verdict)}`,
    );
  }

  if (card.planRework === 1) {
    const stopped = persist(options, withUsage, {
      ...withUsage.card,
      status: "blocked",
    });
    return result(
      "blocked",
      stopped.card,
      `plan rework limit reached\n\n${formatVerdict(verdict)}`,
    );
  }

  const reworking = persist(options, withUsage, {
    ...withUsage.card,
    phase: "planning",
    status: "running",
    planRework: 1,
    plan: undefined,
    planFeedback: formatVerdict(verdict),
  });
  options.onProgress?.({ type: "phase-change", phase: "planning" });
  return { advance: reworking };
}

interface CardProgress {
  currentCard: number;
  cardRework: number;
  cardPlanRework: number;
  gateAttempt: number;
  cardEscalated: boolean;
  escalationFeedback?: string;
  reworkFeedback?: string;
  gateFeedback?: string;
  verifiedPlanHash?: string;
  preCardFingerprint?: string;
  preCardBaseline?: { path: string; hash: string }[];
}

function progressOf(card: CardCheckpoint): CardProgress {
  return {
    currentCard: card.currentCard ?? 0,
    cardRework: card.cardRework ?? 0,
    cardPlanRework: card.cardPlanRework ?? 0,
    gateAttempt: card.gateAttempt ?? 0,
    cardEscalated: card.cardEscalated === true,
    escalationFeedback: card.escalationFeedback,
    reworkFeedback: card.reworkFeedback,
    gateFeedback: card.gateFeedback,
    verifiedPlanHash: card.verifiedPlanHash,
    preCardFingerprint: card.preCardFingerprint,
    preCardBaseline: card.preCardBaseline,
  };
}

/** Extra durable flags; they survive read-modify-write. */
function extraFlag(card: CardCheckpoint, key: string): boolean {
  return card[key] === true;
}

function readCardBaseline(card: CardCheckpoint): GateResult | undefined {
  const raw = card.cardStackBaseline;
  if (!isRecord(raw) || typeof raw.status !== "string") return undefined;
  return raw as unknown as GateResult;
}

interface CardImplementationEvidence {
  cardIndex: number;
  cardId: string;
  agent: string;
  model?: string;
  sessionID: string;
  gate: GateResult;
  diffArtifact: string;
}

function readImplementationEvidence(card: CardCheckpoint): CardImplementationEvidence | undefined {
  const raw = card.cardImplementation;
  if (!isRecord(raw)) return undefined;
  if (!isRecord(raw.gate) || typeof raw.gate.status !== "string") return undefined;
  if (
    !Number.isInteger(raw.cardIndex) ||
    typeof raw.cardId !== "string" ||
    typeof raw.agent !== "string" ||
    typeof raw.sessionID !== "string" ||
    typeof raw.diffArtifact !== "string"
  ) {
    return undefined;
  }
  return {
    cardIndex: raw.cardIndex as number,
    cardId: raw.cardId,
    agent: raw.agent,
    model: typeof raw.model === "string" ? raw.model : undefined,
    sessionID: raw.sessionID,
    gate: raw.gate as unknown as GateResult,
    diffArtifact: raw.diffArtifact,
  };
}

function readClosingEvidence(card: CardCheckpoint): CardStackClosingEvidence | undefined {
  const raw = card.closingEvidence;
  if (!isRecord(raw) || !isRecord(raw.gate)) return undefined;
  if (
    typeof raw.gate.status !== "string" ||
    typeof raw.sessionID !== "string" ||
    typeof raw.agent !== "string" ||
    typeof raw.model !== "string"
  ) {
    return undefined;
  }
  return {
    gate: raw.gate as unknown as GateResult,
    sessionID: raw.sessionID,
    agent: raw.agent,
    model: raw.model,
  };
}

interface ImplementerRoute {
  agent: string;
  model?: string;
  executor: "local" | "paid";
}

/**
 * Q5: board assignee/model affect only the implementer. Without an override the
 * stack rule decides local vs paid; an override always means the paid
 * implementer (or the explicitly assigned agent).
 */
function routeImplementer(
  options: CardStackOptions,
  card: { id: string; kind?: "mechanical" | "exploratory" },
  progress: CardProgress,
): ImplementerRoute {
  const agents = options.agents;
  const assignee = (options.task.assignee ?? options.assignee)?.trim();
  const cardModel = (options.task.model ?? options.model)?.trim();
  const override =
    (assignee !== undefined && assignee.length > 0) ||
    (cardModel !== undefined && cardModel.length > 0);

  let agent: string;
  let executor: "local" | "paid";
  if (override) {
    agent = assignee !== undefined && assignee.length > 0 ? assignee : agents.implementer;
    executor = "paid";
  } else {
    agent = cardAgent(card as never, progress, agents);
    executor =
      agents.implementerLocal !== undefined && agent === agents.implementerLocal
        ? "local"
        : "paid";
  }

  let model: string | undefined;
  if (executor === "local") {
    model = resolveImplementerModel({
      modelExplicit: options.modelExplicit,
      runModel: options.runModel,
      agent,
      local: true,
      localModel: agents.implementerLocalModel,
    });
  } else {
    model = resolveImplementerModel({
      modelExplicit: options.modelExplicit,
      runModel: options.runModel,
      cardModel: override ? cardModel : undefined,
      agent,
      agentModels: options.agentModels,
    });
  }
  return { agent, model, executor };
}

function implementerStep(
  options: CardStackOptions,
  card: { id: string },
  index: number,
  specMarkdown: string,
  planMarkdown: string,
  route: ImplementerRoute,
  gateFeedback: string,
  progress: CardProgress,
): PipelineStepDef {
  const prompt = buildStackImplementPrompt(
    taskText(options),
    specMarkdown,
    planMarkdown,
    card as never,
    index,
    progress.reworkFeedback,
    route.executor,
    progress.escalationFeedback,
  );
  const retry =
    gateFeedback.trim().length > 0
      ? `${prompt}\n\n## Gate retry feedback\n\n${gateFeedback}\n\nИсправь причину падения проверок, не отключай проверки.`
      : prompt;
  return {
    id: `implement-${card.id}`,
    agent: route.agent,
    model: route.model,
    task: retry,
    permissions: stackPermissions("implementer"),
    gate: true,
    requireChanges: progress.cardPlanRework === 0 && progress.cardEscalated !== true,
  };
}

function formatCardPreflightFeedback(missing: PreflightMissing[], checks: CheckCommand[]): string {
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

async function runImplementing(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  confirmed: Set<string>,
): Promise<PhaseOutcome> {
  const normalized = normalizeResumable(options, snapshot);
  let current = normalized;
  let card = current.card;

  const guarded = guardCardDocuments(options, current);
  if (guarded !== undefined) return guarded;

  const spec = readApprovedSpec(options.cardDir, card);
  if (!spec.ok) return blocked(card, spec.message);
  const accepted = readAcceptedPlan(options.cardDir, card);
  if (!accepted.ok) return blocked(card, accepted.message);
  const plan = accepted.plan;
  let progress = progressOf(card);
  if (progress.currentCard < 0 || progress.currentCard >= plan.cards.length) {
    return blocked(card, "card checkpoint currentCard is outside the accepted PLAN");
  }
  const planCard = plan.cards[progress.currentCard];
  try {
    assertMechanicalAgents(plan, options.agents, options.modelExplicit === true, progress);
  } catch (error) {
    return blocked(card, errorMessage(error));
  }
  const route = routeImplementer(options, planCard, progress);

  // Snapshot the scope baseline before the card's first session only. A
  // checkpoint that already entered a session (gateAttempt/cardPlanRework
  // marker) with no baseline is legacy: never snapshot post-session, that
  // would launder rogue files into the baseline. Escalation and verifier
  // rework reset gateAttempt to 0, so cardEscalated/cardRework markers must
  // be part of the guard too (F1): a legacy checkpoint that already ran a
  // local session or a verifier round is not a first-session entry.
  if (
    planCard.files !== undefined &&
    progress.preCardBaseline === undefined &&
    progress.gateAttempt === 0 &&
    progress.cardPlanRework === 0 &&
    progress.cardEscalated !== true &&
    progress.cardRework === 0
  ) {
    const baseline = collectStackChangedPaths(options.workDir);
    if (baseline !== undefined) {
      current = persist(options, current, { ...card, preCardBaseline: baseline });
      card = current.card;
      progress = progressOf(card);
    }
  }

  const checks = options.checks ?? [];
  const useBaseline = options.baseline !== false;
  if (checks.length > 0 && useBaseline && readCardBaseline(card) === undefined) {
    const baseline = await runGate(checks, options.workDir, {
      timeoutMs: options.checkTimeoutMs,
      stopOnFirstFailure: false,
      signal: options.signal,
    });
    if (baseline.aborted || options.signal?.aborted) {
      const interrupted = persist(options, current, {
        ...card,
        status: "interrupted",
      });
      return result("interrupted", interrupted.card, "run interrupted");
    }
    current = persist(options, current, { ...card, cardStackBaseline: baseline });
    card = current.card;
  }

  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  let attempt = progress.gateAttempt;
  if (attempt >= maxAttempts) {
    return blocked(card, "gate attempt limit reached; retry the task to resume");
  }
  let feedback = progress.gateFeedback ?? "";
  let preSessionFingerprint = stackFingerprint(options.workDir);

  for (;;) {
    const cancelled = assertNotCancelled(options, current);
    if (cancelled !== undefined) return cancelled;
    // Preflight runs before any pending mutation, on every paid attempt
    // (including gate retries): a missing gate executable must not create a
    // session, a pending checkpoint or a gateAttempt increment. The
    // confirmed set is seeded lazily here from the baseline gate and the
    // recorded implementation gate, unioned with the run-scoped set.
    if (route.executor === "paid" && checks.length > 0) {
      const seeded = confirmedExecutables([
        readCardBaseline(card),
        readImplementationEvidence(card)?.gate,
      ]);
      for (const executable of confirmed) seeded.add(executable);
      const preflight = resolveCheckPreflight(checks, options.workDir, seeded);
      if (!preflight.ok) {
        const feedback = formatCardPreflightFeedback(preflight.missing, checks);
        if (progress.cardPlanRework >= 1) {
          const stopped = persist(options, current, {
            ...card,
            status: "blocked",
          });
          return blocked(stopped.card, `card plan rework limit reached\n\n${feedback}`);
        }
        const replanning = persist(options, current, {
          ...card,
          phase: "planning",
          status: "running",
          currentCard: progress.currentCard,
          cardPlanRework: 1,
          cardReplan: true,
          reworkFeedback: feedback,
          cardImplementation: undefined,
        });
        options.onProgress?.({ type: "phase-change", phase: "planning" });
        return { advance: replanning };
      }
    }
    const nextAttempt = attempt + 1;
    preSessionFingerprint = stackFingerprint(options.workDir);
    // Durable pending state before the paid call.
    current = persist(options, current, {
      ...card,
      phase: "implementing",
      status: "running",
      gateAttempt: nextAttempt,
      preCardFingerprint: preSessionFingerprint,
      preCardBaseline: progressOf(card).preCardBaseline,
      gateFeedback: feedback.trim().length > 0 ? feedback : undefined,
      cardImplementation: undefined,
    });
    card = current.card;

    const sessionGuard = guardCardDocuments(options, current);
    if (sessionGuard !== undefined) return sessionGuard;

    const step = implementerStep(
      options,
      planCard,
      progress.currentCard,
      spec.text,
      accepted.markdown,
      route,
      feedback,
      progress,
    );
    const session = await sessionWithUsage(
      options,
      current,
      step,
      current.card.usage.length,
      "implementer",
    );
    if (session.kind === "stopped") return session.result;
    const execution = session.execution;
    const withUsage = session.snapshot;
    current = withUsage;
    if (withUsage.card.status === "cancelled") {
      return result("cancelled", withUsage.card);
    }
    if (options.signal?.aborted) {
      const interrupted = persist(options, withUsage, {
        ...withUsage.card,
        status: "interrupted",
      });
      return result("interrupted", interrupted.card, "run interrupted");
    }
    if (execution.status !== "succeeded") {
      const failed = persist(options, withUsage, {
        ...withUsage.card,
        status: "failed",
      });
      return result("failed", failed.card, execution.error ?? "implementer session failed");
    }
    card = withUsage.card;

    let report;
    try {
      report = parseImplementerBlock(execution.text);
    } catch (error) {
      const stopped = persist(options, withUsage, {
        ...card,
        status: "blocked",
      });
      return blocked(stopped.card, `implementer response is invalid: ${errorMessage(error)}`);
    }

    if (report) {
      if (route.executor === "local") {
        if (progress.cardEscalated) {
          const failed = persist(options, withUsage, {
            ...card,
            status: "failed",
          });
          return result(
            "failed",
            failed.card,
            `agent "${options.agents.implementerLocal}" blocked an already escalated card`,
          );
        }
        const escalated = persist(options, withUsage, {
          ...card,
          phase: "implementing",
          status: "running",
          cardEscalated: true,
          escalationFeedback: formatImplementerBlock(report),
          gateAttempt: 0,
          cardImplementation: undefined,
          preCardFingerprint: stackFingerprint(options.workDir),
          preCardBaseline: progressOf(card).preCardBaseline,
        });
        options.onProgress?.({ type: "phase-change", phase: "implementing" });
        return { advance: escalated };
      }

      const defect = report.defect === "needs-exploration" ? "plan" : report.defect;
      if (defect === "spec") {
        const stopped = persist(options, withUsage, {
          ...card,
          status: "blocked",
        });
        return blocked(stopped.card, formatImplementerBlock(report));
      }
      if (progress.cardPlanRework >= 1) {
        const stopped = persist(options, withUsage, {
          ...card,
          status: "blocked",
        });
        return blocked(
          stopped.card,
          `card plan rework limit reached\n\n${formatImplementerBlock(report)}`,
        );
      }
      const replanning = persist(options, withUsage, {
        ...card,
        phase: "planning",
        status: "running",
        currentCard: progress.currentCard,
        cardPlanRework: 1,
        cardReplan: true,
        reworkFeedback: formatImplementerBlock(report),
        cardImplementation: undefined,
      });
      options.onProgress?.({ type: "phase-change", phase: "planning" });
      return { advance: replanning };
    }

    if (step.requireChanges) {
      const after = stackFingerprint(options.workDir);
      if (
        preSessionFingerprint !== undefined &&
        after !== undefined &&
        preSessionFingerprint === after
      ) {
        const failed = persist(options, withUsage, {
          ...card,
          status: "failed",
        });
        return result("failed", failed.card, "step produced no changes");
      }
    }

    options.onProgress?.({ type: "phase-change", phase: "implementing" });
    let scopeSkippedLegacy = false;
    let scopeGate: GateResult | undefined;
    if (planCard.files !== undefined) {
      const changed = collectStackChangedPaths(options.workDir);
      if (changed !== undefined) {
        const baseline = progressOf(card).preCardBaseline;
        if (baseline === undefined) {
          scopeSkippedLegacy = true;
        } else {
          const violations = scopeViolations(planCard.files, changed, baseline);
          if (violations.length > 0) scopeGate = scopeViolationGate(violations, planCard.id);
        }
      }
    }
    let applied: GateResult;
    if (scopeGate !== undefined) {
      applied = scopeGate;
    } else {
      const gate = await runGate(checks, options.workDir, {
        timeoutMs: options.checkTimeoutMs,
        stopOnFirstFailure: (useBaseline ? readCardBaseline(card)?.status : undefined) !== "failed",
        signal: options.signal,
      });
      applied = applyBaseline(useBaseline ? readCardBaseline(card) : undefined, gate);
      if (scopeSkippedLegacy) {
        applied = {
          ...applied,
          warnings: [...(applied.warnings ?? []), "scope check skipped: no baseline (legacy)"],
        };
      }
    }
    if (options.signal?.aborted || applied.aborted) {
      const interrupted = persist(options, withUsage, {
        ...card,
        status: "interrupted",
      });
      return result("interrupted", interrupted.card, "run interrupted");
    }

    if (applied.status !== "failed") {
      for (const executable of confirmedExecutables([applied])) confirmed.add(executable);
      const diff = collectStackDiff(options.workDir);
      const diffArtifact = writeCardDiffArtifact(
        options.cardDir,
        progress.currentCard,
        planCard,
        execution,
        applied,
        diff,
      );
      const verifying = persist(options, withUsage, {
        ...card,
        phase: "verifying",
        status: "running",
        currentCard: progress.currentCard,
        verifiedPlanHash: undefined,
        cardImplementation: {
          cardIndex: progress.currentCard,
          cardId: planCard.id,
          agent: execution.agent,
          model: execution.model,
          sessionID: execution.sessionID,
          gate: applied,
          diffArtifact,
        },
      });
      options.onProgress?.({ type: "phase-change", phase: "verifying" });
      return { advance: verifying };
    }

    if (nextAttempt >= maxAttempts) {
      const stopped = persist(options, withUsage, {
        ...card,
        status: "blocked",
      });
      return blocked(
        stopped.card,
        `gate failed after ${nextAttempt} attempt(s)\n\n${applied.error ?? "checks failed"}`,
      );
    }
    feedback = formatGateFeedback(applied);
    attempt = nextAttempt;
  }
}

async function runVerifying(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): Promise<PhaseOutcome> {
  const normalized = normalizeResumable(options, snapshot);
  let current = normalized;
  let card = current.card;

  const guarded = guardCardDocuments(options, current);
  if (guarded !== undefined) return guarded;

  const spec = readApprovedSpec(options.cardDir, card);
  if (!spec.ok) return blocked(card, spec.message);
  const accepted = readAcceptedPlan(options.cardDir, card);
  if (!accepted.ok) return blocked(card, accepted.message);
  const plan = accepted.plan;
  const progress = progressOf(card);
  if (progress.currentCard < 0 || progress.currentCard >= plan.cards.length) {
    return blocked(card, "card checkpoint currentCard is outside the accepted PLAN");
  }
  const planCard = plan.cards[progress.currentCard];
  const evidence = readImplementationEvidence(card);
  if (evidence === undefined) {
    return blocked(card, "card verification has no implementation gate evidence");
  }

  const diff = collectStackDiff(options.workDir);
  const step: PipelineStepDef = {
    id: `verify-${planCard.id}`,
    agent: options.agents.verifier,
    task: buildStackVerifierPrompt(
      spec.text,
      accepted.markdown,
      planCard,
      progress.currentCard,
      diff,
      evidence.gate,
    ),
    permissions: stackPermissions("verifier"),
  };
  const sessionGuard = guardCardDocuments(options, current);
  if (sessionGuard !== undefined) return sessionGuard;
  const cancelled = assertNotCancelled(options, current);
  if (cancelled !== undefined) return cancelled;

  const session = await sessionWithUsage(
    options,
    current,
    step,
    current.card.usage.length,
    "verifier",
  );
  if (session.kind === "stopped") return session.result;
  const execution = session.execution;
  const withUsage = session.snapshot;
  current = withUsage;
  if (withUsage.card.status === "cancelled") {
    return result("cancelled", withUsage.card);
  }
  if (options.signal?.aborted) {
    const interrupted = persist(options, withUsage, {
      ...withUsage.card,
      status: "interrupted",
    });
    return result("interrupted", interrupted.card, "run interrupted");
  }
  if (execution.status !== "succeeded") {
    const failed = persist(options, withUsage, {
      ...withUsage.card,
      status: "failed",
    });
    return result("failed", failed.card, execution.error ?? "verifier session failed");
  }
  card = withUsage.card;

  let verdict: Verdict;
  try {
    verdict = parseVerdict(execution.text);
  } catch (error) {
    const stopped = persist(options, withUsage, {
      ...card,
      status: "blocked",
    });
    return blocked(stopped.card, `verifier response is invalid: ${errorMessage(error)}`);
  }

  writeCardVerificationArtifact(
    options.cardDir,
    progress.currentCard,
    planCard,
    execution,
    verdict,
    evidence.gate,
    evidence.diffArtifact,
  );
  const verified = persist(options, withUsage, {
    ...card,
    verifiedPlanHash: card.plan?.hash,
  });

  if (verdict.verdict === "blocked") {
    const stopped = persist(options, verified, {
      ...verified.card,
      status: "blocked",
    });
    return result("blocked", stopped.card, formatVerdict(verdict));
  }
  if (verdict.defect === "spec" || verdict.defect === "environment") {
    const stopped = persist(options, verified, {
      ...verified.card,
      status: "blocked",
    });
    return blocked(stopped.card, `card verify defect: ${verdict.defect}\n\n${formatVerdict(verdict)}`);
  }
  if (verdict.defect === "plan") {
    if (progress.cardPlanRework >= 1) {
      const stopped = persist(options, verified, {
        ...verified.card,
        status: "blocked",
      });
      return blocked(stopped.card, `card plan rework limit reached\n\n${formatVerdict(verdict)}`);
    }
    const replanning = persist(options, verified, {
      ...verified.card,
      phase: "planning",
      status: "running",
      currentCard: progress.currentCard,
      cardPlanRework: 1,
      cardReplan: true,
      reworkFeedback: formatVerdict(verdict),
      verifiedPlanHash: undefined,
      cardImplementation: undefined,
    });
    options.onProgress?.({ type: "phase-change", phase: "planning" });
    return { advance: replanning };
  }

  if (verdict.verdict === "changes_requested") {
    if (progress.cardRework === 1) {
      const stopped = persist(options, verified, {
        ...verified.card,
        status: "blocked",
      });
      return blocked(stopped.card, `card rework limit reached\n\n${formatVerdict(verdict)}`);
    }
    const reworking = persist(options, verified, {
      ...verified.card,
      phase: "implementing",
      status: "running",
      cardRework: 1,
      cardPlanRework: progress.cardPlanRework,
      verifiedPlanHash: undefined,
      gateAttempt: 0,
      cardImplementation: undefined,
      reworkFeedback: formatVerdict(verdict),
      escalationFeedback: undefined,
      gateFeedback: undefined,
      preCardFingerprint: stackFingerprint(options.workDir),
      preCardBaseline: progressOf(verified.card).preCardBaseline,
    });
    options.onProgress?.({ type: "phase-change", phase: "implementing" });
    return { advance: reworking };
  }

  const lastCard = progress.currentCard === plan.cards.length - 1;
  const next = persist(options, verified, {
    ...verified.card,
    phase: lastCard ? "closing" : "implementing",
    status: "running",
    currentCard: lastCard ? progress.currentCard : progress.currentCard + 1,
    cardRework: 0,
    cardPlanRework: 0,
    cardEscalated: false,
    verifiedPlanHash: undefined,
    gateAttempt: 0,
    cardImplementation: undefined,
    reworkFeedback: undefined,
    escalationFeedback: undefined,
    gateFeedback: undefined,
    preCardFingerprint: stackFingerprint(options.workDir),
    preCardBaseline: collectStackChangedPaths(options.workDir),
  });
  options.onProgress?.({ type: "phase-change", phase: lastCard ? "closing" : "implementing" });
  return { advance: next };
}

async function runCardReplan(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): Promise<PhaseOutcome> {
  const normalized = normalizeResumable(options, snapshot);
  let current = normalized;
  let card = current.card;

  const spec = readApprovedSpec(options.cardDir, card);
  if (!spec.ok) return blocked(card, spec.message);
  const accepted = readAcceptedPlan(options.cardDir, card);
  if (!accepted.ok) return blocked(card, accepted.message);
  const plan = accepted.plan;
  const progress = progressOf(card);
  if (progress.currentCard < 0 || progress.currentCard >= plan.cards.length) {
    return blocked(card, "card checkpoint currentCard is outside the accepted PLAN");
  }
  const planCard = plan.cards[progress.currentCard];
  const feedback = progress.reworkFeedback ?? "";

  const planStep: PipelineStepDef = {
    id: `card-plan-${planCard.id}`,
    agent: options.agents.planner,
    task: buildStackCardPlanPrompt(
      taskText(options),
      spec.text,
      accepted.markdown,
      planCard,
      progress.currentCard,
      feedback,
    ),
    permissions: stackPermissions("planner"),
  };
  const planSession = await sessionWithUsage(
    options,
    current,
    planStep,
    current.card.usage.length,
    "planner",
  );
  if (planSession.kind === "stopped") return planSession.result;
  const planExecution = planSession.execution;
  const withPlanUsage = planSession.snapshot;
  current = withPlanUsage;
  if (withPlanUsage.card.status === "cancelled") {
    return result("cancelled", withPlanUsage.card);
  }
  if (options.signal?.aborted) {
    const interrupted = persist(options, withPlanUsage, {
      ...withPlanUsage.card,
      status: "interrupted",
    });
    return result("interrupted", interrupted.card, "run interrupted");
  }
  if (planExecution.status !== "succeeded") {
    const failed = persist(options, withPlanUsage, {
      ...withPlanUsage.card,
      status: "failed",
    });
    return result("failed", failed.card, planExecution.error ?? "card planner failed");
  }
  current = withPlanUsage;

  let revised;
  try {
    const parsed = parseCardPlanResponse(planExecution.text);
    if (parsed.kind === "spec") {
      const stopped = persist(options, current, {
        ...current.card,
        status: "blocked",
      });
      return blocked(
        stopped.card,
        `card planner reported a SPEC conflict\n\n${parsed.reason}`,
      );
    }
    revised = parsed.plan;
  } catch (error) {
    const stopped = persist(options, current, {
      ...current.card,
      status: "blocked",
    });
    return blocked(
      stopped.card,
      `card planner response is invalid: ${errorMessage(error)}`,
    );
  }

  try {
    assertSingleCardRevision(plan, revised, progress.currentCard);
    revised = mergeSingleCardRevision(plan, revised, progress.currentCard);
    assertMechanicalAgents(revised, options.agents, options.modelExplicit === true);
  } catch (error) {
    const stopped = persist(options, current, {
      ...current.card,
      status: "blocked",
    });
    return blocked(stopped.card, `card plan rework rejected: ${errorMessage(error)}`);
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
      const stopped = persist(options, current, {
        ...current.card,
        status: "blocked",
      });
      return blocked(stopped.card, error.message);
    }
    throw error;
  }

  const revisedMarkdown = renderStackPlanMarkdown(revised);
  const reviewStep: PipelineStepDef = {
    id: `card-plan-review-${planCard.id}`,
    agent: options.agents.reviewer,
    task: buildStackCardReviewPrompt(
      spec.text,
      revisedMarkdown,
      revised.cards[progress.currentCard],
      progress.currentCard,
      feedback,
    ),
    permissions: stackPermissions("reviewer"),
  };
  const reviewSession = await sessionWithUsage(
    options,
    current,
    reviewStep,
    current.card.usage.length,
    "reviewer",
  );
  if (reviewSession.kind === "stopped") return reviewSession.result;
  const reviewExecution = reviewSession.execution;
  const withReviewUsage = reviewSession.snapshot;
  current = withReviewUsage;
  if (withReviewUsage.card.status === "cancelled") {
    return result("cancelled", withReviewUsage.card);
  }
  if (options.signal?.aborted) {
    const interrupted = persist(options, withReviewUsage, {
      ...withReviewUsage.card,
      status: "interrupted",
    });
    return result("interrupted", interrupted.card, "run interrupted");
  }
  if (reviewExecution.status !== "succeeded") {
    const failed = persist(options, withReviewUsage, {
      ...withReviewUsage.card,
      status: "failed",
    });
    return result("failed", failed.card, reviewExecution.error ?? "card plan reviewer failed");
  }

  let verdict: Verdict;
  try {
    verdict = parseVerdict(reviewExecution.text);
  } catch (error) {
    const stopped = persist(options, withReviewUsage, {
      ...withReviewUsage.card,
      status: "blocked",
    });
    return blocked(
      stopped.card,
      `card plan reviewer response is invalid: ${errorMessage(error)}`,
    );
  }
  if (verdict.verdict !== "pass") {
    const stopped = persist(options, withReviewUsage, {
      ...withReviewUsage.card,
      status: "blocked",
    });
    return blocked(
      stopped.card,
      `card plan rework limit reached\n\n${formatVerdict(verdict)}`,
    );
  }

  const files = writePlanFiles(options.cardDir, revised);
  const implementing = persist(options, withReviewUsage, {
    ...withReviewUsage.card,
    phase: "implementing",
    status: "running",
    currentCard: progress.currentCard,
    plan: planRef(files.hash),
    cardRework: 0,
    cardPlanRework: 1,
    cardEscalated: false,
    cardReplan: undefined,
    verifiedPlanHash: undefined,
    gateAttempt: 0,
    reworkFeedback: undefined,
    escalationFeedback: undefined,
    gateFeedback: undefined,
    cardImplementation: undefined,
    preCardFingerprint: stackFingerprint(options.workDir),
    preCardBaseline: progressOf(withReviewUsage.card).preCardBaseline,
  });
  options.onProgress?.({ type: "phase-change", phase: "implementing" });
  return { advance: implementing };
}

function acceptedCardsSummary(plan: StackPlan): string {
  return plan.cards
    .map(
      (card, index) =>
        `### ${index + 1}. ${card.id} — ${card.title}\nAccepted by the verifier.`,
    )
    .join("\n\n");
}

function writeCardCloseReport(
  options: CardStackOptions,
  plan: StackPlan,
  result: StepExecution,
  gate: GateResult,
  diff: string,
): void {
  const rows = plan.cards.map((card, index) => {
    return `| ${index + 1} | ${card.id} | ${card.title} | passed |`;
  });
  const text = [
    "# Card stack close report",
    "",
    `- Task: \`${options.task.id}\``,
    `- Run: \`${options.runId}\``,
    `- Closed at: ${new Date().toISOString()}`,
    `- SPEC hash: \`${options.task ? "" : ""}\``,
    `- Close agent: \`${result.agent}\``,
    `- Close model: \`${result.model ?? "unknown"}\``,
    `- Close session: \`${result.sessionID || "none"}\``,
    `- Close gate: **${gate.status}**`,
    "",
    "## Accepted cards",
    "",
    "| # | Card | Title | Verdict |",
    "|---|---|---|---|",
    ...rows,
    "",
    "## Close output",
    "",
    result.text || "(empty)",
    "",
    "## Final diff evidence",
    "",
    diff,
  ].join("\n");
  writeAtomic(path.join(options.cardDir, "close-report.md"), `${text}\n`);
}

async function runClosing(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): Promise<PhaseOutcome> {
  const normalized = normalizeResumable(options, snapshot);
  let current = normalized;
  let card = current.card;

  if (card.status === "succeeded") {
    return result("succeeded", card, undefined, readClosingEvidence(card));
  }

  const guarded = guardCardDocuments(options, current);
  if (guarded !== undefined) return guarded;

  const spec = readApprovedSpec(options.cardDir, card);
  if (!spec.ok) return blocked(card, spec.message);
  const accepted = readAcceptedPlan(options.cardDir, card);
  if (!accepted.ok) return blocked(card, accepted.message);
  const plan = accepted.plan;
  const progress = progressOf(card);
  const checks = options.checks ?? [];
  const useBaseline = options.baseline !== false;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  let attempt = progress.gateAttempt;
  if (attempt >= maxAttempts) {
    return blocked(card, "closing gate attempt limit reached; retry the task to resume");
  }
  let feedback = progress.gateFeedback ?? "";

  for (;;) {
    const cancelled = assertNotCancelled(options, current);
    if (cancelled !== undefined) return cancelled;
    // No preflight for the close session (R8): it launches without resolving
    // gate executables, unlike the paid implement attempts in runImplementing.
    const nextAttempt = attempt + 1;
    current = persist(options, current, {
      ...card,
      phase: "closing",
      status: "running",
      gateAttempt: nextAttempt,
      preCardFingerprint: stackFingerprint(options.workDir),
      gateFeedback: feedback.trim().length > 0 ? feedback : undefined,
    });
    card = current.card;

    const prompt = buildStackClosePrompt(
      taskText(options),
      spec.text,
      accepted.markdown,
      acceptedCardsSummary(plan),
      collectStackDiff(options.workDir),
    );
    const step: PipelineStepDef = {
      id: "close",
      agent: options.agents.implementer,
      model: resolveImplementerModel({
        modelExplicit: options.modelExplicit,
        runModel: options.runModel,
        agent: options.agents.implementer,
        agentModels: options.agentModels,
      }),
      task:
        feedback.trim().length > 0
          ? `${prompt}\n\n## Gate retry feedback\n\n${feedback}\n\nИсправь причину падения проверок, не отключай проверки.`
          : prompt,
      permissions: stackPermissions("implementer"),
      gate: true,
    };
    const sessionGuard = guardCardDocuments(options, current);
    if (sessionGuard !== undefined) return sessionGuard;

    const session = await sessionWithUsage(
      options,
      current,
      step,
      current.card.usage.length,
      "implementer",
    );
    if (session.kind === "stopped") return session.result;
    const execution = session.execution;
    const withUsage = session.snapshot;
    current = withUsage;
    if (withUsage.card.status === "cancelled") {
      return result("cancelled", withUsage.card);
    }
    if (options.signal?.aborted) {
      const interrupted = persist(options, withUsage, {
        ...withUsage.card,
        status: "interrupted",
      });
      return result("interrupted", interrupted.card, "run interrupted");
    }
    if (execution.status !== "succeeded") {
      const failed = persist(options, withUsage, {
        ...withUsage.card,
        status: "failed",
      });
      return result("failed", failed.card, execution.error ?? "close session failed");
    }
    card = withUsage.card;

    let report;
    try {
      report = parseImplementerBlock(execution.text);
    } catch (error) {
      const stopped = persist(options, withUsage, {
        ...card,
        status: "blocked",
      });
      return blocked(stopped.card, `close response is invalid: ${errorMessage(error)}`);
    }
    if (report) {
      const stopped = persist(options, withUsage, {
        ...card,
        status: "blocked",
      });
      return blocked(stopped.card, formatImplementerBlock(report));
    }

    const gate = await runGate(checks, options.workDir, {
      timeoutMs: options.checkTimeoutMs,
      stopOnFirstFailure: (useBaseline ? readCardBaseline(card)?.status : undefined) !== "failed",
      signal: options.signal,
    });
    const applied = applyBaseline(useBaseline ? readCardBaseline(card) : undefined, gate);
    if (options.signal?.aborted || applied.aborted) {
      const interrupted = persist(options, withUsage, {
        ...card,
        status: "interrupted",
      });
      return result("interrupted", interrupted.card, "run interrupted");
    }
    if (applied.status === "failed") {
      if (nextAttempt >= maxAttempts) {
        const stopped = persist(options, withUsage, {
          ...card,
          status: "blocked",
        });
        return blocked(
          stopped.card,
          `closing gate failed after ${nextAttempt} attempt(s)\n\n${applied.error ?? "checks failed"}`,
        );
      }
      feedback = formatGateFeedback(applied);
      attempt = nextAttempt;
      continue;
    }

    writeCardCloseReport(options, plan, execution, applied, collectStackDiff(options.workDir));
    const closing: CardStackClosingEvidence = {
      gate: applied,
      sessionID: execution.sessionID,
      agent: execution.agent,
      model: execution.model ?? step.model ?? "unknown",
    };
    const succeeded = persist(options, withUsage, {
      ...card,
      phase: "closing",
      status: "succeeded",
      closingEvidence: closing,
    });
    options.onProgress?.({ type: "phase-change", phase: "closing" });
    return result("succeeded", succeeded.card, undefined, closing);
  }
}

async function dispatch(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  initialBudget = MIN_PHASE_TRANSITIONS,
): Promise<CardStackResult> {
  let current = snapshot;
  let budget =
    options.maxPhaseTransitions !== undefined
      ? Math.max(1, Math.floor(options.maxPhaseTransitions))
      : Math.max(1, initialBudget);
  let budgetExpanded = options.maxPhaseTransitions !== undefined;
  // Run-scoped set of gate executables proven by green gates in this call.
  const confirmed = new Set<string>();

  for (let transition = 0; transition < budget; transition++) {
    const card = current.card;
    if (card.status === "cancelled") {
      return result("cancelled", card);
    }

    let outcome: PhaseOutcome;
    if (card.phase === "awaiting_spec") {
      outcome = runAwaitingSpec(options, current);
    } else if (card.phase === "planning") {
      outcome =
        card.cardPlanRework === 1 && extraFlag(card, "cardReplan")
          ? await runCardReplan(options, current)
          : await runPlanning(options, current);
    } else if (card.phase === "plan_review") {
      outcome = await runPlanReview(options, current);
    } else if (card.phase === "implementing") {
      outcome = await runImplementing(options, current, confirmed);
    } else if (card.phase === "verifying") {
      outcome = await runVerifying(options, current);
    } else if (card.phase === "closing") {
      outcome = await runClosing(options, current);
    } else {
      outcome = await runDiscover(options, current);
    }

    if (isAdvance(outcome)) {
      current = outcome.advance;
      if (!budgetExpanded) {
        const nextCard = current.card;
        if (nextCard.phase === "implementing" && nextCard.plan !== undefined) {
          const pair = readPlanPair(options.cardDir);
          if (pair.kind === "valid") {
            budget = phaseTransitionBudget(pair.plan.cards.length);
            budgetExpanded = true;
          }
        }
      }
      continue;
    }
    return outcome;
  }

  return blocked(
    current.card,
    "phase transition limit exceeded; inspect the checkpoint",
  );
}

/**
 * Run one phase-2b step of a stack card. Never touches the board; the caller
 * (team/C8) translates the returned status into board transitions.
 */
export async function runCardStack(options: CardStackOptions): Promise<CardStackResult> {
  const invalid = validateOptions(options);
  if (invalid !== undefined) {
    return result("failed", undefined, `invalid_input: ${invalid}`);
  }
  if (options.maxCost !== undefined && options.beforeSession === undefined) {
    let card: CardCheckpoint | undefined;
    try {
      card = readCard(options.projectDir, options.stackRun, options.task.id)?.card;
    } catch {
      card = undefined;
    }
    return result(
      "blocked",
      card,
      "invalid_input: maxCost requires a beforeSession gate before any paid session",
    );
  }

  let expectedDir: string;
  try {
    expectedDir = cardDirFor(options.projectDir, options.stackRun, options.task.id);
  } catch (error) {
    if (error instanceof CardCheckpointError) {
      return result("failed", undefined, `invalid_input: ${error.message}`);
    }
    throw error;
  }
  if (path.resolve(expectedDir) !== path.resolve(options.cardDir)) {
    return result(
      "failed",
      undefined,
      "invalid_input: cardDir must be .deus/runs/<stackRun>/<taskId>",
    );
  }

  let snapshot: CardSnapshot | undefined;
  try {
    snapshot = readCard(options.projectDir, options.stackRun, options.task.id);
  } catch (error) {
    if (error instanceof CardCheckpointError) {
      return blocked(undefined, error.message);
    }
    throw error;
  }
  if (snapshot === undefined) {
    return blocked(undefined, "card.json is missing");
  }
  if (snapshot.card.flow !== options.task.flow) {
    return blocked(
      snapshot.card,
      `card.flow is ${snapshot.card.flow}, expected ${options.task.flow}`,
    );
  }

  // Everything after this point may add usage entries; cost counts only those.
  const initialUsageCount = snapshot.card.usage.length;

  try {
    let initialBudget = MIN_PHASE_TRANSITIONS;
    if (snapshot.card.plan !== undefined) {
      const pair = readPlanPair(options.cardDir);
      if (pair.kind === "valid") {
        initialBudget = phaseTransitionBudget(pair.plan.cards.length);
      }
    }
    return withInvocationCost(
      await dispatch(options, snapshot, initialBudget),
      initialUsageCount,
    );
  } catch (error) {
    if (error instanceof CardCheckpointError) {
      let card: CardCheckpoint | undefined = snapshot.card;
      try {
        card = readCard(options.projectDir, options.stackRun, options.task.id)?.card ?? card;
      } catch {
        // The checkpoint is already unreadable; return the last known card.
      }
      return withInvocationCost(
        result(
          error.code === "invalid_input" ? "failed" : "blocked",
          card,
          `${error.code}: ${error.message}`,
        ),
        initialUsageCount,
      );
    }
    throw error;
  }
}
