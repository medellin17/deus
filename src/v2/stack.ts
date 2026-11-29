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
import type { Executor, PipelineStepDef, RunState, StepExecution } from "./types.ts";

export const STACK_SPEC_PATH = "SPEC.md";
const PLANNING_PENDING = "stack planning is not implemented yet (C4)";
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

interface StackCore {
  version: 1;
  agents: Record<StackRole, string>;
}

/** Discriminated stack checkpoint. Later cards extend this union in C4–C5. */
export type StackState =
  | (StackCore & { phase: "discover" })
  | (StackCore & {
      phase: "awaiting_spec";
      spec: StackSpec;
      questions: string[];
    })
  | (StackCore & {
      phase: "planning";
      spec: StackSpec;
      questions: string[];
      approval: StackApproval;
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
  | { type: "discover-start" }
  | { type: "discover-end"; result: StepExecution }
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

function assertStackState(value: unknown): asserts value is StackState {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error("stack checkpoint has an unsupported version");
  }
  if (!isRecord(value.agents)) throw new Error("stack checkpoint agents are missing");
  for (const role of STACK_ROLES) {
    requiredString(value.agents[role], `stack checkpoint agents.${role}`);
  }

  if (value.phase === "discover") return;
  if (value.phase !== "awaiting_spec" && value.phase !== "planning") {
    throw new Error(`stack checkpoint has unknown phase "${String(value.phase)}"`);
  }
  if (
    !isRecord(value.spec) ||
    value.spec.path !== STACK_SPEC_PATH ||
    !isHash(value.spec.hash)
  ) {
    throw new Error("stack checkpoint SPEC reference is invalid");
  }
  if (!Array.isArray(value.questions) || value.questions.length > MAX_QUESTIONS) {
    throw new Error("stack checkpoint questions are invalid");
  }
  for (const [index, question] of value.questions.entries()) {
    if (typeof question !== "string" || question.trim().length === 0) {
      throw new Error(`stack checkpoint questions[${index}] is invalid`);
    }
  }
  if (value.phase === "planning") {
    if (
      !isRecord(value.approval) ||
      !isHash(value.approval.hash) ||
      typeof value.approval.approvedAt !== "string" ||
      value.approval.approvedAt.length === 0
    ) {
      throw new Error("stack checkpoint SPEC approval is invalid");
    }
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

function discoverStep(agent: string): PipelineStepDef {
  return {
    id: "discover",
    agent,
    task: buildArchitectPrompt(""),
    permissions: stackPermissions("architect"),
  };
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

function readApprovedSpec(state: RunState): string {
  if (state.stack?.phase !== "awaiting_spec" && state.stack?.phase !== "planning") {
    throw new Error("stack checkpoint has no SPEC to approve");
  }
  const file = path.join(state.workDir, state.stack.spec.path);
  if (!fs.existsSync(file)) throw new Error(`approved SPEC file is missing: ${file}`);
  const bytes = fs.readFileSync(file);
  if (bytes.toString("utf-8").trim().length === 0) {
    throw new Error(`approved SPEC file is empty: ${file}`);
  }
  return hashBytes(bytes);
}

/**
 * Owns the stack checkpoint and phase transitions. C3 implements discover and
 * explicit SPEC approval; planning is persisted as the next phase for C4.
 */
export async function runStack(options: RunStackOptions): Promise<StackResult> {
  const architectStep = discoverStep(options.agents.architect);
  const discoverModel = options.modelFor?.(architectStep) ?? options.model;
  preflightCostCap(options.maxCost, [discoverModel], "stack discover");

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

    let currentHash: string;
    try {
      currentHash = readApprovedSpec(state);
    } catch (error) {
      return finish("blocked", error instanceof Error ? error.message : String(error));
    }
    state.stack = {
      ...state.stack,
      phase: "planning",
      spec: { path: STACK_SPEC_PATH, hash: currentHash },
      approval: { hash: currentHash, approvedAt: new Date().toISOString() },
    };
    options.onProgress?.({ type: "phase-change", phase: "planning" });
    return finish("blocked", PLANNING_PENDING);
  }

  if (state.stack?.phase === "planning") {
    try {
      const currentHash = readApprovedSpec(state);
      if (currentHash !== state.stack.approval.hash || currentHash !== state.stack.spec.hash) {
        return finish("blocked", "SPEC.md changed after approval; restore it or start a new stack run");
      }
    } catch (error) {
      return finish("blocked", error instanceof Error ? error.message : String(error));
    }
    return finish("blocked", PLANNING_PENDING);
  }

  if (state.stack?.phase !== "discover") {
    throw new Error("unsupported stack checkpoint phase");
  }
  if (options.signal?.aborted) return finish("interrupted", "run interrupted");

  const existingIndex = state.steps.findIndex((step) => step.stepId === "discover");
  const index = existingIndex === -1 ? state.steps.length : existingIndex;
  const existing = state.steps[index];
  const priorCost = existing ? (existing.cost ?? 0) + (existing.priorCost ?? 0) : 0;
  const priorCostKnown = existing ? isStepCostKnown(existing) : true;

  if (options.maxCost !== undefined) {
    if (!isRunCostKnown(state) || !priorCostKnown) {
      return finish("failed", "checkpoint cost is unknown; --max-cost cannot be enforced safely");
    }
    if (totalCost(state) >= options.maxCost) {
      return finish(
        "failed",
        `cost cap reached before stack discover: ~$${totalCost(state).toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
      );
    }
  }

  const step: PipelineStepDef = {
    ...architectStep,
    task: buildArchitectPrompt(state.task),
  };
  options.onProgress?.({ type: "discover-start" });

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
    return finish(
      options.signal?.aborted ? "interrupted" : "failed",
      error instanceof Error ? error.message : String(error),
    );
  }

  result.role = "architect";
  result.attempt = existing ? (existing.attempt ?? 1) + 1 : 1;
  result.costKnown = isCostKnown(result);
  result.priorCost = priorCost;
  result.priorCostKnown = priorCostKnown;
  state.steps[index] = result;
  options.onProgress?.({ type: "discover-end", result });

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
  if (result.status !== "succeeded") {
    writeStepArtifact(runDir, index, step, result, result.attempt && result.attempt > 1 ? `-attempt-${result.attempt}` : "");
    return finish(options.signal?.aborted ? "interrupted" : "failed", result.error ?? "architect failed");
  }

  let draft: ArchitectDraft;
  try {
    draft = parseArchitectDraft(result.text);
  } catch (error) {
    result.status = "failed";
    result.error = `architect returned invalid SPEC draft: ${error instanceof Error ? error.message : String(error)}`;
    state.steps[index] = result;
    writeStepArtifact(runDir, index, step, result);
    return finish("failed", result.error);
  }

  writeAtomic(path.join(state.workDir, STACK_SPEC_PATH), draft.specMarkdown);
  state.steps[index] = result;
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
