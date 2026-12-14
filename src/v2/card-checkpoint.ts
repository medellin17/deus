import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { TaskFlow } from "./board.ts";
import { acquireFileLock, type LockOwner } from "./lock.ts";
import { confirmSpecStatus } from "./stack.ts";

/**
 * `.deus/runs/<stackRun>/<taskId>/card.json` is the durable stack checkpoint:
 * phase, approval, SPEC hash and the session ledger. This module is its only
 * writer; the board never reads it and `card.json` never belongs in a worktree.
 * Every read/validation happens before a paid session starts.
 */
export const CARD_VERSION = 1;

export type CardPhase =
  | "discover"
  | "awaiting_spec"
  | "planning"
  | "plan_review"
  | "implementing"
  | "verifying"
  | "closing";

export type CardStatus =
  | "running"
  | "waiting"
  | "blocked"
  | "failed"
  | "interrupted"
  | "succeeded"
  | "cancelled";

export type CardApprovalMode = "auto" | "human";

export type CardUsageState = "pending" | "complete";

const PHASES: readonly CardPhase[] = [
  "discover",
  "awaiting_spec",
  "planning",
  "plan_review",
  "implementing",
  "verifying",
  "closing",
];
const STATUSES: readonly CardStatus[] = [
  "running",
  "waiting",
  "blocked",
  "failed",
  "interrupted",
  "succeeded",
  "cancelled",
];
/** A card always carries a `stack_run`; `flow=session` therefore cannot have one. */
const CARD_FLOWS: readonly TaskFlow[] = ["stack", "stack_strict"];

const MAX_QUESTIONS = 20;
const MAX_QUESTION_LENGTH = 2000;
/** `currentCard` is a zero-based index into a PLAN of at most 8 cards. */
const MAX_CURRENT_CARD = 7;

export type CardCheckpointErrorCode = "invalid_checkpoint" | "invalid_input";

export class CardCheckpointError extends Error {
  constructor(
    readonly code: CardCheckpointErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CardCheckpointError";
  }
}

/** CAS mismatch: the file on disk is not the file the caller validated. */
export class CardConflictError extends CardCheckpointError {
  constructor(message: string) {
    super("invalid_checkpoint", message);
    this.name = "CardConflictError";
  }
}

/** The per-card lock is held (or cannot be attributed) and is not ours to steal. */
export class CardBusyError extends CardCheckpointError {
  constructor(message: string) {
    super("invalid_checkpoint", message);
    this.name = "CardBusyError";
  }
}

/** Payload of `.deus/runs/<stackRun>/<taskId>/card.lock`. */
export interface CardLockOwner extends LockOwner {
  pid: number;
  runId: string;
  kind: "card";
  taskId: string;
  stackRun: string;
  acquiredAt: string;
}

export interface CardSpecRef {
  path: string;
  hash: string;
}

export interface CardPlanRef {
  path: string;
  planJsonPath: string;
  hash: string;
}

export interface CardApproval {
  hash: string;
  approvedAt: string;
  mode: CardApprovalMode;
}

export interface CardUsage {
  usageKey: string;
  /** Absent or empty while pending: the session does not exist yet. */
  sessionId?: string;
  role: string;
  agent: string;
  model: string;
  attempt: number;
  phase: CardPhase;
  /** Absent when the cost is unknown; unknown is never stored as zero. */
  cost?: number;
  costKnown: boolean;
  state: CardUsageState;
  recordedAt: string;
}

export interface CardCheckpoint {
  version: typeof CARD_VERSION;
  taskId: string;
  stackRun: string;
  flow: TaskFlow;
  phase: CardPhase;
  status: CardStatus;
  attempt: number;
  worktree?: string;
  spec?: CardSpecRef;
  questions: string[];
  approval?: CardApproval;
  plan?: CardPlanRef;
  planRework: number;
  planLimitRework: boolean;
  planScopeRework?: boolean;
  currentCard: number;
  cardRework: number;
  cardPlanRework: number;
  gateAttempt: number;
  /** 2b progress fields; optional so a 2a card reads and resumes unchanged. */
  cardEscalated?: boolean;
  escalationFeedback?: string;
  verifiedPlanHash?: string;
  preCardFingerprint?: string;
  preCardBaseline?: { path: string; hash: string }[];
  reworkFeedback?: string;
  gateFeedback?: string;
  /** Durable worktree identity, needed by the finalizer after a cross-run retry. */
  worktreeBranch?: string;
  worktreeBaseCommit?: string;
  worktreeBaseBranch?: string;
  usage: CardUsage[];
  createdAt: string;
  updatedAt: string;
  /** Fields owned by later phases (2b/2c) survive read-modify-write. */
  [extra: string]: unknown;
}

