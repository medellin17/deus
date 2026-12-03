import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { applyBaseline, runGate } from "./gate.ts";
import { isCostKnown, isStepCostKnown, preflightCostCap } from "./pricing.ts";
import {
  collectDiff,
  formatGateFeedback,
  isRunCostKnown,
  persistRunState,
  runDirFor,
  totalCost,
  writeStepArtifact,
} from "./pipeline.ts";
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
  parseStackPlan,
  PlanCardLimitError,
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
  RunState,
  StepExecution,
} from "./types.ts";
import { formatVerdict, normalizeLegacyVerdict, parseVerdict, type Verdict } from "./verdict.ts";
import { formatImplementerBlock, parseImplementerBlock, type ImplementerBlock } from "./block.ts";

export const STACK_SPEC_PATH = "SPEC.md";
const MAX_SPEC_CHARS = 200_000;
const MAX_STACK_DIFF_CHARS = 30_000;
const MAX_UNTRACKED_FILE_CHARS = 100_000;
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
}

interface ApprovedStackCore extends StackCore {
  spec: StackSpec;
  questions: string[];
  approval: StackApproval;
  /** The oversized-plan rework was already used; reviewer rework stays separate. */
  planLimitRework?: boolean;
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

function assertStackState(value: unknown): asserts value is StackState {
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
- SPEC.md, PLAN.md и plan.json — runner-owned артефакты. Не включай их в diff карточек и не требуй их отсутствия, неизменности или чистого git status: они появляются до реализации и не являются изменениями карточки.
- Не добавляй работу вне SPEC.${rework}

## Формат ответа

Верни ТОЛЬКО один JSON-объект, без markdown и пояснений:

{"goal":"...","cards":[{"id":"kebab-case","title":"...","kind":"mechanical|exploratory","why":"...","what":"...","how":["..."],"dependsOn":[],"degradation":"...","checks":["..."],"rollback":"..."}]}`;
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

const STACK_FINGERPRINT_EXCLUDES = [
  ":(top,exclude).deus",
  ":(top,exclude)SPEC.md",
  ":(top,exclude)PLAN.md",
  ":(top,exclude)plan.json",
] as const;

function stackGit(workDir: string, args: string[]): string {
  return execFileSync("git", ["-C", workDir, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
}

/**
 * Hashes tracked diffs and untracked contents while ignoring runner-owned files.
 * Unlike porcelain status alone, this notices edits to an already modified file.
 */
function stackFingerprint(workDir: string): string | undefined {
  try {
    const excludes = [...STACK_FINGERPRINT_EXCLUDES];
    const head = stackGit(workDir, ["rev-parse", "HEAD"]);
    const status = stackGit(workDir, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
      ...excludes,
    ]);
    const diff = stackGit(workDir, [
      "diff",
      "--binary",
      "--no-color",
      "HEAD",
      "--",
      ".",
      ...excludes,
    ]);
    const untracked = stackGit(workDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ".",
      ...excludes,
    ]);
    const hash = crypto.createHash("sha256").update(head).update(status).update(diff);
    for (const file of untracked.split("\0").filter(Boolean)) {
      const absolute = path.resolve(workDir, file);
      const stat = fs.lstatSync(absolute);
      hash.update(`\0${file}\0${stat.mode}`);
      if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(absolute));
      else if (stat.isFile()) hash.update(fs.readFileSync(absolute));
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

function formatGateEvidence(gate: GateResult): string {
  const lines = [
    `Status: ${gate.status}`,
    gate.baselineStatus ? `Baseline: ${gate.baselineStatus}` : "Baseline: not used",
    ...(gate.warnings ?? []).map((warning) => `Warning: ${warning}`),
  ];
  for (const check of gate.checks) {
    lines.push("", `### ${check.name}: ${check.command}`, `Status: ${check.status}, exit: ${check.exitCode ?? "none"}`);
    if (check.status !== "passed") lines.push(check.output || "(no output)");
  }
  if (gate.error) lines.push("", `Error: ${gate.error}`);
  return lines.join("\n");
}

