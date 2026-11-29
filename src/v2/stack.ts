import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isCostKnown, isStepCostKnown, preflightCostCap } from "./pricing.ts";
import {
  isRunCostKnown,
  persistRunState,
  runDirFor,
  totalCost,
  writeStepArtifact,
} from "./pipeline.ts";
import { STACK_ROLES, stackPermissions, type StackRole } from "./roles.ts";
import {
  parseStackPlan,
  renderStackPlanMarkdown,
  serializeStackPlan,
  STACK_PLAN_JSON_PATH,
  STACK_PLAN_PATH,
  validateStackPlan,
  type StackPlan,
} from "./stack-plan.ts";
import type { Executor, PipelineStepDef, PlanStep, RunState, StepExecution } from "./types.ts";
import { formatVerdict, parseVerdict, type Verdict } from "./verdict.ts";

export const STACK_SPEC_PATH = "SPEC.md";
const IMPLEMENTATION_PENDING = "stack implementation is not implemented yet (C5)";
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
  agents: Record<StackRole, string>;
}

interface ApprovedStackCore extends StackCore {
  spec: StackSpec;
  questions: string[];
  approval: StackApproval;
}

/** Discriminated stack checkpoint. Implementation cards extend this in C5. */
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
  | (ApprovedStackCore & {
      phase: "implementing";
      plan: StackPlanRef;
      planRework: number;
      acceptedAt: string;
    });

export type StackPhase = StackState["phase"];

export interface RunStackOptions {
  agents: Record<StackRole, string>;
  task: string;
  runId: string;
  projectDir: string;
  workDir: string;
  worktree: boolean;
  baseCommit?: string;
  baseBranch?: string;
  model: string;
  timeoutMs: number;
  maxCost?: number;
  executor: Executor;
  resume?: RunState;
  approveSpec?: boolean;
  modelFor?: (step: PipelineStepDef) => string;
  signal?: AbortSignal;
  onProgress?: (event: StackProgress) => void;
}

export type StackProgress =
  | { type: "discover-start"; attempt: number }
  | { type: "discover-end"; result: StepExecution }
  | { type: "plan-start"; attempt: number }
  | { type: "plan-end"; result: StepExecution }
  | { type: "plan-review-start"; attempt: number }
  | { type: "plan-review-end"; result: StepExecution }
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

function assertRework(value: unknown): asserts value is number {
  if (value !== 0 && value !== 1) {
    throw new Error("stack checkpoint planRework must be 0 or 1");
  }
}

function assertStackState(value: unknown): asserts value is StackState {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error("stack checkpoint has an unsupported version");
  }
  if (!isRecord(value.agents)) throw new Error("stack checkpoint agents are missing");
  for (const role of STACK_ROLES) {
    requiredString(value.agents[role], `stack checkpoint agents.${role}`);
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
    value.phase !== "implementing"
  ) {
    throw new Error(`stack checkpoint has unknown phase "${String(value.phase)}"`);
  }

  assertSpecRef(value.spec);
  assertQuestions(value.questions);
  assertApproval(value.approval);
  assertRework(value.planRework);
  if (value.phase === "planning") {
    if (value.planRework === 1) requiredString(value.reworkFeedback, "stack checkpoint reworkFeedback");
    return;
  }
  assertPlanRef(value.plan);
  if (value.phase === "implementing") {
    requiredString(value.acceptedAt, "stack checkpoint acceptedAt");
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
): string {
  const rework = reworkFeedback
    ? `\n\n## Rework reviewer findings\n\n${reworkFeedback}\n\nИсправь план по этим findings. Верни только исправленный JSON.`
    : "";
  return `Ты выполняешь фазу planning stack pipeline. Преврати утверждённый SPEC в атомарные карточки для implementer.

## Исходная задача

${task}

## Утверждённый SPEC

${specMarkdown}

## Правила

- Только чтение: не изменяй файлы и не запускай команды.
- От 1 до 8 карточек, в линейном порядке. DAG и joins не нужны.
- Каждая карточка должна быть отдельно проверяемой и иметь откат.
- dependsOn может ссылаться только на более раннюю карточку.
- checks — конкретные команды или проверяемые сценарии. Не выдумывай агентов и права.
- Не добавляй работу вне SPEC.${rework}

## Формат ответа

Верни ТОЛЬКО один JSON-объект, без markdown и пояснений:

{"goal":"...","cards":[{"id":"kebab-case","title":"...","why":"...","what":"...","how":["..."],"dependsOn":[],"degradation":"...","checks":["..."],"rollback":"..."}]}`;
}