export interface CardSnapshot {
  card: CardCheckpoint;
  /** SHA-256 of the exact bytes that were read; the CAS token. */
  fileHash: string;
}

export interface InitCardInput {
  taskId: string;
  stackRun: string;
  flow: TaskFlow;
  attempt: number;
  worktree?: string;
}

export interface WriteCardOptions {
  /** `undefined` means "no file may exist yet"; any mismatch is a conflict. */
  expectFileHash?: string;
}

const RUN_ID = /^run-[A-Za-z0-9]+$/;
const TASK_ID = /^bt-[A-Za-z0-9]+$/;

function assertIdentifier(value: unknown, pattern: RegExp, label: string): asserts value is string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new CardCheckpointError("invalid_input", `${label} is not a valid identifier`);
  }
}

function cardDirPath(projectDir: string, stackRun: string, taskId: string): string {
  return path.join(projectDir, ".deus", "runs", stackRun, taskId);
}

/** `.deus/runs/<stackRun>/<taskId>/`; rejects traversal-shaped ids. */
export function cardDirFor(projectDir: string, stackRun: string, taskId: string): string {
  assertIdentifier(stackRun, RUN_ID, "stackRun");
  assertIdentifier(taskId, TASK_ID, "taskId");
  return cardDirPath(projectDir, stackRun, taskId);
}

export function cardFile(projectDir: string, stackRun: string, taskId: string): string {
  return path.join(cardDirFor(projectDir, stackRun, taskId), "card.json");
}

/** Per-card advisory lock, next to `card.json` and never in a worktree. */
export function cardLockPath(projectDir: string, stackRun: string, taskId: string): string {
  return path.join(cardDirFor(projectDir, stackRun, taskId), "card.lock");
}