/** Stack review needs new-file contents too; legacy collectDiff only shows their status. */
function collectStackDiff(workDir: string): string {
  try {
    const excludes = [...STACK_FINGERPRINT_EXCLUDES];
    const status = stackGit(workDir, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
      ...excludes,
    ]).replaceAll("\0", "\n").trim();
    const diff = stackGit(workDir, [
      "diff",
      "--no-color",
      "HEAD",
      "--",
      ".",
      ...excludes,
    ]).trim();
    const untracked = stackGit(workDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ".",
      ...excludes,
    ]);
    const sections: string[] = [];
    if (status) sections.push(`### git status\n${status}`);
    if (diff) sections.push(`### git diff\n${diff}`);
    for (const file of untracked.split("\0").filter(Boolean)) {
      const absolute = path.resolve(workDir, file);
      const stat = fs.lstatSync(absolute);
      let content: string;
      if (stat.isSymbolicLink()) {
        content = `(symlink -> ${fs.readlinkSync(absolute)})`;
      } else if (!stat.isFile()) {
        continue;
      } else if (stat.size > MAX_UNTRACKED_FILE_CHARS) {
        content = `(untracked file omitted: ${stat.size} bytes)`;
      } else {
        const bytes = fs.readFileSync(absolute);
        content = bytes.includes(0)
          ? `(binary file: ${stat.size} bytes)`
          : bytes.toString("utf-8");
      }
      sections.push(`### untracked file: ${file}\n\n${content}`);
    }
    const body = sections.join("\n\n");
    if (!body) return "(no changes)";
    return body.length > MAX_STACK_DIFF_CHARS
      ? `${body.slice(0, MAX_STACK_DIFF_CHARS)}\n\n… diff truncated`
      : body;
  } catch {
    return collectDiff(workDir);
  }
}

function writePlanFiles(workDir: string, plan: StackPlan): string {
  const markdown = renderStackPlanMarkdown(plan);
  writeAtomic(path.join(workDir, STACK_PLAN_JSON_PATH), serializeStackPlan(plan));
  writeAtomic(path.join(workDir, STACK_PLAN_PATH), markdown);
  return hashBytes(Buffer.from(markdown, "utf-8"));
}

