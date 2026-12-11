import { createHash } from "node:crypto";

import { FanoutCheckpointError } from "./fanout.ts";
import { parseStackPlan, renderStackPlanMarkdown, type StackPlan } from "./stack-plan.ts";
import { stripJsonFence } from "./verdict.ts";

/** Pending marker for plan fan-out candidate slots (P13); never the mode-A marker. */
export const PLAN_FANOUT_PENDING_ERROR = "plan fanout node pending";

/** In-flight marker for the plan fan-out judge slot. */
export const PLAN_FANOUT_JUDGE_INFLIGHT_ERROR = "plan fanout judge in-flight";

/**
 * Fixed per-index candidate accents (PLAN §1.7, SPEC §4.2/Q4): exactly one
 * accent per possible candidate index. Index 0 is empty, so its prompt stays
 * byte-identical to the single-planner prompt.
 */
export const PLAN_FANOUT_ACCENTS: readonly string[] = [
  "",
  "Акцент: минимальность и откат. Предпочитай меньшие карточки; для каждой карточки явно продумай откат.",
  "Акцент: проверяемость. Сделай checks максимально конкретными; каждая карточка должна проверяться независимо от остальных.",
  "Акцент: риски и деградация. Для каждой карточки явно опиши поведение при частичном провале и fallback-пути.",
  "Акцент: декомпозиция. Одна неопределённость на exploratory-карточку; зависимости минимальны и обоснованы.",
];

/** One strict judge score: four integer criteria `0..5`; the total is computed by code. */
export interface PlanJudgeScore {
  index: number;
  specCoverage: number;
  atomicity: number;
  verifiability: number;
  riskAndRollback: number;
  comment: string;
}

/** Deterministic outcome of `selectPlanWinner` (PLAN §1.7/P6). */
export interface PlanFanoutSelection {
  totals: Record<number, number>;
  winner: number;
  tieBreak: "unique" | "lowest-index";
}

/** Lifecycle of one candidate node; `done` means the session reached a terminal state. */
export type PlanFanoutNodeState = "pending" | "inflight" | "done";

/** One candidate row of the active manifest; `valid` exists only on `done` nodes. */
export interface PlanFanoutManifestNode {
  index: number;
  /** Step id of the candidate slot, e.g. `plan-g1-node-0`. */
  stepId: string;
  accent: string;
  state: PlanFanoutNodeState;
  valid?: boolean;
  invalidReason?: string;
}

/** Judge accounting kept beside the manifest; present exactly in `judging|selected`. */
export interface PlanFanoutJudge {
  stepId: string;
  model: string;
  attempt: number;
  sessionID: string;
  cost: number;
  costKnown: boolean;
}

/** Hashes captured before the candidate wave starts. */
export interface PlanFanoutHashes {
  spec: string;
}

/** Checkpoint of one active plan fan-out wave (PLAN §1.1/P3). */
export interface PlanFanoutManifest {
  generation: number;
  n: number;
  select: "rubric";
  nodes: PlanFanoutManifestNode[];
  status: "planned" | "running" | "judging" | "selected";
  hashBefore: PlanFanoutHashes;
  judge?: PlanFanoutJudge;
  scores?: PlanJudgeScore[];
  winner?: number;
  tieBreak?: "unique" | "lowest-index";
  selectedAt?: string;
}

/** One candidate row retained in `lastPlanFanout` after the manifest is cleared. */
export interface PlanFanoutSummaryNode {
  index: number;
  accent: string;
  valid: boolean;
  invalidReason?: string;
  total?: number;
  cost: number;
  costKnown: boolean;
  model: string;
  sessionID: string;
}

/** Completed-wave summary used to render `run.md` after manifest cleanup (PLAN §1.1). */
export interface PlanFanoutSummary {
  generation: number;
  n: number;
  specHash: string;
  nodes: PlanFanoutSummaryNode[];
  scores: PlanJudgeScore[];
  winner: number;
  tieBreak: "unique" | "lowest-index";
}

/** One valid candidate handed to the judge. */
export interface PlanJudgeCandidate {
  index: number;
  plan: StackPlan;
}