function cardFileInDir(cardDir: string): string {
  return path.join(cardDir, "card.json");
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

function assertCardIdentifier(
  value: unknown,
  pattern: RegExp,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !pattern.test(value)) {
    invalid(`${label} is not a valid identifier`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function invalid(message: string): never {
  throw new CardCheckpointError("invalid_checkpoint", message);
}

function validateSpecRef(value: unknown, label: string): void {
  if (!isRecord(value)) invalid(`${label} must be an object`);
  if (!isNonEmptyString(value.path)) invalid(`${label}.path must be a non-empty string`);
  if (!isNonEmptyString(value.hash)) invalid(`${label}.hash must be a non-empty string`);
}

function validateUsage(usage: unknown, card: { stackRun: string; taskId: string }): void {
  if (!Array.isArray(usage)) invalid("usage must be an array");
  const seen = new Set<string>();
  for (let index = 0; index < usage.length; index++) {
    const entry = usage[index];
    if (!isRecord(entry)) invalid(`usage[${index}] must be an object`);
    const expectedKey = `${card.stackRun}/${card.taskId}/${index + 1}`;
    if (entry.usageKey !== expectedKey) {
      invalid(`usage[${index}].usageKey must be ${expectedKey}`);
    }
    if (seen.has(entry.usageKey)) invalid(`duplicate usageKey ${String(entry.usageKey)}`);
    seen.add(entry.usageKey);
    for (const field of ["role", "agent", "model", "recordedAt"] as const) {
      if (!isNonEmptyString(entry[field])) invalid(`usage[${index}].${field} must be non-empty`);
    }
    if (!isCount(entry.attempt) || entry.attempt < 1) {
      invalid(`usage[${index}].attempt must be a positive integer`);
    }
    if (!PHASES.includes(entry.phase as CardPhase)) invalid(`usage[${index}].phase is invalid`);
    if (entry.state !== "pending" && entry.state !== "complete") {
      invalid(`usage[${index}].state is invalid`);
    }
    if (typeof entry.costKnown !== "boolean") invalid(`usage[${index}].costKnown must be boolean`);
    if (entry.state === "pending") {
      if (entry.sessionId !== undefined && entry.sessionId !== "") {
        invalid(`usage[${index}].sessionId must be absent or empty while pending`);
      }
      if (entry.cost !== undefined) invalid(`usage[${index}].cost must be absent while pending`);
      if (entry.costKnown !== false) {
        invalid(`usage[${index}].costKnown must be false while pending`);
      }
      continue;
    }
    if (!isNonEmptyString(entry.sessionId)) {
      invalid(`usage[${index}].sessionId must be non-empty when complete`);
    }
    if (entry.costKnown) {
      if (
        typeof entry.cost !== "number" ||
        !Number.isFinite(entry.cost) ||
        entry.cost < 0
      ) {
        invalid(`usage[${index}].cost must be a finite non-negative number when costKnown`);
      }
    } else if (entry.cost !== undefined) {
      invalid(`usage[${index}].cost must be absent when cost is unknown`);
    }
  }
}

/**
 * Full schema and invariant check shared by read, init and write. A checkpoint
 * that fails any rule is `invalid_checkpoint` before it can drive a session.
 */
export function validateCard(value: unknown): asserts value is CardCheckpoint {
  if (!isRecord(value)) invalid("card must be an object");
  if (value.version !== CARD_VERSION) invalid(`card.version must be ${CARD_VERSION}`);
  assertCardIdentifier(value.taskId, TASK_ID, "taskId");
  assertCardIdentifier(value.stackRun, RUN_ID, "stackRun");
  if (typeof value.flow !== "string" || !CARD_FLOWS.includes(value.flow as TaskFlow)) {
    invalid(`card.flow must be one of ${CARD_FLOWS.join(", ")}`);
  }
  if (typeof value.phase !== "string" || !PHASES.includes(value.phase as CardPhase)) {
    invalid("card.phase is invalid");
  }
  if (typeof value.status !== "string" || !STATUSES.includes(value.status as CardStatus)) {
    invalid("card.status is invalid");
  }
  const phase = value.phase as CardPhase;
  const status = value.status as CardStatus;

  if (!isCount(value.attempt) || value.attempt < 1) {
    invalid("card.attempt must be a positive integer");
  }
  if (value.worktree !== undefined && !isNonEmptyString(value.worktree)) {
    invalid("card.worktree must be a non-empty string when present");
  }
  if (!isCount(value.planRework)) invalid("card.planRework must be a non-negative integer");
  if (!isCount(value.currentCard) || value.currentCard > MAX_CURRENT_CARD) {
    invalid(`card.currentCard must be an integer between 0 and ${MAX_CURRENT_CARD}`);
  }
  if (!isCount(value.cardRework) || value.cardRework > 1) {
    invalid("card.cardRework must be 0 or 1");
  }
  if (!isCount(value.cardPlanRework) || value.cardPlanRework > 1) {
    invalid("card.cardPlanRework must be 0 or 1");
  }
  if (!isCount(value.gateAttempt)) {
    invalid("card.gateAttempt must be a non-negative integer");
  }
  if (value.cardEscalated !== undefined && typeof value.cardEscalated !== "boolean") {
    invalid("card.cardEscalated must be boolean when present");
  }
  for (const field of [
    "escalationFeedback",
    "verifiedPlanHash",
    "preCardFingerprint",
    "reworkFeedback",
    "gateFeedback",
    "worktreeBranch",
    "worktreeBaseCommit",
    "worktreeBaseBranch",
  ] as const) {
    if (value[field] !== undefined && !isNonEmptyString(value[field])) {
      invalid(`card.${field} must be a non-empty string when present`);
    }
  }
  if (value.preCardBaseline !== undefined) {
    if (!Array.isArray(value.preCardBaseline)) invalid("card.preCardBaseline must be an array");
    for (const [index, entry] of value.preCardBaseline.entries()) {
      if (!isRecord(entry)) invalid(`card.preCardBaseline[${index}] must be an object`);
      if (!isNonEmptyString(entry.path)) {
        invalid(`card.preCardBaseline[${index}].path must be a non-empty string`);
      }
      if (!isNonEmptyString(entry.hash)) {
        invalid(`card.preCardBaseline[${index}].hash must be a non-empty string`);
      }
    }
  }
  if (typeof value.planLimitRework !== "boolean") {
    invalid("card.planLimitRework must be boolean");
  }
  if (value.planScopeRework !== undefined && typeof value.planScopeRework !== "boolean") {
    invalid("card.planScopeRework must be boolean when present");
  }
  if (!isNonEmptyString(value.createdAt)) invalid("card.createdAt must be a non-empty string");
  if (!isNonEmptyString(value.updatedAt)) invalid("card.updatedAt must be a non-empty string");

  if (value.spec !== undefined) validateSpecRef(value.spec, "card.spec");
  if (value.plan !== undefined) {
    validateSpecRef(value.plan, "card.plan");
    if (!isRecord(value.plan) || !isNonEmptyString(value.plan.planJsonPath)) {
      invalid("card.plan.planJsonPath must be a non-empty string");
    }
  }

  if (!Array.isArray(value.questions)) invalid("card.questions must be an array");
  if (value.questions.length > MAX_QUESTIONS) {
    invalid(`card.questions must contain at most ${MAX_QUESTIONS} entries`);
  }
  for (const [index, question] of value.questions.entries()) {
    if (typeof question !== "string") invalid(`card.questions[${index}] must be a string`);
    if (question.length > MAX_QUESTION_LENGTH) {
      invalid(`card.questions[${index}] exceeds ${MAX_QUESTION_LENGTH} characters`);
    }
  }

  if (value.approval !== undefined) {
    const approval = value.approval;
    if (!isRecord(approval)) invalid("card.approval must be an object");
    if (!isNonEmptyString(approval.hash)) invalid("card.approval.hash must be non-empty");
    if (!isNonEmptyString(approval.approvedAt)) {
      invalid("card.approval.approvedAt must be non-empty");
    }
    if (approval.mode !== "auto" && approval.mode !== "human") {
      invalid("card.approval.mode is invalid");
    }
    if (!isRecord(value.spec)) invalid("card.approval requires card.spec");
    if (value.spec.hash !== approval.hash) {
      invalid("card.spec.hash must equal card.approval.hash");
    }
  }

  if (status === "waiting" && phase !== "awaiting_spec") {
    invalid("status=waiting is only allowed in phase=awaiting_spec");
  }
  if (phase === "awaiting_spec" && status !== "waiting" && status !== "cancelled") {
    invalid("phase=awaiting_spec requires status=waiting or cancelled");
  }
  if (status === "succeeded" && phase !== "closing") {
    invalid("status=succeeded is only allowed in phase=closing");
  }

  const approvalRequired: readonly CardPhase[] = [
    "planning",
    "plan_review",
    "implementing",
    "verifying",
    "closing",
  ];
  if (approvalRequired.includes(phase) && value.approval === undefined) {
    invalid(`phase=${phase} requires an approval`);
  }
  const planRequired: readonly CardPhase[] = [
    "plan_review",
    "implementing",
    "verifying",
    "closing",
  ];
  if (planRequired.includes(phase) && value.plan === undefined) {
    invalid(`phase=${phase} requires a plan`);
  }

  validateUsage(value.usage, { stackRun: value.stackRun, taskId: value.taskId });
}

function parseCardFile(file: string, bytes: Buffer): CardCheckpoint {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf-8"));
  } catch {
    throw new CardCheckpointError("invalid_checkpoint", `${file} is not valid JSON`);
  }
  validateCard(raw);
  return raw;
}

/** Read-only: missing file is `undefined`; anything unreadable is a bad checkpoint. */
export function readCard(
  projectDir: string,
  stackRun: string,
  taskId: string,
): CardSnapshot | undefined {
  const file = cardFile(projectDir, stackRun, taskId);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CardCheckpointError(
      "invalid_checkpoint",
      `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const card = parseCardFile(file, bytes);
  if (card.taskId !== taskId) {
    invalid(`${file} belongs to task ${card.taskId}, not ${taskId}`);
  }
  if (card.stackRun !== stackRun) {
    invalid(`${file} belongs to run ${card.stackRun}, not ${stackRun}`);
  }
  return { card, fileHash: hashBytes(bytes) };
}

const CARD_LOCK_WAIT_MS = 5_000;
const CARD_LOCK_POLL_MS = 25;
const CARD_LOCK_GRACE_MS = 60_000;

export interface WithCardLockOptions {
  /**
   * Hash of the snapshot the caller read **before** the lock. A string must
   * equal the file on disk now; `undefined` (including an omitted option)
   * means no file may exist yet. A mismatch is a `CardConflictError`.
   */
  expectedFileHash?: string;
  /** Bounded wait for a live owner; tests lower it. Default 5 s. */
  waitMs?: number;
  pollMs?: number;
}

function classifyCardOwner(
  raw: Record<string, unknown>,
  stackRun: string,
  taskId: string,
): CardLockOwner | "ambiguous" {
  // A lock that names a different card or carries an unusable owner is not
  // ours to steal: fail closed rather than overwrite someone else's section.
  if (raw.kind !== "card" || raw.taskId !== taskId || raw.stackRun !== stackRun) {
    return "ambiguous";
  }
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) {
    return "ambiguous";
  }
  if (typeof raw.runId !== "string" || typeof raw.acquiredAt !== "string") {
    return "ambiguous";
  }
  return {
    ...raw,
    pid: raw.pid,
    runId: raw.runId,
    kind: "card",
    taskId,
    stackRun,
    acquiredAt: raw.acquiredAt,
  };
}

function sameCardOwner(disk: CardLockOwner, mine: CardLockOwner): boolean {
  return (
    disk.pid === mine.pid &&
    disk.runId === mine.runId &&
    disk.kind === mine.kind &&
    disk.taskId === mine.taskId &&
    disk.stackRun === mine.stackRun
  );
}

function cardBusyError(owner: CardLockOwner | undefined, file: string): CardBusyError {
  if (owner === undefined) {
    return new CardBusyError(
      `card lock ${file} has an owner this process cannot attribute; ` +
        "refusing to overwrite it",
    );
  }
  return new CardBusyError(
    `card ${owner.taskId} in ${owner.stackRun} is locked by pid ${owner.pid}; ` +
      "retry after that process finishes or dies",
  );
}

/**
 * Runs a short read-modify-write of one card under its advisory lock.
 *
 * The lock is taken before the snapshot is read, so `expectedFileHash` is
 * checked against the state the writer actually sees. `fn` holds the lock for
 * its whole body; the release is in `finally`. Nested calls are rejected as
 * busy: the lock is not reentrant. `fn` must not run an executor, a gate or
 * git: those are long operations and must happen outside the lock.
 */
export function withCardLock<T>(
  projectDir: string,
  stackRun: string,
  taskId: string,
  fn: (snapshot: CardSnapshot | undefined) => T,
  options?: WithCardLockOptions,
): T {
  const file = cardLockPath(projectDir, stackRun, taskId);
  const owner: CardLockOwner = {
    pid: process.pid,
    runId: stackRun,
    kind: "card",
    taskId,
    stackRun,
    acquiredAt: new Date().toISOString(),
  };
  const lock = acquireFileLock<CardLockOwner>(file, owner, {
    waitMs: options?.waitMs ?? CARD_LOCK_WAIT_MS,
    pollMs: options?.pollMs ?? CARD_LOCK_POLL_MS,
    unreadableGraceMs: CARD_LOCK_GRACE_MS,
    createBusyError: (held, lockFile) => cardBusyError(held, lockFile),
    classify: (raw) => classifyCardOwner(raw, stackRun, taskId),
    sameOwner: sameCardOwner,
    rejectImmediately: (held) => held.pid === process.pid,
  });

  try {
    const snapshot = readCard(projectDir, stackRun, taskId);
    const expected = options?.expectedFileHash;
    if (expected === undefined) {
      if (snapshot !== undefined) {
        throw new CardConflictError(`${file} exists but no file was expected`);
      }
    } else if (snapshot === undefined) {
      throw new CardConflictError(`${file} disappeared before the lock was taken`);
    } else if (snapshot.fileHash !== expected) {
      throw new CardConflictError(`${file} changed since it was validated`);
    }
    return fn(snapshot);
  } finally {
    lock.release();
  }
}

const KNOWN_KEYS = new Set<string>([
  "version",
  "taskId",
  "stackRun",
  "flow",
  "phase",
  "status",
  "attempt",
  "worktree",
  "spec",
  "questions",
  "approval",
  "plan",
  "planRework",
  "planLimitRework",
  "planScopeRework",
  "currentCard",
  "cardRework",
  "cardPlanRework",
  "gateAttempt",
  "cardEscalated",
  "escalationFeedback",
  "verifiedPlanHash",
  "preCardFingerprint",
  "preCardBaseline",
  "reworkFeedback",
  "gateFeedback",
  "worktreeBranch",
  "worktreeBaseCommit",
  "worktreeBaseBranch",
  "usage",
  "createdAt",
  "updatedAt",
]);

function writeCardFile(
  file: string,
  card: CardCheckpoint,
  expectFileHash: string | undefined,
): CardSnapshot {
  let existing: Buffer | undefined;
  try {
    existing = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CardCheckpointError(
        "invalid_checkpoint",
        `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (expectFileHash === undefined) {
    if (existing !== undefined) {
      throw new CardConflictError(`${file} already exists but no file was expected`);
    }
  } else {
    if (existing === undefined) {
      throw new CardConflictError(`${file} disappeared before the write`);
    }
    if (hashBytes(existing) !== expectFileHash) {
      throw new CardConflictError(`${file} changed since it was validated`);
    }
  }

  // Keep unknown top-level fields so 2b/2c additions survive an update.
  let merged: CardCheckpoint = card;
  if (existing !== undefined) {
    const raw = parseCardFile(file, existing);
    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!KNOWN_KEYS.has(key) && !(key in card)) extra[key] = value;
    }
    merged = { ...extra, ...card } as CardCheckpoint;
  }
  merged.updatedAt = new Date().toISOString();
  validateCard(merged);

  const text = `${JSON.stringify(merged, null, 2)}\n`;
  writeAtomic(file, text);
  return { card: merged, fileHash: hashBytes(Buffer.from(text, "utf-8")) };
}

/**
 * Compare-and-swap write. `expectFileHash` comes from `readCard`/`initCard`; a
 * mismatch means another writer won and this caller must re-read, not overwrite.
 * Prefer `updateCard` for a read-modify-write: it takes the card lock and keeps
 * the caller hash and the write in one section.
 */
export function writeCard(
  projectDir: string,
  card: CardCheckpoint,
  options: WriteCardOptions = {},
): CardSnapshot {
  const file = cardFile(projectDir, card.stackRun, card.taskId);
  return writeCardFile(file, card, options.expectFileHash);
}

export interface UpdateCardOptions extends WithCardLockOptions {}

/**
 * Read-modify-write of an existing card under its lock.
 *
 * `mutate` receives the snapshot read **inside** the lock; `expectedFileHash`
 * is the hash the caller read **before** the lock and is checked first. A
 * mismatch is a `CardConflictError`: the caller re-reads and retries instead of
 * overwriting. `mutate` returning `undefined` skips the write. The write uses
 * the current snapshot's hash as its CAS token, so a stale caller hash can
 * never produce a second update.
 */
export function updateCard(
  projectDir: string,
  stackRun: string,
  taskId: string,
  mutate: (card: CardCheckpoint) => CardCheckpoint | undefined,
  options?: UpdateCardOptions,
): CardSnapshot | undefined {
  return withCardLock(
    projectDir,
    stackRun,
    taskId,
    (current) => {
      if (current === undefined) {
        throw new CardConflictError(
          `${cardFile(projectDir, stackRun, taskId)} is missing; cannot update it`,
        );
      }
      const next = mutate(current.card);
      if (next === undefined) return undefined;
      return writeCard(projectDir, next, { expectFileHash: current.fileHash });
    },
    options,
  );
}

/**
 * First writer of the card, under the card lock. A second init sees the file
 * already exists and conflicts, so the checkpoint is never overwritten.
 */
export function initCard(projectDir: string, input: InitCardInput): CardSnapshot {
  assertIdentifier(input.stackRun, RUN_ID, "stackRun");
  assertIdentifier(input.taskId, TASK_ID, "taskId");
  const now = new Date().toISOString();
  const card: CardCheckpoint = {
    version: CARD_VERSION,
    taskId: input.taskId,
    stackRun: input.stackRun,
    flow: input.flow,
    phase: "discover",
    status: "running",
    attempt: input.attempt,
    ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
    questions: [],
    planRework: 0,
    planLimitRework: false,
    currentCard: 0,
    cardRework: 0,
    cardPlanRework: 0,
    gateAttempt: 0,
    usage: [],
    createdAt: now,
    updatedAt: now,
  };
  return withCardLock(
    projectDir,
    input.stackRun,
    input.taskId,
    () => writeCard(projectDir, card, { expectFileHash: undefined }),
    { expectedFileHash: undefined },
  );
}

export interface ReserveUsageInput {
  role: string;
  agent: string;
  model: string;
  attempt: number;
  phase: CardPhase;
}

export interface ReserveUsageResult {
  card: CardCheckpoint;
  usageKey: string;
}

export interface CompleteUsageInput {
  sessionId: string;
  cost?: number;
  costKnown: boolean;
}

/**
 * Pure ledger transition: appends a `pending` entry with the next positional
 * key. The caller persists via `updateCard`/`withCardLock`; this helper never
 * touches the file and never accepts a caller-supplied key, session or cost.
 */
export function reserveUsage(card: CardCheckpoint, input: ReserveUsageInput): ReserveUsageResult {
  if (!isNonEmptyString(input.role)) {
    throw new CardCheckpointError("invalid_input", "usage role must be non-empty");
  }
  if (!isNonEmptyString(input.agent)) {
    throw new CardCheckpointError("invalid_input", "usage agent must be non-empty");
  }
  if (!isNonEmptyString(input.model)) {
    throw new CardCheckpointError("invalid_input", "usage model must be non-empty");
  }
  if (!isCount(input.attempt) || input.attempt < 1) {
    throw new CardCheckpointError("invalid_input", "usage attempt must be a positive integer");
  }
  if (!PHASES.includes(input.phase)) {
    throw new CardCheckpointError("invalid_input", "usage phase is invalid");
  }

  const usageKey = `${card.stackRun}/${card.taskId}/${card.usage.length + 1}`;
  const entry: CardUsage = {
    usageKey,
    role: input.role,
    agent: input.agent,
    model: input.model,
    attempt: input.attempt,
    phase: input.phase,
    costKnown: false,
    state: "pending",
    recordedAt: new Date().toISOString(),
  };
  return { card: { ...card, usage: [...card.usage, entry] }, usageKey };
}

/**
 * Pure ledger transition: the only allowed update, `pending → complete`.
 * Keeps `recordedAt`, order and every other entry untouched. A missing key is
 * `invalid_input`; an entry that is not pending (already completed) is
 * `invalid_checkpoint`, so a repeated complete is never a success.
 */
export function completeUsage(
  card: CardCheckpoint,
  usageKey: string,
  input: CompleteUsageInput,
): CardCheckpoint {
  if (!isNonEmptyString(usageKey)) {
    throw new CardCheckpointError("invalid_input", "usageKey must be non-empty");
  }
  if (!isNonEmptyString(input.sessionId)) {
    throw new CardCheckpointError("invalid_input", "usage sessionId must be non-empty");
  }
  if (typeof input.costKnown !== "boolean") {
    throw new CardCheckpointError("invalid_input", "usage costKnown must be boolean");
  }
  if (input.costKnown) {
    if (
      typeof input.cost !== "number" ||
      !Number.isFinite(input.cost) ||
      input.cost < 0
    ) {
      throw new CardCheckpointError(
        "invalid_input",
        "costKnown=true requires a finite non-negative cost",
      );
    }
  } else if (input.cost !== undefined) {
    throw new CardCheckpointError(
      "invalid_input",
      "cost must be absent when cost is unknown",
    );
  }

  const index = card.usage.findIndex((entry) => entry.usageKey === usageKey);
  if (index === -1) {
    throw new CardCheckpointError(
      "invalid_input",
      `usageKey ${usageKey} is not reserved on this card`,
    );
  }
  const current = card.usage[index];
  if (current.state !== "pending") {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      `usageKey ${usageKey} is already ${current.state}`,
    );
  }

  const completed: CardUsage = {
    ...current,
    sessionId: input.sessionId,
    costKnown: input.costKnown,
    state: "complete",
  };
  if (input.costKnown) {
    completed.cost = input.cost;
  } else {
    delete completed.cost;
  }
  const usage = card.usage.slice();
  usage[index] = completed;
  return { ...card, usage };
}

