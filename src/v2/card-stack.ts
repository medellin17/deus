import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { TaskFlow } from "./board.ts";
import {
  appendUsage,
  approveSpec,
  CardCheckpointError,
  cardDirFor,
  readCard,
  writeCard,
  type CardCheckpoint,
  type CardPhase,
  type CardSnapshot,
} from "./card-checkpoint.ts";
import { isStepCostKnown } from "./pricing.ts";
import { stackPermissions, type StackAgents } from "./roles.ts";
import {
  buildArchitectPrompt,
  buildStackPlannerPrompt,
  buildStackReviewerPrompt,
  parseArchitectDraft,
} from "./stack.ts";
import {
  parseStackPlan,
  PlanCardLimitError,
  renderStackPlanMarkdown,
  serializeStackPlan,
  STACK_PLAN_JSON_PATH,
  STACK_PLAN_PATH,
  validateStackPlan,
  type StackPlan,
} from "./stack-plan.ts";
import type { Executor, PipelineStepDef, StepExecution } from "./types.ts";
import { formatVerdict, parseVerdict, type Verdict } from "./verdict.ts";

/**
 * Phase 2a executor for `flow=stack|stack_strict` cards. It owns only
 * discover/approval/pause: it never touches the board and never starts a
 * planning session (that is phase 2a C7). Every paid session is preceded by a
 * durable `card.json` and each session appends to the ledger.
 */
export interface CardStackTask {
  id: string;
  flow: TaskFlow;
  attempt: number;
  title: string;
  goal: string;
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
  /** Optional per-step model override used only for usage bookkeeping. */
  modelFor?: (step: PipelineStepDef) => string;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (event: CardStackProgress) => void;
  /** Phase 2a guard: any cap is refused before a session until 2c. */
  maxCost?: number;
}