export function buildStackReviewerPrompt(
  specMarkdown: string,
  planMarkdown: string,
  planHash: string,
): string {
  return `Ты независимо проверяешь PLAN stack pipeline. Не исправляй его и не переходи к реализации.

## Утверждённый SPEC

${specMarkdown}

## PLAN.md

SHA-256: ${planHash}

${planMarkdown}

## Правила

- Только чтение: не изменяй файлы и не запускай команды.
- Проверь соответствие SPEC, полноту acceptance-критериев, атомарность карточек, зависимости, проверки, откат и деградацию.
- Не включай стилистические придирки. Найди реальные дыры.
- Верни ТОЛЬКО один JSON-объект по контракту ниже.

{"verdict":"pass|changes_requested|blocked","findings":[{"severity":"critical|major|minor|info","file":"PLAN.md","line":1,"problem":"...","required_change":"..."}],"evidence":["..."]}

pass требует пустой findings. changes_requested требует хотя бы один actionable finding. blocked требует finding или evidence.`;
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

function readSpec(state: RunState): { text: string; hash: string } {
  if (
    state.stack?.phase !== "awaiting_spec" &&
    state.stack?.phase !== "planning" &&
    state.stack?.phase !== "plan_review" &&
    state.stack?.phase !== "implementing"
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
      stack.phase !== "implementing")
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
  if (state.stack?.phase !== "plan_review" && state.stack?.phase !== "implementing") {
    throw new Error("stack checkpoint has no PLAN to review");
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

function writePlanFiles(workDir: string, plan: StackPlan): string {
  const markdown = renderStackPlanMarkdown(plan);
  writeAtomic(path.join(workDir, STACK_PLAN_JSON_PATH), serializeStackPlan(plan));
  writeAtomic(path.join(workDir, STACK_PLAN_PATH), markdown);
  return hashBytes(Buffer.from(markdown, "utf-8"));
}

function planSteps(plan: StackPlan, agent: string): PlanStep[] {
  return plan.cards.map((card) => ({
    id: card.id,
    agent,
    mode: "change",
    task: `${card.title}: ${card.what}`,
  }));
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
  return { kind: "result", index, result };
}

/** Owns stack checkpoint and transitions; no implementation starts before C5. */
export async function runStack(options: RunStackOptions): Promise<StackResult> {
  const preflightSteps = [
    discoverStep(options.agents.architect),
    plannerStep(options.agents.planner, ""),
    reviewerStep(options.agents.reviewer, ""),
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
    assertStackState(options.resume.stack);
    state = {
      ...options.resume,
      status: "running",
      error: undefined,
      steps: [...options.resume.steps],
    };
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
      status: "running",
      createdAt: now,
      updatedAt: now,
      steps: [],
      stack: { version: 1, phase: "discover", agents: options.agents },
    };
  }

  const finish = (status: RunState["status"], error?: string): StackResult => {
    state.status = status;
    state.error = error;
    persistRunState(runDir, state);
    options.onProgress?.({ type: "run-end", state });
    return { runDir, state };
  };

  if (state.stack?.phase === "awaiting_spec") {
    if (!options.approveSpec) return finish("waiting");
    let current: { text: string; hash: string };
    try {
      current = readSpec(state);
    } catch (error) {
      return finish("blocked", error instanceof Error ? error.message : String(error));
    }
    state.stack = {
      ...state.stack,
      phase: "planning",
      spec: { path: STACK_SPEC_PATH, hash: current.hash },
      approval: { hash: current.hash, approvedAt: new Date().toISOString() },
      planRework: 0,
    };
    options.onProgress?.({ type: "phase-change", phase: "planning" });
    persistRunState(runDir, state);
  }

  if (state.stack?.phase === "planning") {
    let spec: { text: string; hash: string };
    try {
      spec = readApprovedSpec(state);
    } catch (error) {
      return finish("blocked", error instanceof Error ? error.message : String(error));
    }
    const step = plannerStep(
      options.agents.planner,
      buildStackPlannerPrompt(state.task, spec.text, state.stack.reworkFeedback),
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
    } catch (error) {
      result.status = "failed";
      result.error = `planner returned invalid stack plan: ${error instanceof Error ? error.message : String(error)}`;
      writeStepArtifact(runDir, index, step, result);
      return finish("failed", result.error);
    }

    const planHash = writePlanFiles(state.workDir, plan);
    state.plan = planSteps(plan, options.agents.implementer);
    state.stack = {
      ...state.stack,
      phase: "plan_review",
      plan: { path: STACK_PLAN_PATH, hash: planHash },
    };
    writeStepArtifact(runDir, index, step, result);
    options.onProgress?.({ type: "phase-change", phase: "plan_review" });
    persistRunState(runDir, state);
  }

  if (state.stack?.phase === "plan_review") {
    let spec: { text: string; hash: string };
    let checkedPlan: { plan: StackPlan; markdown: string; hash: string };
    try {
      spec = readApprovedSpec(state);
      checkedPlan = readCheckedPlan(state);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    const step = reviewerStep(
      options.agents.reviewer,
      buildStackReviewerPrompt(spec.text, checkedPlan.markdown, checkedPlan.hash),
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
      return finish("blocked", IMPLEMENTATION_PENDING);
    }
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

  if (state.stack?.phase === "implementing") {
    try {
      readApprovedSpec(state);
      readCheckedPlan(state);
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : String(error));
    }
    return finish("blocked", IMPLEMENTATION_PENDING);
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