/** Card rework returns either a full plan or a strict SPEC conflict report. */
function parseCardPlanResponse(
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

function cardKind(card: StackPlanCard): "mechanical" | "exploratory" {
  return card.kind ?? "exploratory";
}

/** The single route authority: paid after escalation/rework, local for mechanical. */
function cardAgent(
  card: StackPlanCard,
  progress: { cardEscalated?: boolean; cardRework: number },
  agents: StackAgents,
): string {
  if (progress.cardEscalated === true || progress.cardRework > 0) return agents.implementer;
  if (cardKind(card) !== "mechanical") return agents.implementer;
  if (agents.implementerLocal === undefined) {
    throw new Error(`stack plan card "${card.id}" is mechanical but agent "implementer-local" is not available`);
  }
  return agents.implementerLocal;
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
 * Fails before any session when a mechanical card has no executor. The current
 * card is skipped once it is escalated or in verifier rework: it already runs
 * on the paid implementer.
 */
function assertMechanicalAgents(
  plan: StackPlan,
  agents: StackAgents,
  modelExplicit: boolean,
  progress?: { currentCard: number; cardEscalated?: boolean; cardRework: number },
): void {
  for (const [index, card] of plan.cards.entries()) {
    if (cardKind(card) !== "mechanical") continue;
    if (
      progress !== undefined &&
      index === progress.currentCard &&
      (progress.cardEscalated === true || progress.cardRework > 0)
    ) {
      continue;
    }
    if (agents.implementerLocal === undefined) {
      throw new Error(
        `stack plan card "${card.id}" is mechanical but agent "${IMPLEMENTER_LOCAL}" is not available`,
      );
    }
    if (agents.implementerLocalModel === undefined && !modelExplicit) {
      throw new Error(
        `stack plan card "${card.id}" is mechanical but agent "${IMPLEMENTER_LOCAL}" has no model; ` +
          `set its model or pass --model`,
      );
    }
  }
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

function cardArtifactStem(index: number, cardId: string): string {
  return `card-${String(index + 1).padStart(2, "0")}-${cardId}`;
}

function writeCardDiffArtifact(
  runDir: string,
  index: number,
  card: StackPlanCard,
  result: StepExecution,
  gate: GateResult,
  diff: string,
): string {
  const name = `${cardArtifactStem(index, card.id)}-diff.md`;
  fs.writeFileSync(
    path.join(runDir, name),
    `${[
      `# Card ${index + 1} diff — ${card.id}`,
      "",
      `- Implementer: \`${result.agent}\``,
      `- Model: \`${result.model ?? "unknown"}\``,
      `- Session: \`${result.sessionID || "none"}\``,
      `- Gate: **${gate.status}**`,
      gate.baselineStatus ? `- Baseline: **${gate.baselineStatus}**` : undefined,
      "",
      "## Diff evidence",
      "",
      diff,
    ].filter((line): line is string => line !== undefined).join("\n")}\n`,
    "utf-8",
  );
  return name;
}

function writeCardVerificationArtifact(
  runDir: string,
  index: number,
  card: StackPlanCard,
  result: StepExecution,
  verdict: Verdict,
  gate: GateResult,
  diffArtifact: string,
): string {
  const name = `${cardArtifactStem(index, card.id)}-verification.md`;
  fs.writeFileSync(
    path.join(runDir, name),
    `${[
      `# Card ${index + 1} verification — ${card.id}`,
      "",
      `- Verifier: \`${result.agent}\``,
      `- Role: \`${result.role ?? "verifier"}\``,
      `- Model: \`${result.model ?? "unknown"}\``,
      `- Session: \`${result.sessionID || "none"}\``,
      `- Gate: **${gate.status}**`,
      gate.baselineStatus ? `- Baseline: **${gate.baselineStatus}**` : undefined,
      `- Diff evidence: [${diffArtifact}](${diffArtifact})`,
      "",
      formatVerdict(verdict),
      "",
      "## Gate evidence",
      "",
      formatGateEvidence(gate),
    ].filter((line): line is string => line !== undefined).join("\n")}\n`,
    "utf-8",
  );
  return name;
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
    assertStackState(options.resume.stack);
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
  ): Promise<
    | { kind: "ready"; result: StepExecution; gate: GateResult; diff: string }
    | { kind: "blocked"; result: StepExecution; report: ImplementerBlock }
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
        options.onProgress?.({ type: "gate-start", step, attempt: result.attempt ?? 1 });
        const current = await runGate(checks, state.workDir, {
          timeoutMs: options.checkTimeoutMs,
          stopOnFirstFailure: effectiveBaseline()?.status !== "failed",
          signal: options.signal,
        });
        result.gate = applyBaseline(effectiveBaseline(), current);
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
    } catch (error) {
      if (error instanceof PlanCardLimitError && state.stack.phase === "planning") {
        result.status = "failed";
        result.error = `planner returned too many cards: ${error.message}`;
        writeStepArtifact(runDir, index, step, result);
        if (state.stack.planRework === 0 && state.stack.planLimitRework !== true) {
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

  if (state.stack?.phase === "plan_review") {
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
      state.stack = {
        ...state.stack,
        currentCard: 0,
        cardRework: 0,
        cardPlanRework: 0,
        gateAttempt: 0,
        preCardFingerprint: stackFingerprint(state.workDir),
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
    const outcome = await runChangeStep(step, progress.gateFeedback ?? "");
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
    state.stack = {
      ...state.stack,
      phase: lastCard ? "closing" : "implementing",
      currentCard: lastCard ? progress.currentCard : progress.currentCard + 1,
      cardRework: 0,
      cardPlanRework: 0,
      cardEscalated: false,
      verifiedPlanHash: undefined,
      gateAttempt: 0,
      preCardFingerprint: stackFingerprint(state.workDir),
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