export type CardStackResultStatus =
  | "awaiting_spec"
  | "plan_accepted"
  | "blocked"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface CardStackResult {
  status: CardStackResultStatus;
  /** Absent only when no checkpoint could be read. */
  card: CardCheckpoint | undefined;
  error?: string;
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
const MAX_PHASE_TRANSITIONS = 16;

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

function result(
  status: CardStackResultStatus,
  card: CardCheckpoint | undefined,
  error?: string,
): CardStackResult {
  return error === undefined ? { status, card } : { status, card, error };
}

function blocked(card: CardCheckpoint | undefined, message: string): CardStackResult {
  return result("blocked", card, `invalid_checkpoint: ${message}`);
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

function stepModel(options: CardStackOptions, step: PipelineStepDef, execution: StepExecution): string {
  return (
    execution.model ??
    options.modelFor?.(step) ??
    step.model ??
    "unknown"
  );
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

function persist(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  next: CardCheckpoint,
): CardSnapshot {
  return writeCard(options.projectDir, next, { expectFileHash: snapshot.fileHash });
}

/** Retry normalizes a resumable phase back to running before any session. */
function normalizeResumable(options: CardStackOptions, snapshot: CardSnapshot): CardSnapshot {
  if (!RESUMABLE_STATUSES.has(snapshot.card.status)) return snapshot;
  const normalized = persist(options, snapshot, { ...snapshot.card, status: "running" });
  options.onProgress?.({ type: "phase-change", phase: normalized.card.phase });
  return normalized;
}

function appendSessionUsage(
  options: CardStackOptions,
  snapshot: CardSnapshot,
  step: PipelineStepDef,
  execution: StepExecution,
  role: string,
): CardSnapshot {
  if (!isNonEmpty(execution.sessionID)) return snapshot;
  const next = appendUsage(snapshot.card, {
    role,
    agent: isNonEmpty(execution.agent) ? execution.agent : step.agent,
    model: stepModel(options, step, execution),
    sessionId: execution.sessionID,
    cost: execution.cost,
    costKnown: isStepCostKnown(execution),
    attempt: execution.attempt ?? snapshot.card.attempt,
    phase: snapshot.card.phase,
    state: "complete",
  });
  return persist(options, snapshot, next);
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
): CardStackResult {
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
    const approved = approveSpec(withSpec, options.cardDir, "auto");
    options.onProgress?.({ type: "phase-change", phase: "planning" });
    return result("plan_accepted", approved.card);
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
): CardStackResult {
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
): Promise<CardStackResult> {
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
  const execution = await execute(options, step, card.usage.length);
  const withUsage = appendSessionUsage(options, normalized, step, execution, "architect");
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

function readCurrentSnapshot(options: CardStackOptions): CardSnapshot {
  const snapshot = readCard(options.projectDir, options.stackRun, options.task.id);
  if (snapshot === undefined) {
    throw new CardCheckpointError("invalid_checkpoint", "card.json disappeared during the run");
  }
  return snapshot;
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

  for (let attempt = 0; attempt < 2; attempt++) {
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
    const execution = await execute(options, step, card.usage.length);
    const withUsage = appendSessionUsage(options, current, step, execution, "planner");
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
    } catch (error) {
      if (error instanceof PlanCardLimitError) {
        if (card.planRework === 0 && card.planLimitRework !== true) {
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
  const execution = await execute(options, step, card.usage.length);
  const withUsage = appendSessionUsage(options, current, step, execution, "reviewer");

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
    // One card write: staging 2a parks implementing as blocked, never running.
    const acceptedCard = persist(options, withUsage, {
      ...withUsage.card,
      phase: "implementing",
      status: "blocked",
      plan: planRef(accepted.hash),
    });
    options.onProgress?.({ type: "phase-change", phase: "implementing" });
    return result("plan_accepted", acceptedCard.card);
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

async function dispatch(
  options: CardStackOptions,
  snapshot: CardSnapshot,
): Promise<CardStackResult> {
  let current = snapshot;

  for (let transition = 0; transition < MAX_PHASE_TRANSITIONS; transition++) {
    const card = current.card;
    if (card.status === "cancelled") {
      return result("cancelled", card);
    }
    if (card.phase === "implementing") {
      const normalized = card.status === "running"
        ? persist(options, current, { ...card, status: "blocked" })
        : current;
      return result("plan_accepted", normalized.card);
    }
    if (card.phase === "verifying" || card.phase === "closing") {
      return result("plan_accepted", card);
    }

    let outcome: PhaseOutcome;
    if (card.phase === "awaiting_spec") {
      outcome = runAwaitingSpec(options, current);
    } else if (card.phase === "planning") {
      outcome = await runPlanning(options, current);
    } else if (card.phase === "plan_review") {
      outcome = await runPlanReview(options, current);
    } else {
      const discovered = await runDiscover(options, current);
      if (discovered.status === "plan_accepted" && discovered.card?.phase === "planning") {
        current = readCurrentSnapshot(options);
        continue;
      }
      return discovered;
    }

    if (isAdvance(outcome)) {
      current = outcome.advance;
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
 * Run one phase-2a step of a stack card. Never touches the board; the caller
 * (team/C8) translates the returned status into board transitions.
 */
export async function runCardStack(options: CardStackOptions): Promise<CardStackResult> {
  const invalid = validateOptions(options);
  if (invalid !== undefined) {
    return result("failed", undefined, `invalid_input: ${invalid}`);
  }
  if (options.maxCost !== undefined) {
    let card: CardCheckpoint | undefined;
    try {
      card = readCard(options.projectDir, options.stackRun, options.task.id)?.card;
    } catch {
      card = undefined;
    }
    return result("failed", card, "cost_not_ready");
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

  try {
    return await dispatch(options, snapshot);
  } catch (error) {
    if (error instanceof CardCheckpointError) {
      let card: CardCheckpoint | undefined = snapshot.card;
      try {
        card = readCard(options.projectDir, options.stackRun, options.task.id)?.card ?? card;
      } catch {
        // The checkpoint is already unreadable; return the last known card.
      }
      return result(
        error.code === "invalid_input" ? "failed" : "blocked",
        card,
        `${error.code}: ${error.message}`,
      );
    }
    throw error;
  }
}