function readSpecBytes(cardDir: string): Buffer {
  const file = path.join(cardDir, "SPEC.md");
  try {
    return fs.readFileSync(file);
  } catch (error) {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * `cardDir` is `<projectDir>/.deus/runs/<stackRun>/<taskId>`; the lock lives
 * beside the card, so the project root is four levels up.
 */
function projectDirFromCardDir(cardDir: string): string {
  return path.resolve(cardDir, "..", "..", "..", "..");
}

/**
 * Confirm SPEC status, hash the exact approved bytes and record approval.
 * Runs as one `withCardLock` section with the caller's pre-lock hash; it must
 * not be called inside `updateCard` (the lock is not reentrant). With an
 * approval already present the call is a pure hash check: a resume in
 * `implementing` must not reset phase/status or rewrite the card.
 */
export function approveSpec(
  snapshot: CardSnapshot,
  cardDir: string,
  mode: CardApprovalMode,
): CardSnapshot {
  validateCard(snapshot.card);
  const projectDir = projectDirFromCardDir(cardDir);
  const { stackRun, taskId } = snapshot.card;

  return withCardLock(
    projectDir,
    stackRun,
    taskId,
    (current) => {
      if (current === undefined) {
        throw new CardConflictError(
          `${cardFileInDir(cardDir)} disappeared before approval`,
        );
      }
      const card = current.card;
      if (card.status === "cancelled") {
        throw new CardCheckpointError("invalid_checkpoint", "cancelled card cannot approve a SPEC");
      }
      if (card.status === "succeeded") {
        throw new CardCheckpointError("invalid_checkpoint", "closed card cannot approve a SPEC");
      }

      if (card.approval !== undefined) {
        const hash = hashBytes(readSpecBytes(cardDir));
        if (hash !== card.approval.hash) {
          throw new CardCheckpointError(
            "invalid_checkpoint",
            "SPEC.md changed after approval; restore it or reset the stack",
          );
        }
        // No write: the caller's snapshot is byte-identical to the file.
        return snapshot;
      }

      const original = readSpecBytes(cardDir);
      const originalText = original.toString("utf-8");
      if (originalText.trim().length === 0) {
        throw new CardCheckpointError("invalid_checkpoint", "SPEC.md is empty");
      }
      const confirmed = confirmSpecStatus(originalText);
      if (confirmed !== originalText) {
        writeAtomic(path.join(cardDir, "SPEC.md"), confirmed);
      }
      const bytes = fs.readFileSync(path.join(cardDir, "SPEC.md"));
      const hash = hashBytes(bytes);

      const next: CardCheckpoint = {
        ...card,
        spec: { path: "SPEC.md", hash },
        approval: { hash, approvedAt: new Date().toISOString(), mode },
        phase: "planning",
        status: "running",
      };
      return writeCardFile(cardFileInDir(cardDir), next, current.fileHash);
    },
    { expectedFileHash: snapshot.fileHash },
  );
}