/** The accent assigned to a candidate index; fails closed outside `0..4`. */
export function formatPlanAccent(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= PLAN_FANOUT_ACCENTS.length) {
    throw new Error(
      `plan fanout accent index must be an integer 0..${PLAN_FANOUT_ACCENTS.length - 1}, got ${String(index)}`,
    );
  }
  return PLAN_FANOUT_ACCENTS[index];
}

/**
 * Prompt block for one candidate: empty for index 0 (byte-identical single
 * prompt), otherwise exactly one accent line.
 */
export function planAccentBlock(index: number): string {
  const accent = formatPlanAccent(index);
  return accent === "" ? "" : `\n\nАкцент кандидата: ${accent}`;
}

/**
 * Judge prompt: the approved SPEC plus every valid candidate as canonical
 * JSON, the rubric and the strict reply format. It never asks the judge to
 * name a choice — the code computes it from the returned scores.
 */
export function buildPlanJudgePrompt(
  specMarkdown: string,
  candidates: readonly PlanJudgeCandidate[],
): string {
  const rendered = candidates
    .map(
      (candidate) =>
        `### Кандидат ${candidate.index}\n\n\`\`\`json\n${JSON.stringify(candidate.plan, null, 2)}\n\`\`\``,
    )
    .join("\n\n");
  return [
    "Ты — судья планов. Оцени каждого кандидата по рубрике ниже и верни только строгие баллы.",
    "Не придумывай и не пропускай кандидатов: оцени каждого ровно один раз.",
    "",
    "## Утверждённый SPEC",
    "",
    specMarkdown,
    "",
    "## Кандидаты",
    "",
    rendered,
    "",
    "## Рубрика",
    "",
    "- `specCoverage` — все блоки приёмки SPEC отображены; non-goals не нарушены. 5 — полное покрытие + non-goals; 3 — основной путь, edge-критерии провисают; 0 — ядро SPEC не покрыто.",
    "- `atomicity` — карточка = одна сессия implementer'а; mechanical 1–3 файла; exploratory — одна неопределённость; `dependsOn` ацикличен и обоснован. 5 — всё атомарно и обосновано; 3 — есть 1–2 крупные/искусственно дробные карточки; 0 — карточки неисполнимы/зависимости цикличны.",
    "- `verifiability` — `checks` конкретны, запускаемы, независимы, с ожидаемым результатом. 5 — каждая карточка проверяема отдельно; 3 — часть проверок общая/неконкретная; 0 — проверок нет или они декларативны.",
    "- `riskAndRollback` — `degradation` и `rollback` конкретны для каждой карточки. 5 — провал/откат продуманы; 3 — общие формулировки; 0 — откат/деградация фиктивны.",
    "",
    "Шкала каждого критерия: 5 — отлично, 4 — хорошо с мелкими пробелами, 3 — приемлемо с видимыми пробелами, 2 — слабо, 1 — крупные пробелы, 0 — непригодно.",
    "",
    "## Формат ответа",
    "",
    "Верни ровно один JSON-объект (допустим один блок ```json вокруг него), без прозы вокруг:",
    "",
    '{"scores":[{"index":0,"specCoverage":4,"atomicity":4,"verifiability":3,"riskAndRollback":4,"comment":"..."}]}',
    "",
    "Требования: top-level ключ только `scores`; в каждой записи ровно поля `index`, `specCoverage`, `atomicity`, `verifiability`, `riskAndRollback`, `comment` (поле `total` запрещено — сумму считает код); каждый балл — целое `0..5`; `comment` — непустая одна строка не длиннее 500 символов.",
    "",
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireScore(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 5) {
    throw new Error(`${where} must be an integer 0..5`);
  }
  return value;
}

const SCORE_KEYS = [
  "index",
  "specCoverage",
  "atomicity",
  "verifiability",
  "riskAndRollback",
  "comment",
] as const;

/**
 * Strict, fail-closed parser for judge output (PLAN §1.7/P5). One optional
 * json fence is allowed; prose around the object, extra/missing keys (a
 * `total` field included) or a wrong record set is an error. The result is
 * sorted by `index`.
 */
export function parsePlanJudgeScores(
  text: string,
  validIndices: readonly number[],
): PlanJudgeScore[] {
  if (validIndices.length === 0) {
    throw new Error("judge scores require at least one valid candidate index");
  }
  const valid = new Set<number>();
  for (const index of validIndices) {
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(`valid candidate index must be a non-negative integer, got ${String(index)}`);
    }
    if (valid.has(index)) throw new Error(`valid candidate index ${index} is duplicated`);
    valid.add(index);
  }

  const body = stripJsonFence(text);
  if (!body.startsWith("{") || !body.endsWith("}")) {
    throw new Error("judge scores must be one JSON object, optionally in one json fence");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw new Error(
      `judge scores are invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(raw)) throw new Error("judge scores must be a JSON object");
  const topLevel = Object.keys(raw);
  if (topLevel.length !== 1 || topLevel[0] !== "scores") {
    throw new Error('judge scores must contain only the "scores" key');
  }
  if (!Array.isArray(raw.scores)) throw new Error("judge scores.scores must be an array");
  if (raw.scores.length !== valid.size) {
    throw new Error(
      `judge scores must contain exactly one record per valid candidate (${valid.size}), got ${raw.scores.length}`,
    );
  }

  const seen = new Set<number>();
  const scores = raw.scores.map((item, position): PlanJudgeScore => {
    const where = `scores[${position}]`;
    if (!isRecord(item)) throw new Error(`${where} must be an object`);
    const keys = Object.keys(item);
    if (
      keys.length !== SCORE_KEYS.length ||
      SCORE_KEYS.some((key) => !Object.prototype.hasOwnProperty.call(item, key))
    ) {
      throw new Error(
        `${where} must contain exactly {${SCORE_KEYS.join(", ")}}`,
      );
    }
    const index = item.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      throw new Error(`${where}.index must be a non-negative integer`);
    }
    if (!valid.has(index)) throw new Error(`${where}.index ${index} is not a valid candidate`);
    if (seen.has(index)) throw new Error(`${where}.index ${index} is duplicated`);
    seen.add(index);
    const comment = item.comment;
    if (
      typeof comment !== "string" ||
      comment.trim().length === 0 ||
      comment.length > 500 ||
      /[\r\n]/.test(comment)
    ) {
      throw new Error(`${where}.comment must be one non-empty line of at most 500 characters`);
    }
    return {
      index,
      specCoverage: requireScore(item.specCoverage, `${where}.specCoverage`),
      atomicity: requireScore(item.atomicity, `${where}.atomicity`),
      verifiability: requireScore(item.verifiability, `${where}.verifiability`),
      riskAndRollback: requireScore(item.riskAndRollback, `${where}.riskAndRollback`),
      comment,
    };
  });
  for (const index of valid) {
    if (!seen.has(index)) throw new Error(`judge scores are missing candidate ${index}`);
  }
  return scores.sort((a, b) => a.index - b.index);
}

/**
 * Pure winner choice (PLAN §1.7/P6): the highest total wins, ties go to the
 * smallest index. The input is not mutated and its order does not matter.
 */
export function selectPlanWinner(
  scores: readonly PlanJudgeScore[],
): PlanFanoutSelection {
  if (scores.length === 0) throw new Error("cannot select a winner without judge scores");

  const sorted = [...scores].sort((a, b) => a.index - b.index);
  const totals: Record<number, number> = {};
  let winner = sorted[0].index;
  let best = -1;
  let tied = false;
  for (const score of sorted) {
    if (Object.prototype.hasOwnProperty.call(totals, score.index)) {
      throw new Error(`judge score for candidate ${score.index} is duplicated`);
    }
    const total =
      score.specCoverage + score.atomicity + score.verifiability + score.riskAndRollback;
    totals[score.index] = total;
    if (total > best) {
      best = total;
      winner = score.index;
      tied = false;
    } else if (total === best) {
      tied = true;
    }
  }
  return { totals, winner, tieBreak: tied ? "lowest-index" : "unique" };
}

/** Minimal slot shape the manifest assertions need; `StepExecution` satisfies it. */
export interface PlanFanoutSlotLike {
  stepId: string;
  status?: string;
  text?: string;
}

function checkpointError(message: string): FanoutCheckpointError {
  return new FanoutCheckpointError(message);
}

function isHash256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function requireInt(value: unknown, where: string, min: number, max?: number): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    (max !== undefined && value > max)
  ) {
    throw checkpointError(`${where} must be an integer >= ${min}${max !== undefined ? ` and <= ${max}` : ""}`);
  }
  return value;
}

function requireNonEmptyString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw checkpointError(`${where} must be a non-empty string`);
  }
  return value;
}

/**
 * Canonical stored scores: strict record shape (via `parsePlanJudgeScores`),
 * ascending indices, every index inside the valid set, and a winner/tie-break
 * that code recomputes to exactly the stored values.
 */
function requireSelection(
  value: unknown,
  validIndices: ReadonlySet<number>,
  where: string,
): PlanFanoutSelection & { scores: PlanJudgeScore[] } {
  if (!Array.isArray(value) || value.length === 0) {
    throw checkpointError(`${where} must be a non-empty array`);
  }
  const indices: number[] = [];
  for (const [position, item] of value.entries()) {
    if (!isRecord(item) || typeof item.index !== "number") {
      throw checkpointError(`${where}[${position}] must be a score record with a numeric index`);
    }
    indices.push(item.index);
  }
  for (let position = 1; position < indices.length; position += 1) {
    if (indices[position] <= indices[position - 1]) {
      throw checkpointError(`${where} must be canonical (strictly ascending by index)`);
    }
  }
  let scores: PlanJudgeScore[];
  try {
    scores = parsePlanJudgeScores(JSON.stringify({ scores: value }), indices);
  } catch (error) {
    throw checkpointError(`${where} is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const index of indices) {
    if (!validIndices.has(index)) {
      throw checkpointError(`${where} contains index ${index} outside the valid candidates`);
    }
  }
  return { ...selectPlanWinner(scores), scores };
}

/**
 * Structural validation of an active plan fan-out manifest (PLAN C4). Fails
 * closed on any unknown shape; when slots are supplied, the winner slot must
 * still parse into a valid plan (and match `planHash` when one is given, i.e.
 * the written PLAN.md hash of `state.stack.plan`).
 */
export function assertPlanFanoutManifest(
  value: unknown,
  steps?: readonly PlanFanoutSlotLike[],
  planHash?: string,
): asserts value is PlanFanoutManifest {
  if (!isRecord(value)) throw checkpointError("plan fan-out manifest must be an object");
  const generation = requireInt(value.generation, "plan fan-out manifest.generation", 1);
  const n = requireInt(value.n, "plan fan-out manifest.n", 2, 5);
  if (value.select !== "rubric") {
    throw checkpointError('plan fan-out manifest.select must be "rubric"');
  }
  if (!Array.isArray(value.nodes) || value.nodes.length !== n) {
    throw checkpointError("plan fan-out manifest.nodes must contain exactly n nodes");
  }
  const validIndices = new Set<number>();
  let allDone = true;
  value.nodes.forEach((node, position) => {
    const where = `plan fan-out manifest.nodes[${position}]`;
    if (!isRecord(node)) throw checkpointError(`${where} must be an object`);
    const index = requireInt(node.index, `${where}.index`, 0);
    if (index !== position) throw checkpointError(`${where}.index must equal ${position}`);
    if (node.stepId !== `plan-g${generation}-node-${index}`) {
      throw checkpointError(`${where}.stepId must be plan-g${generation}-node-${index}`);
    }
    if (node.accent !== formatPlanAccent(index)) {
      throw checkpointError(`${where}.accent does not match the accent for index ${index}`);
    }
    if (node.state !== "pending" && node.state !== "inflight" && node.state !== "done") {
      throw checkpointError(`${where}.state is invalid`);
    }
    if (node.state !== "done") allDone = false;
    if (node.valid !== undefined) {
      if (typeof node.valid !== "boolean") throw checkpointError(`${where}.valid must be a boolean`);
      if (node.state !== "done") throw checkpointError(`${where}.valid exists only on done nodes`);
      if (node.valid === true) validIndices.add(index);
    }
    if (node.invalidReason !== undefined && typeof node.invalidReason !== "string") {
      throw checkpointError(`${where}.invalidReason must be a string`);
    }
  });
  if (
    value.status !== "planned" &&
    value.status !== "running" &&
    value.status !== "judging" &&
    value.status !== "selected"
  ) {
    throw checkpointError("plan fan-out manifest.status is invalid");
  }
  const status = value.status as PlanFanoutManifest["status"];
  // PLAN §1.1(г): from `judging` candidates never run again, so by then the
  // wave is terminal (every node `done` — a failed session is `done` with
  // `valid=false`) with at least one valid candidate. Anything else is an
  // ambiguous checkpoint and fails closed here, before any paid session.
  if ((status === "judging" || status === "selected") && (!allDone || validIndices.size === 0)) {
    throw checkpointError(
      `plan fan-out manifest in ${status} must have all nodes done and at least one valid candidate`,
    );
  }
  if (!isRecord(value.hashBefore) || !isHash256(value.hashBefore.spec)) {
    throw checkpointError("plan fan-out manifest.hashBefore.spec must be a SHA-256 hex string");
  }

  const hasJudge = value.judge !== undefined;
  if (hasJudge !== (status === "judging" || status === "selected")) {
    throw checkpointError(`plan fan-out manifest.judge must exist exactly in judging|selected, not ${status}`);
  }
  if (hasJudge) {
    const judge = value.judge;
    const where = "plan fan-out manifest.judge";
    if (!isRecord(judge)) throw checkpointError(`${where} must be an object`);
    if (judge.stepId !== `plan-g${generation}-judge`) {
      throw checkpointError(`${where}.stepId must be plan-g${generation}-judge`);
    }
    requireNonEmptyString(judge.model, `${where}.model`);
    requireInt(judge.attempt, `${where}.attempt`, 1);
    if (typeof judge.sessionID !== "string") throw checkpointError(`${where}.sessionID must be a string`);
    if (typeof judge.cost !== "number" || !Number.isFinite(judge.cost) || judge.cost < 0) {
      throw checkpointError(`${where}.cost must be a finite non-negative number`);
    }
    if (typeof judge.costKnown !== "boolean") throw checkpointError(`${where}.costKnown must be a boolean`);
    if (judge.sessionID === "" && !(judge.cost === 0 && judge.costKnown === false)) {
      throw checkpointError(`${where} with an empty sessionID must have cost 0 and costKnown=false`);
    }
  }

  const hasScores = value.scores !== undefined;
  const hasWinner = value.winner !== undefined;
  const hasTieBreak = value.tieBreak !== undefined;
  if (hasScores !== hasWinner || hasWinner !== hasTieBreak || hasScores !== (status === "selected")) {
    throw checkpointError(
      "plan fan-out manifest scores/winner/tieBreak must exist exactly when status is selected",
    );
  }
  if (value.selectedAt !== undefined) requireNonEmptyString(value.selectedAt, "plan fan-out manifest.selectedAt");

  if (status === "selected") {
    const selection = requireSelection(value.scores, validIndices, "plan fan-out manifest.scores");
    const winner = requireInt(value.winner, "plan fan-out manifest.winner", 0);
    if (winner !== selection.winner) {
      throw checkpointError(
        `plan fan-out manifest.winner ${winner} does not match recomputed winner ${selection.winner}`,
      );
    }
    if (value.tieBreak !== selection.tieBreak) {
      throw checkpointError(`plan fan-out manifest.tieBreak ${String(value.tieBreak)} does not match recomputed ${selection.tieBreak}`);
    }
    if (steps !== undefined) {
      const winnerStepId = `plan-g${generation}-node-${winner}`;
      const slot = steps.find((step) => step.stepId === winnerStepId);
      if (slot === undefined || slot.status !== "succeeded" || typeof slot.text !== "string") {
        throw checkpointError(`plan fan-out winner slot is missing or not succeeded: ${winnerStepId}`);
      }
      let winnerPlan: StackPlan;
      try {
        winnerPlan = parseStackPlan(slot.text);
      } catch (error) {
        throw checkpointError(
          `plan fan-out winner slot does not parse: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (planHash !== undefined) {
        const digest = createHash("sha256").update(renderStackPlanMarkdown(winnerPlan), "utf8").digest("hex");
        if (digest !== planHash) {
          throw checkpointError("plan fan-out winner slot hash does not match the written PLAN.md hash");
        }
      }
    }
  }
}

/**
 * Generation invariant (PLAN §1.1): an active manifest's generation equals the
 * counter, and a completed-wave summary (when present) is that same counter.
 * The counter alone never proves a slot is evidence — see
 * `assertNoOrphanPlanFanoutSlots`.
 */
export function assertPlanFanoutGeneration(
  manifest: PlanFanoutManifest | undefined,
  counter: number | undefined,
  summary: PlanFanoutSummary | undefined,
): void {
  if (counter !== undefined) requireInt(counter, "stack checkpoint planFanoutGeneration", 0);
  if (manifest !== undefined && counter !== manifest.generation) {
    throw checkpointError(
      `plan fan-out manifest generation ${manifest.generation} does not equal planFanoutGeneration ${String(counter)}`,
    );
  }
  if (summary !== undefined && counter !== summary.generation) {
    throw checkpointError(
      `plan fan-out summary generation ${summary.generation} does not equal planFanoutGeneration ${String(counter)}`,
    );
  }
}

/** The manifest owns exactly the slots of its generation — no gaps, no extras, no duplicates. */
export function assertPlanFanoutNodeSlots(
  manifest: PlanFanoutManifest,
  steps: readonly PlanFanoutSlotLike[],
): void {
  const prefix = `plan-g${manifest.generation}-`;
  const seen = new Set<string>();
  for (const step of steps) {
    if (!step.stepId.startsWith(prefix)) continue;
    if (seen.has(step.stepId)) {
      throw checkpointError(`plan fan-out checkpoint has a duplicate slot: ${step.stepId}`);
    }
    seen.add(step.stepId);
  }
  const expected = new Set(manifest.nodes.map((node) => node.stepId));
  for (const stepId of expected) {
    if (!seen.has(stepId)) throw checkpointError(`plan fan-out manifest node slot is missing: ${stepId}`);
  }
  for (const stepId of seen) {
    if (stepId.startsWith(`${prefix}node-`) && !expected.has(stepId)) {
      throw checkpointError(`plan fan-out checkpoint has an unexpected node slot: ${stepId}`);
    }
  }
  const judgeStepId = `plan-g${manifest.generation}-judge`;
  const judgeSlots = steps.filter((step) => step.stepId === judgeStepId).length;
  if (manifest.status === "judging" || manifest.status === "selected") {
    if (judgeSlots !== 1) {
      throw checkpointError(`plan fan-out checkpoint must have exactly one judge slot: ${judgeStepId}`);
    }
  } else if (judgeSlots !== 0) {
    throw checkpointError(`plan fan-out checkpoint has a judge slot before judging: ${judgeStepId}`);
  }
}

const PLAN_FANOUT_SLOT = /^plan-g(\d+)-(?:node-\d+|judge)$/;

/**
 * Without a manifest, a `plan-g<gen>-*` slot is evidence only of the completed
 * wave in `lastPlanFanout` (`gen <= summary.generation`). A newer generation
 * has no owner and must not pass as evidence of a lost active wave.
 */
export function assertNoOrphanPlanFanoutSlots(
  steps: readonly PlanFanoutSlotLike[],
  summary: PlanFanoutSummary | undefined,
): void {
  const maxGeneration = summary?.generation ?? 0;
  for (const step of steps) {
    const match = PLAN_FANOUT_SLOT.exec(step.stepId);
    if (match === null) continue;
    if (Number(match[1]) > maxGeneration) {
      throw checkpointError(`plan fan-out checkpoint has a slot without a manifest: ${step.stepId}`);
    }
  }
}

/** Structural validation of the completed-wave summary (`lastPlanFanout`). */
export function assertPlanFanoutSummary(
  value: unknown,
): asserts value is PlanFanoutSummary {
  if (!isRecord(value)) throw checkpointError("plan fan-out summary must be an object");
  requireInt(value.generation, "plan fan-out summary.generation", 1);
  const n = requireInt(value.n, "plan fan-out summary.n", 2, 5);
  if (!isHash256(value.specHash)) {
    throw checkpointError("plan fan-out summary.specHash must be a SHA-256 hex string");
  }
  if (!Array.isArray(value.nodes) || value.nodes.length !== n) {
    throw checkpointError("plan fan-out summary.nodes must contain exactly n nodes");
  }
  const validIndices = new Set<number>();
  value.nodes.forEach((node, position) => {
    const where = `plan fan-out summary.nodes[${position}]`;
    if (!isRecord(node)) throw checkpointError(`${where} must be an object`);
    const index = requireInt(node.index, `${where}.index`, 0);
    if (index !== position) throw checkpointError(`${where}.index must equal ${position}`);
    if (node.accent !== formatPlanAccent(index)) {
      throw checkpointError(`${where}.accent does not match the accent for index ${index}`);
    }
    if (typeof node.valid !== "boolean") throw checkpointError(`${where}.valid must be a boolean`);
    if (node.valid === true) validIndices.add(index);
    if (node.invalidReason !== undefined && typeof node.invalidReason !== "string") {
      throw checkpointError(`${where}.invalidReason must be a string`);
    }
    if (node.total !== undefined) requireInt(node.total, `${where}.total`, 0, 20);
    if (typeof node.cost !== "number" || !Number.isFinite(node.cost) || node.cost < 0) {
      throw checkpointError(`${where}.cost must be a finite non-negative number`);
    }
    if (typeof node.costKnown !== "boolean") throw checkpointError(`${where}.costKnown must be a boolean`);
    requireNonEmptyString(node.model, `${where}.model`);
    if (typeof node.sessionID !== "string") throw checkpointError(`${where}.sessionID must be a string`);
  });
  const selection = requireSelection(value.scores, validIndices, "plan fan-out summary.scores");
  const winner = requireInt(value.winner, "plan fan-out summary.winner", 0);
  if (winner !== selection.winner) {
    throw checkpointError(
      `plan fan-out summary.winner ${winner} does not match recomputed winner ${selection.winner}`,
    );
  }
  if (value.tieBreak !== selection.tieBreak) {
    throw checkpointError(`plan fan-out summary.tieBreak ${String(value.tieBreak)} does not match recomputed ${selection.tieBreak}`);
  }
  value.nodes.forEach((node, position) => {
    if (!isRecord(node) || node.total === undefined) return;
    if (selection.totals[position] !== node.total) {
      throw checkpointError(`plan fan-out summary.nodes[${position}].total does not match its score`);
    }
  });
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

/** Plan fan-out progress events (PLAN C3 payload table); this module does not import `stack.ts`. */
export type PlanFanoutProgressEvent =
  | { type: "plan-fanout-node-start"; index: number; n: number; accent: string; stepId: string }
  | {
      type: "plan-fanout-node-end";
      index: number;
      n: number;
      accent: string;
      valid: boolean;
      invalidReason?: string;
      result: PlanFanoutProgressResult;
    }
  | { type: "plan-fanout-judge"; result: PlanFanoutProgressResult }
  | {
      type: "plan-fanout-selected";
      winner: number;
      n: number;
      score: number;
      maxScore: 20;
      tieBreak: "unique" | "lowest-index";
    };

function progressDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function progressCost(result: PlanFanoutProgressResult): string {
  if (result.costKnown === false || result.cost === undefined) return "unknown";
  return `${result.costEstimated ? "~" : ""}$${result.cost.toFixed(4)}`;
}

/** Exact CLI line for a plan fan-out progress event (PLAN C5). Pure and total. */
export function formatPlanFanoutProgress(event: PlanFanoutProgressEvent): string {
  if (event.type === "plan-fanout-node-start") {
    return `[stack] plan candidate ${event.index + 1}/${event.n} — accent: ${event.accent === "" ? "none" : event.accent}`;
  }
  if (event.type === "plan-fanout-selected") {
    return `[stack] plan selected — candidate ${event.winner + 1} (score ${event.score}/${event.maxScore}, tie-break ${event.tieBreak})`;
  }
  const { result } = event;
  const tail = `(${progressDuration(result.durationMs)}, ${progressCost(result)})`;
  if (event.type === "plan-fanout-judge") {
    const status =
      result.status === "succeeded" ? "ok" : `failed: ${result.error ?? "unknown"}`;
    return `[stack] plan judge — ${status} ${tail}`;
  }
  const label = `[stack] plan candidate ${event.index + 1}/${event.n}`;
  if (result.status === "failed") {
    return `${label} — failed: ${result.error ?? event.invalidReason ?? "unknown"} ${tail}`;
  }
  if (!event.valid) {
    return `${label} — invalid: ${event.invalidReason ?? "unknown"} ${tail}`;
  }
  return `${label} — ok ${tail}`;
}

function scoreTotal(score: PlanJudgeScore): number {
  return score.specCoverage + score.atomicity + score.verifiability + score.riskAndRollback;
}

function summaryCellCost(cost: number, costKnown: boolean): string {
  return costKnown === false ? "unknown" : `$${cost.toFixed(4)}`;
}

function markdownCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

/**
 * Markdown plan fan-out block for `run.md` (PLAN C5): one candidate table
 * `idx | accent | valid | score | cost | model` plus the winner line. An active
 * manifest wins over the stored summary; after cleanup the summary renders
 * accents/costs/models. Absent fields render as `—` (unknown cost as
 * `unknown`, never `$0`).
 */
export function renderPlanFanoutRunSummary(
  manifest: PlanFanoutManifest | undefined,
  summary: PlanFanoutSummary | undefined,
): string[] {
  if (manifest === undefined && summary === undefined) return [];

  const totals = new Map<number, number>();
  for (const score of manifest?.scores ?? summary?.scores ?? []) {
    totals.set(score.index, scoreTotal(score));
  }

  const lines: string[] = [
    "## Plan fan-out",
    "",
    "| idx | accent | valid | score | cost | model |",
    "|---|---|---|---|---|---|",
  ];
  let winner: number | undefined;
  let tieBreak: "unique" | "lowest-index" | undefined;

  if (manifest !== undefined) {
    winner = manifest.winner;
    tieBreak = manifest.tieBreak;
    for (const node of [...manifest.nodes].sort((a, b) => a.index - b.index)) {
      lines.push(
        `| ${node.index} | ${markdownCell(node.accent === "" ? "—" : node.accent)} | ${node.valid === undefined ? "—" : String(node.valid)} | ${totals.get(node.index) ?? "—"} | — | — |`,
      );
    }
  } else if (summary !== undefined) {
    winner = summary.winner;
    tieBreak = summary.tieBreak;
    for (const node of [...summary.nodes].sort((a, b) => a.index - b.index)) {
      const score = node.total ?? totals.get(node.index);
      lines.push(
        `| ${node.index} | ${markdownCell(node.accent === "" ? "—" : node.accent)} | ${String(node.valid)} | ${score ?? "—"} | ${summaryCellCost(node.cost, node.costKnown)} | ${markdownCell(node.model === "" ? "—" : node.model)} |`,
      );
    }
  }

  const winnerScore = winner === undefined ? undefined : totals.get(winner);
  lines.push(
    "",
    winner === undefined || tieBreak === undefined
      ? "- Winner: —"
      : `- Winner: candidate ${winner + 1} (score ${winnerScore ?? "—"}/20, tie-break ${tieBreak})`,
  );
  return lines;
}
