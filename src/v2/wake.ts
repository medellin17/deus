import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type Database from "better-sqlite3";

import type { OpenCodeClient } from "./client.ts";
import {
  DEFAULT_CLEANUP_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  remainingMs,
  sleepWithDeadline,
  withRequestDeadline,
} from "./http.ts";
import { estimateCost, hasModelPrice, isFreeModel } from "./pricing.ts";
import type { TokenUsage } from "./types.ts";
import { followUp, type SessionAddress } from "./sessions.ts";
import { openStore, openStoreReadonly } from "./store.ts";

export const DEFAULT_DEADLINE_SECONDS = 3_600;
const DEFAULT_LEASE_MS = 60_000;
const MAX_LEASE_MS = 600_000;
const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 60_000;
const DEFER_MS = 60_000;
const OUTBOX_COMMIT_TIMEOUT_MS = DEFAULT_CLEANUP_TIMEOUT_MS;
const LEASE_MARGIN_MS = 1_000;
// sessionBaseline + followUp snapshot (get/list) + prompt.
const HTTP_CALLS_PER_DELIVERY = 4;

export const DEFAULT_MAX_COST = 1;
export const DEFAULT_MAX_STEPS = 20;
export const DEFAULT_MAX_WALL_MS = 1_800_000;
export const DEFAULT_COALESCE_MS = 30_000;
const MAX_BATCH = 10;

export type WakeStatus = "pending" | "delivered" | "failed" | "expired" | "cancelled";
export type WakeEventType = "task/review-ready" | "task/blocked";
export type WakeCostState = "pending" | "known" | "unknown";

export interface WakeEvent {
  wakeEventId: string;
  dedupKey: string;
  teamId: string;
  boardTaskId?: string;
  eventType: string;
  recipient: SessionAddress;
  payload: unknown;
  status: WakeStatus;
  attempts: number;
  availableAt: string;
  deadlineAt: string;
  batchId?: string;
  promptId?: string;
  model?: string;
  costState?: WakeCostState;
  costBaseline?: number;
  cost?: number;
  lastError?: string;
  outcome?: string;
  createdAt: string;
  deliveredAt?: string;
}

export interface WakeBaseline {
  cost: number;
  tokens?: TokenUsage;
  model?: string;
}

export interface WakeDelivery {
  batchId: string;
  promptId: string;
  recipient: SessionAddress;
  text: string;
  baseline?: WakeBaseline;
}

export interface PrepareDeliveryInput {
  eventIds: string[];
  claimToken: string;
  recipient: SessionAddress;
  text: string;
  baseline?: WakeBaseline;
}

export interface EnqueueInput {
  dedupKey: string;
  teamId: string;
  boardTaskId?: string;
  eventType: string;
  recipient: SessionAddress;
  payload?: unknown;
  deadlineSeconds?: number;
}

export interface ClaimOptions {
  leaseMs?: number;
  /** Coalesce events for the same recipient created within this window. */
  coalesceMs?: number;
  /** Upper bound on a single batch. */
  limit?: number;
}

export interface Claim {
  events: WakeEvent[];
  claimToken: string;
  /** Present when this claim resumes a batch prepared before a crash. */
  delivery?: WakeDelivery;
}

export interface WakeCostSummary {
  state: WakeCostState;
  cost: number;
  pendingBatches: number;
  unknownBatches: number;
}

export interface WakeStats {
  pending: number;
  delivered: number;
  failed: number;
  expired: number;
  cancelled: number;
  /** Lifetime reconciled cost; use `costOf` for a specific wave. */
  knownCost: number;
  /** Delivered batches whose cost is not known yet. */
  pendingCostBatches: number;
  /** Delivered batches whose cost could not be established. */
  unknownCostBatches: number;
  nextAt?: string;
}

export interface WakeQueue {
  readonly projectDir: string;
  enqueue(input: EnqueueInput): WakeEvent;
  claim(options?: ClaimOptions): Claim | null;
  /** Persists the exact prompt before the first network side effect. */
  prepareDelivery(input: PrepareDeliveryInput): WakeDelivery;
  complete(eventIds: string[], claimToken: string): void;
  fail(eventIds: string[], claimToken: string, error: string): void;
  /** Extends a live claim while delivery/outbox finalization is in progress. */
  renew(eventIds: string[], claimToken: string, leaseMs: number): void;
  /** Releases the claim and retries later without spending an attempt. */
  defer(eventIds: string[], claimToken: string, reason: string, delayMs?: number): void;
  /** Rewrites the recipient of a not-yet-delivered event (e.g. lead registered late). */
  retarget(eventIds: string[], claimToken: string, recipient: SessionAddress): void;
  /** Points every pending event without a recipient at it, making them deliverable now. */
  retargetUnaddressed(recipient: SessionAddress): number;
  /** Fills `cost` once per batch, from the session cost since the baseline. */
  reconcileCosts(
    client: OpenCodeClient,
    limit?: number,
    eventIds?: string[],
    options?: WakeRequestOptions,
  ): Promise<number>;
  /** Sum of reconciled cost for the given events. */
  costOf(eventIds: string[]): number;
  /** Cost state and known subtotal for the given events. */
  costSummaryOf(eventIds: string[]): WakeCostSummary;
  stats(): WakeStats;
  list(filter?: { status?: WakeStatus; limit?: number }): WakeEvent[];
  close(): void;
}

interface WakeRow {
  wake_event_id: string;
  dedup_key: string;
  team_id: string;
  board_task_id: string | null;
  event_type: string;
  recipient_json: string;
  payload_json: string;
  status: WakeStatus;
  attempts: number;
  available_at: string;
  lease_until: string | null;
  claim_token: string | null;
  deadline_at: string;
  batch_id: string | null;
  cost_baseline: number | null;
  tokens_baseline_json: string | null;
  cost: number | null;
  last_error: string | null;
  outcome: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface WakeBatchRow {
  batch_id: string;
  prompt_id: string;
  recipient_json: string;
  prompt_text: string;
  cost_baseline: number | null;
  tokens_baseline_json: string | null;
  model_ref: string | null;
  cost_state: WakeCostState;
  cost: number | null;
  cost_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

interface WakeListRow extends WakeRow {
  prompt_id?: string | null;
  model_ref?: string | null;
  cost_state?: WakeCostState | null;
  batch_cost?: number | null;
}

function legacyCostState(row: WakeRow): WakeCostState | undefined {
  if (row.status !== "delivered") return undefined;
  if (row.cost !== null) return "known";
  return row.cost_baseline === null ? "unknown" : "pending";
}

export class WakeClaimLostError extends Error {
  constructor(eventId: string) {
    super(`wake: claim token does not own ${eventId}`);
    this.name = "WakeClaimLostError";
  }
}

interface WakeRequestOptions {
  signal?: AbortSignal;
  deadlineAt?: number;
  httpTimeoutMs?: number;
}

export interface WaveOptions {
  /**
   * Soft limit: stops a wave when the reconciled cost of the events it already
   * delivered reaches this value. Never counts spend from earlier waves.
   */
  maxCost?: number;
  /** Hard limit on delivered messages (a coalesced batch is one message). */
  maxSteps?: number;
  /** Hard wall-clock limit for one wave. */
  maxWallMs?: number;
  reconcileLimit?: number;
  coalesceMs?: number;
  signal?: AbortSignal;
  httpTimeoutMs?: number;
  /** Report what would be delivered without sending anything. */
  dryRun?: boolean;
}

export interface WaveResult {
  /** Events marked delivered. */
  delivered: number;
  /** Messages actually accepted by the service. */
  messages: number;
  failed: number;
  expired: number;
  skipped: number;
  /** Known reconciled cost subtotal of the events this wave delivered. */
  cost: number;
  /** Whether this wave's delivered cost is fully known. */
  costState: WakeCostState;
  /** Non-fatal diagnostics, including unknown cost. */
  warnings: string[];
  outcome: "done" | "budget_exhausted" | "disabled" | "aborted";
  pendingLeft: number;
  /** Why a wave stopped early, e.g. an outbox commit could not be confirmed. */
  error?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function toAddress(value: string): SessionAddress {
  const parsed = parseJson<Partial<SessionAddress>>(value, {});
  return {
    sessionID: typeof parsed.sessionID === "string" ? parsed.sessionID : "",
    runId: typeof parsed.runId === "string" ? parsed.runId : undefined,
    stepId: typeof parsed.stepId === "string" ? parsed.stepId : undefined,
    agent: typeof parsed.agent === "string" ? parsed.agent : undefined,
  };
}

function toEvent(row: WakeListRow): WakeEvent {
  return {
    wakeEventId: row.wake_event_id,
    dedupKey: row.dedup_key,
    teamId: row.team_id,
    boardTaskId: row.board_task_id ?? undefined,
    eventType: row.event_type,
    recipient: toAddress(row.recipient_json),
    payload: parseJson<unknown>(row.payload_json, {}),
    status: row.status,
    attempts: row.attempts,
    availableAt: row.available_at,
    deadlineAt: row.deadline_at,
    batchId: row.batch_id ?? undefined,
    promptId: row.prompt_id ?? undefined,
    model: row.model_ref ?? undefined,
    costState: row.cost_state ?? legacyCostState(row),
    costBaseline: row.cost_baseline ?? undefined,
    cost: row.batch_cost ?? row.cost ?? undefined,
    lastError: row.last_error ?? undefined,
    outcome: row.outcome ?? undefined,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at ?? undefined,
  };
}

function toTokens(tokens: {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}): TokenUsage {
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cache: { read: tokens.cache.read, write: tokens.cache.write },
  };
}

function tokenTotal(tokens: TokenUsage | undefined): number {
  if (!tokens) return 0;
  return tokens.input + tokens.output + tokens.reasoning;
}

function deltaTokens(
  after: TokenUsage | undefined,
  before: TokenUsage | undefined,
): TokenUsage | undefined {
  if (!after) return undefined;
  const base = before ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  const clamp = (value: number): number => Math.max(0, value);
  return {
    input: clamp(after.input - base.input),
    output: clamp(after.output - base.output),
    reasoning: clamp(after.reasoning - base.reasoning),
    cache: {
      read: clamp(after.cache.read - base.cache.read),
      write: clamp(after.cache.write - base.cache.write),
    },
  };
}

function modelRef(model: { providerID: string; id: string; variant?: string } | undefined): string | undefined {
  if (!model) return undefined;
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

type BaselineSnapshot = WakeBaseline;

function validTokens(tokens: TokenUsage | undefined): tokens is TokenUsage {
  return (
    tokens !== undefined &&
    tokens !== null &&
    typeof tokens === "object" &&
    tokens.cache !== undefined &&
    tokens.cache !== null &&
    typeof tokens.cache === "object" &&
    Number.isFinite(tokens.input) &&
    tokens.input >= 0 &&
    Number.isFinite(tokens.output) &&
    tokens.output >= 0 &&
    Number.isFinite(tokens.reasoning) &&
    tokens.reasoning >= 0 &&
    Number.isFinite(tokens.cache.read) &&
    tokens.cache.read >= 0 &&
    Number.isFinite(tokens.cache.write) &&
    tokens.cache.write >= 0
  );
}

function tokensFromJson(value: string | null): TokenUsage | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as TokenUsage;
    return validTokens(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function toDelivery(row: WakeBatchRow): WakeDelivery {
  const baseline =
    row.cost_baseline !== null && Number.isFinite(row.cost_baseline) && row.cost_baseline >= 0
      ? {
          cost: row.cost_baseline,
          tokens: tokensFromJson(row.tokens_baseline_json),
          model: row.model_ref ?? undefined,
        }
      : undefined;
  return {
    batchId: row.batch_id,
    promptId: row.prompt_id,
    recipient: toAddress(row.recipient_json),
    text: row.prompt_text,
    baseline,
  };
}

function backoffMs(attempts: number): number {
  return BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1);
}

export function leadSessionFile(projectDir: string): string {
  return path.join(projectDir, ".deus", "team-lead-session.json");
}

export function readLeadSession(projectDir: string): SessionAddress | undefined {
  const file = leadSessionFile(projectDir);
  if (!fs.existsSync(file)) return undefined;

  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      sessionID?: unknown;
      agent?: unknown;
    };
    if (typeof parsed.sessionID !== "string" || parsed.sessionID.length === 0) return undefined;
    return {
      sessionID: parsed.sessionID,
      agent: typeof parsed.agent === "string" ? parsed.agent : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Records where the team lead answers. Used when a task has no session of its own. */
export function registerLeadSession(
  projectDir: string,
  sessionID: string,
  agent = "main",
): void {
  if (sessionID.trim().length === 0) {
    throw new Error("lead session id must not be empty");
  }
  const dir = path.join(projectDir, ".deus");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    leadSessionFile(projectDir),
    `${JSON.stringify({ agent, sessionID }, null, 2)}\n`,
    "utf-8",
  );
}

/** Kill-switch: `DEUS_WAKE=0` or `.deus/wake.disabled`. */
export function isWakeDisabled(projectDir: string): boolean {
  const env = process.env.DEUS_WAKE;
  if (env === "0" || env === "false" || env === "off") return true;
  return fs.existsSync(path.join(projectDir, ".deus", "wake.disabled"));
}

/** Stops future claims after a delivery/outbox outcome cannot be made safe. */
export function disableWake(projectDir: string, reason: string): void {
  const dir = path.join(projectDir, ".deus");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "wake.disabled"),
    `${new Date().toISOString()} ${reason}\n`,
    "utf-8",
  );
}

export interface TransitionWakeInput {
  teamId: string;
  taskId: string;
  attempt: number;
  eventType: WakeEventType;
  /** Defaults to the team lead; a rework goes to the task's own session. */
  recipient?: SessionAddress;
  title: string;
  status: string;
  payload?: Record<string, unknown>;
  deadlineSeconds?: number;
}

/**
 * Writes an outbox row inside the caller's transaction. Called from the board
 * right after the status change, so a crash cannot leave one without the other.
 *
 * The recipient is the team lead: a review-ready task has to reach the one who
 * decides, not the session that just reported it.
 *
 * Must be idempotent: the same attempt of the same task yields one row.
 */
export function enqueueTransitionWake(
  db: Database.Database,
  projectDir: string,
  input: TransitionWakeInput,
): void {
  const recipient = input.recipient ?? readLeadSession(projectDir);
  const note = recipient ? null : "no recipient session";

  const now = nowIso();
  const deadline = new Date(
    Date.now() + (input.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS) * 1_000,
  ).toISOString();
  const dedupKey = `${input.eventType}:${input.taskId}:${input.attempt}`;

  db.prepare(
    `INSERT INTO wake_events (
       wake_event_id, dedup_key, team_id, board_task_id, event_type, recipient_json,
       payload_json, status, available_at, deadline_at, last_error, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
     ON CONFLICT(dedup_key) DO NOTHING`,
  ).run(
    makeId("wake"),
    dedupKey,
    input.teamId,
    input.taskId,
    input.eventType,
    JSON.stringify(recipient ?? { sessionID: "" }),
    JSON.stringify({ ...input.payload, title: input.title, status: input.status }),
    now,
    deadline,
    note,
    now,
  );
}

/**
 * Cancels not-yet-delivered events of a task. Called from the board inside the
 * same transaction as a transition that makes the wake pointless (accept,
 * rework, retry, cancel): otherwise the lead is woken about a task that is
 * already done.
 */
export function cancelTaskWakes(
  db: Database.Database,
  taskId: string,
  outcome: string,
): void {
  // A live lease means a wave is delivering right now; cancelling it would make
  // that wave lose the claim and deliver the same message again later.
  const now = nowIso();
  db.prepare(
    `UPDATE wake_events
        SET status = 'cancelled', outcome = ?, claim_token = NULL, lease_until = NULL
      WHERE board_task_id = ? AND status = 'pending'
        AND (lease_until IS NULL OR lease_until < ?)`,
  ).run(outcome, taskId, now);
}

class SqliteWake implements WakeQueue {
  constructor(
    private readonly db: Database.Database,
    readonly projectDir: string,
    private readonly legacy = false,
  ) {}

  private write<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  private ownedRow(eventId: string, claimToken: string): WakeRow {
    const row = this.db
      .prepare(
        `SELECT * FROM wake_events
          WHERE wake_event_id = ? AND claim_token = ? AND status = 'pending'`,
      )
      .get(eventId, claimToken) as WakeRow | undefined;
    if (!row) throw new WakeClaimLostError(eventId);
    return row;
  }

  private mustBatch(batchId: string): WakeBatchRow {
    const row = this.db
      .prepare(`SELECT * FROM wake_batches WHERE batch_id = ?`)
      .get(batchId) as WakeBatchRow | undefined;
    if (!row) throw new Error(`wake: batch not found: ${batchId}`);
    return row;
  }

  enqueue(input: EnqueueInput): WakeEvent {
    const now = nowIso();
    const deadline = new Date(
      Date.now() + (input.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS) * 1_000,
    ).toISOString();

    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO wake_events (
             wake_event_id, dedup_key, team_id, board_task_id, event_type, recipient_json,
             payload_json, status, available_at, deadline_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
           ON CONFLICT(dedup_key) DO NOTHING`,
        )
        .run(
          makeId("wake"),
          input.dedupKey,
          input.teamId,
          input.boardTaskId ?? null,
          input.eventType,
          JSON.stringify(input.recipient),
          JSON.stringify(input.payload ?? {}),
          now,
          deadline,
          now,
        );

      return toEvent(this.mustRowByDedup(input.dedupKey));
    });
  }

  claim(options: ClaimOptions = {}): Claim | null {
    if (isWakeDisabled(this.projectDir)) return null;
    const lease = Math.min(Math.max(options.leaseMs ?? DEFAULT_LEASE_MS, 1_000), MAX_LEASE_MS);
    const coalesceMs = Math.max(0, options.coalesceMs ?? 0);
    const limit = Math.max(1, Math.min(options.limit ?? MAX_BATCH, MAX_BATCH));

    return this.write(() => {
      const now = nowIso();
      // A task may be closed (accepted or cancelled) between enqueue and the
      // wave, for example by the lead while the event sat in backoff. Waking
      // someone about it would ask for a decision that is already made.
      this.db
        .prepare(
          `UPDATE wake_events
              SET status = 'cancelled', outcome = 'task closed',
                  claim_token = NULL, lease_until = NULL
            WHERE status = 'pending' AND board_task_id IS NOT NULL
              AND (lease_until IS NULL OR lease_until < ?)
              AND board_task_id IN (
                SELECT board_task_id FROM board_tasks
                 WHERE status IN ('done', 'cancelled')
              )`,
        )
        .run(now);

      // Rework is runner-led now: a leftover `task/rework` row from an older
      // build would wake a session whose worktree nobody will merge.
      this.db
        .prepare(
          `UPDATE wake_events
              SET status = 'cancelled', outcome = 'rework is runner-led',
                  claim_token = NULL, lease_until = NULL
            WHERE status = 'pending' AND event_type = 'task/rework'
              AND (lease_until IS NULL OR lease_until < ?)`,
        )
        .run(now);

      // Overdue events are closed instead of delivered late. An event that is
      // being delivered right now has a live lease and is left alone.
      this.db
        .prepare(
          `UPDATE wake_events
              SET status = 'expired', outcome = 'deadline', claim_token = NULL,
                  lease_until = NULL, last_error = 'deadline passed'
            WHERE status = 'pending' AND deadline_at <= ?
              AND (lease_until IS NULL OR lease_until < ?)`,
        )
        .run(now, now);

      const first = this.db
        .prepare(
          `SELECT * FROM wake_events
            WHERE status = 'pending' AND available_at <= ?
              AND (lease_until IS NULL OR lease_until < ?)
            ORDER BY created_at ASC, wake_event_id ASC
            LIMIT 1`,
        )
        .get(now, now) as WakeRow | undefined;
      if (!first) return null;

      const claimToken = `wake:${crypto.randomBytes(4).toString("hex")}`;
      const leaseUntil = new Date(Date.now() + lease).toISOString();
      const claimed = this.db
        .prepare(
          `UPDATE wake_events
              SET claim_token = ?, lease_until = ?
            WHERE wake_event_id = ? AND status = 'pending'
              AND (lease_until IS NULL OR lease_until < ?)`,
        )
        .run(claimToken, leaseUntil, first.wake_event_id, now);
      if (claimed.changes !== 1) return null;

      const events = [toEvent(this.mustRow(first.wake_event_id))];

      if (first.batch_id) {
        // Resume the exact persisted batch. New events must not change its text
        // or prompt id after a crash.
        const batch = this.mustBatch(first.batch_id);
        if (!batch.prompt_text) throw new Error(`wake: prepared batch has empty prompt: ${batch.batch_id}`);
        const candidates = this.db
          .prepare(
            `SELECT * FROM wake_events
              WHERE status = 'pending' AND batch_id = ? AND available_at <= ?
                AND (lease_until IS NULL OR lease_until < ?)
                AND wake_event_id != ?
              ORDER BY created_at ASC, wake_event_id ASC
              LIMIT ?`,
          )
          .all(first.batch_id, now, now, first.wake_event_id, limit - 1) as WakeRow[];
        for (const candidate of candidates) {
          const row = this.db
            .prepare(
              `UPDATE wake_events
                  SET claim_token = ?, lease_until = ?
                WHERE wake_event_id = ? AND status = 'pending' AND batch_id = ?
                  AND (lease_until IS NULL OR lease_until < ?)`,
            )
            .run(claimToken, leaseUntil, candidate.wake_event_id, first.batch_id, now);
          if (row.changes === 1) events.push(toEvent(this.mustRow(candidate.wake_event_id)));
        }
        return { events, claimToken, delivery: toDelivery(batch) };
      }

      if (coalesceMs > 0 && limit > 1) {
        // Both bounds matter: without the upper one an hour-old event joins a
        // fresh batch and the "30 s window" is a lie.
        const since = new Date(Date.parse(first.created_at) - coalesceMs).toISOString();
        const until = new Date(Date.parse(first.created_at) + coalesceMs).toISOString();
        const firstSession = toAddress(first.recipient_json).sessionID;
        const candidates = this.db
          .prepare(
            `SELECT * FROM wake_events
              WHERE status = 'pending' AND available_at <= ?
                AND (lease_until IS NULL OR lease_until < ?)
                AND wake_event_id != ? AND created_at >= ? AND created_at <= ?
              ORDER BY created_at ASC, wake_event_id ASC
              LIMIT ?`,
          )
          .all(now, now, first.wake_event_id, since, until, limit - 1) as WakeRow[];

        for (const candidate of candidates) {
          if (toAddress(candidate.recipient_json).sessionID !== firstSession) continue;
          const row = this.db
            .prepare(
              `UPDATE wake_events
                  SET claim_token = ?, lease_until = ?
                WHERE wake_event_id = ? AND status = 'pending'
                  AND (lease_until IS NULL OR lease_until < ?)`,
            )
            .run(claimToken, leaseUntil, candidate.wake_event_id, now);
          if (row.changes === 1) events.push(toEvent(this.mustRow(candidate.wake_event_id)));
        }
      }

      return { events, claimToken };
    });
  }

  prepareDelivery(input: PrepareDeliveryInput): WakeDelivery {
    if (input.eventIds.length === 0) throw new Error("wake: cannot prepare an empty batch");
    if (input.text.trim().length === 0) throw new Error("wake: prompt text must not be empty");
    if (!input.recipient.sessionID) throw new Error("wake: recipient session must not be empty");
    if (
      input.baseline &&
      (!Number.isFinite(input.baseline.cost) ||
        input.baseline.cost < 0 ||
        (input.baseline.tokens !== undefined && !validTokens(input.baseline.tokens)))
    ) {
      throw new Error("wake: invalid delivery baseline");
    }

    return this.write(() => {
      const rows = [...new Set(input.eventIds)].map((eventId) =>
        this.ownedRow(eventId, input.claimToken),
      );
      const batchIds = new Set(rows.map((row) => row.batch_id).filter((id): id is string => id !== null));
      if (batchIds.size > 1 || (batchIds.size === 1 && rows.some((row) => row.batch_id === null))) {
        throw new Error("wake: events do not belong to one prepared batch");
      }

      if (batchIds.size === 1) {
        const batch = this.mustBatch([...batchIds][0]);
        const delivery = toDelivery(batch);
        if (delivery.text !== input.text || delivery.recipient.sessionID !== input.recipient.sessionID) {
          throw new Error("wake: prepared delivery intent does not match the claim");
        }
        return delivery;
      }

      const batchId = makeId("wbatch");
      const promptId = `msg_${crypto.randomBytes(12).toString("hex")}`;
      const now = nowIso();
      this.db
        .prepare(
          `INSERT INTO wake_batches (
             batch_id, prompt_id, recipient_json, prompt_text, cost_baseline,
             tokens_baseline_json, model_ref, cost_state, cost, cost_error, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          batchId,
          promptId,
          JSON.stringify(input.recipient),
          input.text,
          input.baseline?.cost ?? null,
          input.baseline?.tokens ? JSON.stringify(input.baseline.tokens) : null,
          input.baseline?.model ?? null,
          input.baseline ? "pending" : "unknown",
          input.baseline ? null : "delivery baseline is unavailable",
          now,
        );

      const update = this.db.prepare(
        `UPDATE wake_events SET batch_id = ?, recipient_json = ?
          WHERE wake_event_id = ? AND claim_token = ? AND status = 'pending'`,
      );
      for (const row of rows) {
        const updated = update.run(batchId, JSON.stringify(input.recipient), row.wake_event_id, input.claimToken);
        if (updated.changes !== 1) throw new WakeClaimLostError(row.wake_event_id);
      }
      return toDelivery(this.mustBatch(batchId));
    });
  }

  complete(eventIds: string[], claimToken: string): void {
    this.write(() => {
      if (eventIds.length === 0) throw new Error("wake: cannot complete an empty batch");
      const now = nowIso();
      const rows = [...new Set(eventIds)].map((eventId) => this.ownedRow(eventId, claimToken));
      const batchIds = new Set(rows.map((row) => row.batch_id).filter((id): id is string => id !== null));
      if (batchIds.size > 1 || (batchIds.size === 1 && rows.some((row) => row.batch_id === null))) {
        throw new Error("wake: events do not belong to one prepared batch");
      }

      let batchId = rows[0].batch_id;
      if (!batchId) {
        // Compatibility for direct queue callers/tests. Production delivery always
        // calls prepareDelivery() before prompt, so this path has no retryable intent.
        batchId = makeId("wbatch");
        this.db
          .prepare(
            `INSERT INTO wake_batches (
               batch_id, prompt_id, recipient_json, prompt_text, cost_state,
               cost, cost_error, created_at
             ) VALUES (?, ?, ?, '', 'unknown', NULL, ?, ?)`,
          )
          .run(
            batchId,
            `msg_${crypto.randomBytes(12).toString("hex")}`,
            rows[0].recipient_json,
            "delivery completed without a prepared baseline",
            now,
          );
      } else {
        this.mustBatch(batchId);
      }

      this.db
        .prepare(`UPDATE wake_batches SET delivered_at = COALESCE(delivered_at, ?) WHERE batch_id = ?`)
        .run(now, batchId);

      for (const row of rows) {
        const updated = this.db
          .prepare(
            `UPDATE wake_events
                SET status = 'delivered', delivered_at = ?, claim_token = NULL,
                    lease_until = NULL, batch_id = ?, last_error = NULL
              WHERE wake_event_id = ? AND claim_token = ? AND status = 'pending'`,
          )
          .run(now, batchId, row.wake_event_id, claimToken);
        if (updated.changes !== 1) throw new WakeClaimLostError(row.wake_event_id);

        if (row.board_task_id) {
          const eventIdNew = makeId("evt");
          this.db
            .prepare(
              `INSERT INTO board_events
                 (event_id, team_id, board_task_id, event_type, actor, payload_json, created_at)
               VALUES (?, ?, ?, 'task/wake-delivered', 'wake', '{}', ?)`,
            )
            .run(eventIdNew, row.team_id, row.board_task_id, now);
          this.db
            .prepare(`UPDATE board_tasks SET last_event_id = ? WHERE board_task_id = ?`)
            .run(eventIdNew, row.board_task_id);
        }
      }
    });
  }

  fail(eventIds: string[], claimToken: string, error: string): void {
    this.write(() => {
      for (const eventId of eventIds) {
        const row = this.ownedRow(eventId, claimToken);
        const attempts = row.attempts + 1;
        const exhausted = attempts >= MAX_ATTEMPTS;
        const availableAt = exhausted
          ? row.available_at
          : new Date(Date.now() + backoffMs(attempts)).toISOString();

        this.db
          .prepare(
            `UPDATE wake_events
                SET attempts = ?, status = ?, available_at = ?, claim_token = NULL,
                    lease_until = NULL, last_error = ?, outcome = ?
              WHERE wake_event_id = ?`,
          )
          .run(
            attempts,
            exhausted ? "failed" : "pending",
            availableAt,
            error,
            exhausted ? "retries_exhausted" : null,
            eventId,
          );
      }
    });
  }

  renew(eventIds: string[], claimToken: string, leaseMs: number): void {
    const lease = Math.min(Math.max(leaseMs, 1_000), MAX_LEASE_MS);
    const leaseUntil = new Date(Date.now() + lease).toISOString();
    this.write(() => {
      for (const eventId of eventIds) {
        const updated = this.db
          .prepare(
            `UPDATE wake_events SET lease_until = ?
              WHERE wake_event_id = ? AND claim_token = ? AND status = 'pending'`,
          )
          .run(leaseUntil, eventId, claimToken);
        if (updated.changes !== 1) {
          throw new WakeClaimLostError(eventId);
        }
      }
    });
  }

  defer(eventIds: string[], claimToken: string, reason: string, delayMs = DEFER_MS): void {
    this.write(() => {
      const availableAt = new Date(Date.now() + Math.max(1_000, delayMs)).toISOString();
      for (const eventId of eventIds) {
        const updated = this.db
          .prepare(
            `UPDATE wake_events
                SET claim_token = NULL, lease_until = NULL, available_at = ?, last_error = ?
              WHERE wake_event_id = ? AND claim_token = ? AND status = 'pending'`,
          )
          .run(availableAt, reason, eventId, claimToken);
        if (updated.changes !== 1) {
          throw new WakeClaimLostError(eventId);
        }
      }
    });
  }

  retarget(eventIds: string[], claimToken: string, recipient: SessionAddress): void {
    this.write(() => {
      for (const eventId of eventIds) {
        // Keep the claim: the caller is about to deliver with this token.
        const updated = this.db
          .prepare(
            `UPDATE wake_events
                SET recipient_json = ?, last_error = NULL
              WHERE wake_event_id = ? AND claim_token = ? AND status = 'pending'`,
          )
          .run(JSON.stringify(recipient), eventId, claimToken);
        if (updated.changes !== 1) {
          throw new WakeClaimLostError(eventId);
        }
      }
    });
  }

  retargetUnaddressed(recipient: SessionAddress): number {
    if (!recipient.sessionID) return 0;
    return this.write(() => {
      const now = nowIso();
      const updated = this.db
        .prepare(
          `UPDATE wake_events
              SET recipient_json = ?, last_error = NULL,
                  available_at = CASE WHEN available_at > ? THEN ? ELSE available_at END
            WHERE status = 'pending'
              AND json_extract(recipient_json, '$.sessionID') = ''`,
        )
        .run(JSON.stringify(recipient), now, now);
      return updated.changes;
    });
  }

  private setBatchCost(
    batchId: string,
    state: "known" | "unknown",
    cost?: number,
    error?: string,
    model?: string,
  ): boolean {
    if (state === "known" && (cost === undefined || !Number.isFinite(cost) || cost < 0)) {
      throw new Error("wake: known batch cost must be finite and non-negative");
    }
    if (state === "unknown" && !error) throw new Error("wake: unknown batch cost requires a reason");
    const updated = this.db
      .prepare(
        `UPDATE wake_batches
            SET cost_state = ?, cost = ?, cost_error = ?, model_ref = COALESCE(model_ref, ?)
          WHERE batch_id = ? AND cost_state IN ('pending', 'unknown')`,
      )
      .run(
        state,
        state === "known" ? cost : null,
        state === "unknown" ? error : null,
        model ?? null,
        batchId,
      );
    return updated.changes === 1;
  }

  async reconcileCosts(
    client: OpenCodeClient,
    limit = 20,
    eventIds?: string[],
    options: WakeRequestOptions = {},
  ): Promise<number> {
    if (this.legacy) return 0;
    const params: unknown[] = [];
    let eventScope = "";
    if (eventIds !== undefined) {
      if (eventIds.length === 0) return 0;
      eventScope = ` AND e.wake_event_id IN (${eventIds.map(() => "?").join(",")})`;
      params.push(...eventIds);
    }

    const batches = this.db
      .prepare(
        `SELECT b.* FROM wake_batches b
          WHERE b.cost_state IN ('pending', 'unknown')
            AND EXISTS (
              SELECT 1 FROM wake_events e
               WHERE e.batch_id = b.batch_id AND e.status = 'delivered'${eventScope}
            )
          ORDER BY b.created_at ASC, b.batch_id ASC
          LIMIT ?`,
      )
      .all(...params, Math.max(0, Math.trunc(limit))) as WakeBatchRow[];

    const deadlineAt = options.deadlineAt ?? Number.POSITIVE_INFINITY;
    const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    let reconciled = 0;
    for (const batch of batches) {
      if (options.signal?.aborted || Date.now() >= deadlineAt) break;
      const sessionID = toAddress(batch.recipient_json).sessionID;
      if (!sessionID) {
        this.setBatchCost(batch.batch_id, "unknown", undefined, "recipient session is unavailable");
        continue;
      }
      if (batch.cost_baseline === null || !Number.isFinite(batch.cost_baseline) || batch.cost_baseline < 0) {
        this.setBatchCost(batch.batch_id, "unknown", undefined, "delivery baseline is unavailable");
        continue;
      }

      try {
        const info = await withRequestDeadline(
          options.signal,
          deadlineAt,
          httpTimeoutMs,
          "session.get(reconcile)",
          (signal) => client.session.get({ sessionID }, { signal }),
        );
        const reported = info.cost ?? 0;
        if (!Number.isFinite(reported) || reported < 0) {
          this.setBatchCost(batch.batch_id, "unknown", undefined, "invalid reported session cost");
          continue;
        }
        if (reported < batch.cost_baseline) {
          this.setBatchCost(batch.batch_id, "unknown", undefined, "session cost moved backwards");
          continue;
        }
        const delta = reported - batch.cost_baseline;
        const model = batch.model_ref ?? modelRef(info.model);
        if (!batch.model_ref && model) {
          this.db.prepare(`UPDATE wake_batches SET model_ref = ? WHERE batch_id = ?`).run(model, batch.batch_id);
        }
        if (delta > 0) {
          if (this.setBatchCost(batch.batch_id, "known", delta, undefined, model)) reconciled++;
          continue;
        }
        if (model && isFreeModel(model)) {
          if (this.setBatchCost(batch.batch_id, "known", 0, undefined, model)) reconciled++;
          continue;
        }

        const afterTokens = info.tokens ? toTokens(info.tokens) : undefined;
        if (afterTokens !== undefined && !validTokens(afterTokens)) {
          this.setBatchCost(batch.batch_id, "unknown", undefined, "invalid session token usage", model);
          continue;
        }
        if (afterTokens === undefined) {
          this.setBatchCost(batch.batch_id, "unknown", undefined, "session token usage is unavailable", model);
          continue;
        }
        const beforeTokens = tokensFromJson(batch.tokens_baseline_json);
        if (!beforeTokens) {
          this.setBatchCost(batch.batch_id, "unknown", undefined, "token baseline is unavailable", model);
          continue;
        }
        const grown = deltaTokens(afterTokens, beforeTokens);
        if (grown && tokenTotal(grown) > 0) {
          const estimated = model ? estimateCost(model, grown) : undefined;
          if (estimated !== undefined) {
            if (this.setBatchCost(batch.batch_id, "known", estimated, undefined, model)) reconciled++;
          } else {
            this.setBatchCost(
              batch.batch_id,
              "unknown",
              undefined,
              model ? `cost is unknown for model ${model}` : "session model is unavailable",
              model,
            );
          }
          continue;
        }

        // No reported or token spend yet: the queued turn may still be running.
        if (!model || !hasModelPrice(model)) {
          this.setBatchCost(
            batch.batch_id,
            "unknown",
            undefined,
            model ? `cost is unknown for model ${model}` : "session model is unavailable",
            model,
          );
        }
      } catch (caught) {
        if (options.signal?.aborted || Date.now() >= deadlineAt) continue;
        this.setBatchCost(
          batch.batch_id,
          "unknown",
          undefined,
          `cost reconcile failed: ${caught instanceof Error ? caught.message : String(caught)}`,
        );
      }
    }

    return reconciled;
  }

  costSummaryOf(eventIds: string[]): WakeCostSummary {
    if (eventIds.length === 0) {
      return { state: "known", cost: 0, pendingBatches: 0, unknownBatches: 0 };
    }
    const placeholders = eventIds.map(() => "?").join(",");
    const rows = this.legacy
      ? (this.db
          .prepare(`SELECT * FROM wake_events WHERE wake_event_id IN (${placeholders})`)
          .all(...eventIds) as WakeListRow[])
      : (this.db
          .prepare(
            `SELECT w.*, b.prompt_id, b.model_ref, b.cost_state, b.cost AS batch_cost
               FROM wake_events w
               LEFT JOIN wake_batches b ON b.batch_id = w.batch_id
              WHERE w.wake_event_id IN (${placeholders})`,
          )
          .all(...eventIds) as WakeListRow[]);

    const groups = new Map<string, WakeListRow>();
    for (const row of rows) {
      const key = row.batch_id ?? row.wake_event_id;
      if (!groups.has(key)) groups.set(key, row);
    }
    let cost = 0;
    let pendingBatches = 0;
    let unknownBatches = 0;
    for (const row of groups.values()) {
      const state = row.cost_state ?? legacyCostState(row) ?? "pending";
      const value = row.batch_cost ?? row.cost;
      if (state === "known") {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) cost += value;
        else unknownBatches++;
      } else if (state === "unknown") {
        unknownBatches++;
      } else {
        pendingBatches++;
      }
    }
    return {
      state: unknownBatches > 0 ? "unknown" : pendingBatches > 0 ? "pending" : "known",
      cost,
      pendingBatches,
      unknownBatches,
    };
  }

  costOf(eventIds: string[]): number {
    return this.costSummaryOf(eventIds).cost;
  }

  stats(): WakeStats {
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) AS total FROM wake_events GROUP BY status`)
      .all() as Array<{ status: WakeStatus; total: number }>;
    const counts = new Map(rows.map((row) => [row.status, row.total]));

    let knownCost = 0;
    let pendingCostBatches = 0;
    let unknownCostBatches = 0;
    if (this.legacy) {
      const costRows = this.db
        .prepare(
          `SELECT COALESCE(batch_id, wake_event_id) AS grp,
                  MAX(cost) AS cost,
                  MAX(cost_baseline) AS baseline
             FROM wake_events
            WHERE status = 'delivered'
            GROUP BY COALESCE(batch_id, wake_event_id)`,
        )
        .all() as Array<{ grp: string; cost: number | null; baseline: number | null }>;
      for (const row of costRows) {
        if (typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost >= 0) knownCost += row.cost;
        else if (row.baseline === null) unknownCostBatches++;
        else pendingCostBatches++;
      }
    } else {
      const costRows = this.db
        .prepare(
          `SELECT b.cost_state, b.cost FROM wake_batches b
            WHERE EXISTS (
              SELECT 1 FROM wake_events e
               WHERE e.batch_id = b.batch_id AND e.status = 'delivered'
            )`,
        )
        .all() as Array<{ cost_state: WakeCostState; cost: number | null }>;
      for (const row of costRows) {
        if (row.cost_state === "known") {
          if (typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost >= 0) {
            knownCost += row.cost;
          } else {
            unknownCostBatches++;
          }
        } else if (row.cost_state === "unknown") {
          unknownCostBatches++;
        } else {
          pendingCostBatches++;
        }
      }
    }

    const next = this.db
      .prepare(`SELECT MIN(available_at) AS at FROM wake_events WHERE status = 'pending'`)
      .get() as { at: string | null };

    return {
      pending: counts.get("pending") ?? 0,
      delivered: counts.get("delivered") ?? 0,
      failed: counts.get("failed") ?? 0,
      expired: counts.get("expired") ?? 0,
      cancelled: counts.get("cancelled") ?? 0,
      knownCost,
      pendingCostBatches,
      unknownCostBatches,
      nextAt: next.at ?? undefined,
    };
  }

  list(filter: { status?: WakeStatus; limit?: number } = {}): WakeEvent[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.status !== undefined) {
      conditions.push(this.legacy ? "status = ?" : "w.status = ?");
      params.push(filter.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const requested = filter.limit ?? 100;
    const limit = Number.isFinite(requested) ? Math.max(0, Math.trunc(requested)) : 100;

    const rows = this.legacy
      ? (this.db
          .prepare(`SELECT * FROM wake_events ${where} ORDER BY created_at DESC LIMIT ?`)
          .all(...params, limit) as WakeListRow[])
      : (this.db
          .prepare(
            `SELECT w.*, b.prompt_id, b.model_ref, b.cost_state, b.cost AS batch_cost
               FROM wake_events w
               LEFT JOIN wake_batches b ON b.batch_id = w.batch_id
              ${where}
              ORDER BY w.created_at DESC LIMIT ?`,
          )
          .all(...params, limit) as WakeListRow[]);
    return rows.map(toEvent);
  }

  close(): void {
    this.db.close();
  }

  private mustRow(wakeEventId: string): WakeRow {
    const row = this.db
      .prepare(`SELECT * FROM wake_events WHERE wake_event_id = ?`)
      .get(wakeEventId) as WakeRow | undefined;
    if (!row) throw new Error(`wake: event not found: ${wakeEventId}`);
    return row;
  }

  private mustRowByDedup(dedupKey: string): WakeRow {
    const row = this.db
      .prepare(`SELECT * FROM wake_events WHERE dedup_key = ?`)
      .get(dedupKey) as WakeRow | undefined;
    if (!row) throw new Error(`wake: event not found for ${dedupKey}`);
    return row;
  }
}

export function openWake(projectDir: string): WakeQueue {
  return new SqliteWake(openStore(projectDir), projectDir);
}

/**
 * Opens an existing outbox without creating or migrating anything. A board
 * created before wake existed simply has no outbox yet; report that instead of
 * a raw `no such table`.
 */
export function openWakeReadonly(projectDir: string): WakeQueue | undefined {
  const db = openStoreReadonly(projectDir);
  if (!db) return undefined;

  const table = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wake_events'`)
    .get() as { name: string } | undefined;
  if (!table) {
    db.close();
    return undefined;
  }
  const batches = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wake_batches'`)
    .get() as { name: string } | undefined;
  return new SqliteWake(db, projectDir, batches === undefined);
}

function payloadField(payload: unknown, key: string): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function renderWake(events: WakeEvent[]): string {
  const lines = [
    `[deus] ${events.length === 1 ? "a task needs you" : `${events.length} tasks need you`}`,
  ];
  for (const event of events) {
    const title = payloadField(event.payload, "title") ?? event.boardTaskId ?? "untitled";
    const status = payloadField(event.payload, "status");
    const summary = payloadField(event.payload, "summary");
    const note = payloadField(event.payload, "note");
    const verification = event.payload as { verification?: { status?: string } } | undefined;
    const gate = verification?.verification?.status;

    const details = [
      status ? `status: ${status}` : undefined,
      gate ? `gate: ${gate}` : undefined,
      summary ? `summary: ${summary}` : undefined,
      note ? `note: ${note}` : undefined,
    ].filter(Boolean);

    lines.push(`- ${event.eventType} ${event.boardTaskId ?? "-"} "${title}"`);
    if (details.length > 0) lines.push(`  ${details.join(", ")}`);
  }
  const types = new Set(events.map((event) => event.eventType));
  const footer =
    types.size === 1 && events[0].eventType === "task/blocked"
      ? "Decide how to unblock: retry | cancel."
      : "Reply with a decision (accept | rework | retry).";

  lines.push("", footer);
  return lines.join("\n");
}

type WakeFinalizeAction = "complete" | "fail";

async function finalizeWakeClaim(
  queue: WakeQueue,
  eventIds: string[],
  claimToken: string,
  action: WakeFinalizeAction,
  error: string | undefined,
  deadlineAt: number,
  leaseMs: number,
  signal: AbortSignal | undefined,
): Promise<{ ok: boolean; claimLost?: boolean; error?: string }> {
  const finalizeDeadline = Math.min(deadlineAt, Date.now() + OUTBOX_COMMIT_TIMEOUT_MS);
  let lastError = "outbox finalization failed";

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (Date.now() >= finalizeDeadline) break;
    try {
      queue.renew(eventIds, claimToken, leaseMs);
      if (action === "complete") {
        queue.complete(eventIds, claimToken);
      } else {
        queue.fail(eventIds, claimToken, error ?? "message was not accepted");
      }
      return { ok: true };
    } catch (caught) {
      if (caught instanceof WakeClaimLostError) {
        return { ok: false, claimLost: true, error: caught.message };
      }
      lastError = caught instanceof Error ? caught.message : String(caught);
      if (attempt < 3) {
        await sleepWithDeadline(
          25 * attempt,
          signal,
          finalizeDeadline,
          "wake outbox retry",
        ).catch(() => undefined);
      }
    }
  }

  return { ok: false, error: lastError };
}

async function sessionBaseline(
  client: OpenCodeClient,
  sessionID: string,
  options: WakeRequestOptions,
): Promise<BaselineSnapshot | undefined> {
  try {
    const info = await withRequestDeadline(
      options.signal,
      options.deadlineAt ?? Date.now() + DEFAULT_HTTP_TIMEOUT_MS,
      options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
      "session.get(baseline)",
      (signal) => client.session.get({ sessionID }, { signal }),
    );
    const cost = info.cost ?? 0;
    const tokens = info.tokens ? toTokens(info.tokens) : undefined;
    if (!Number.isFinite(cost) || cost < 0 || (tokens !== undefined && !validTokens(tokens))) {
      return undefined;
    }
    return {
      cost,
      tokens,
      model: modelRef(info.model),
    };
  } catch {
    return undefined;
  }
}

/**
 * Delivers one wave of pending events. Messages are only queued (`wait:false`),
 * so the wave never blocks on an agent's turn.
 *
 * Hard limits: delivered messages and wall-clock. `maxCost` is soft and scoped
 * to this wave: only the reconciled cost of the events this wave delivered
 * counts, so lifetime spend can never lock the queue.
 */
export async function runWave(
  client: OpenCodeClient,
  queue: WakeQueue,
  options: WaveOptions = {},
): Promise<WaveResult> {
  const maxCost = options.maxCost ?? DEFAULT_MAX_COST;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxWallMs =
    Number.isFinite(options.maxWallMs) && (options.maxWallMs ?? 0) > 0
      ? (options.maxWallMs as number)
      : DEFAULT_MAX_WALL_MS;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const httpTimeoutMs =
    Number.isFinite(options.httpTimeoutMs) && (options.httpTimeoutMs ?? 0) > 0
      ? (options.httpTimeoutMs as number)
      : DEFAULT_HTTP_TIMEOUT_MS;
  const started = Date.now();
  const deadlineAt = started + maxWallMs;
  const expiredBefore = queue.stats().expired;

  const result: WaveResult = {
    delivered: 0,
    messages: 0,
    failed: 0,
    expired: 0,
    skipped: 0,
    cost: 0,
    costState: "known",
    warnings: [],
    outcome: "done",
    pendingLeft: 0,
  };

  if (options.dryRun) {
    result.skipped = queue.list({ status: "pending", limit: maxSteps }).length;
    result.pendingLeft = queue.stats().pending;
    return result;
  }

  if (isWakeDisabled(queue.projectDir)) {
    result.outcome = "disabled";
    result.pendingLeft = queue.stats().pending;
    return result;
  }
  if (options.signal?.aborted) {
    result.outcome = "aborted";
    result.pendingLeft = queue.stats().pending;
    return result;
  }

  const deliveredIds: string[] = [];
  let waveCost = 0;
  let costWarningAdded = false;
  const refreshWaveCost = async (): Promise<void> => {
    if (deliveredIds.length === 0) return;
    await queue.reconcileCosts(client, deliveredIds.length, deliveredIds, {
      signal: options.signal,
      deadlineAt,
      httpTimeoutMs,
    });
    const summary = queue.costSummaryOf(deliveredIds);
    waveCost = summary.cost;
    result.costState = summary.state;
    if (summary.state === "unknown" && !costWarningAdded) {
      costWarningAdded = true;
      result.warnings.push(
        `wake cost is unknown for ${summary.unknownBatches} batch(es); continuing with known subtotal ~$${summary.cost.toFixed(4)}`,
      );
    }
  };
  const stopForUnsafeOutbox = (reason: string): void => {
    result.error = reason;
    try {
      disableWake(queue.projectDir, reason);
    } catch (error) {
      result.error = `${reason}; could not write wake.disabled: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
    result.outcome = "disabled";
  };

  // A lead registered after the events were written must not wait for the
  // defer delay.
  const knownLead = readLeadSession(queue.projectDir);
  if (knownLead) queue.retargetUnaddressed(knownLead);

  let iterations = 0;
  while (true) {
    // Safety net: every branch must either deliver, fail, or advance a retry
    // time. This guards against a future change that makes one of them a no-op.
    if (++iterations > 10_000) {
      result.outcome = "aborted";
      break;
    }
    if (isWakeDisabled(queue.projectDir)) {
      result.outcome = "disabled";
      break;
    }
    if (options.signal?.aborted) {
      result.outcome = "aborted";
      break;
    }
    if (Date.now() >= deadlineAt) {
      result.outcome = queue.stats().pending > 0 ? "budget_exhausted" : "done";
      break;
    }

    // Reconcile only the events this wave delivered: their turns may already
    // have answered, and their cost belongs to this wave's soft budget.
    await refreshWaveCost();

    if (result.messages >= maxSteps || Date.now() >= deadlineAt) {
      result.outcome = queue.stats().pending > 0 ? "budget_exhausted" : "done";
      break;
    }
    if (waveCost >= maxCost) {
      result.outcome = queue.stats().pending > 0 ? "budget_exhausted" : "done";
      break;
    }

    // A claim must outlive the worst-case baseline + snapshot + prompt and the
    // bounded outbox commit. The delivery itself gets the same explicit budget.
    const maxDeliveryMs = Math.max(
      1_000,
      MAX_LEASE_MS - OUTBOX_COMMIT_TIMEOUT_MS - LEASE_MARGIN_MS,
    );
    const deliveryBudgetMs = Math.max(
      1_000,
      Math.min(
        httpTimeoutMs * HTTP_CALLS_PER_DELIVERY + LEASE_MARGIN_MS,
        remainingMs(deadlineAt),
        maxDeliveryMs,
      ),
    );
    const leaseMs = Math.min(
      MAX_LEASE_MS,
      deliveryBudgetMs + OUTBOX_COMMIT_TIMEOUT_MS + LEASE_MARGIN_MS,
    );
    const claim = queue.claim({ coalesceMs, leaseMs });
    if (!claim) {
      if (isWakeDisabled(queue.projectDir)) result.outcome = "disabled";
      break;
    }

    const ids = claim.events.map((event) => event.wakeEventId);
    let delivery = claim.delivery;
    let address = delivery?.recipient ?? claim.events[0].recipient;

    if (!delivery && !address.sessionID) {
      const lead = readLeadSession(queue.projectDir);
      if (!lead) {
        // Not a delivery failure: the lead was not registered yet. Keep the
        // event pending and visible instead of burning its attempts.
        try {
          queue.defer(ids, claim.claimToken, "no recipient session; run --wake-register");
        } catch {
          // A concurrent cancel: nothing left to defer.
        }
        result.skipped += ids.length;
        continue;
      }
      try {
        queue.retarget(ids, claim.claimToken, lead);
      } catch {
        // A concurrent cancel or a lease takeover: not ours to deliver anymore.
        result.skipped += ids.length;
        continue;
      }
      address = lead;
    }

    const deliveryDeadlineAt = Math.min(deadlineAt, Date.now() + deliveryBudgetMs);
    if (!delivery) {
      const baseline = await sessionBaseline(client, address.sessionID, {
        signal: options.signal,
        deadlineAt: deliveryDeadlineAt,
        httpTimeoutMs,
      });
      try {
        delivery = queue.prepareDelivery({
          eventIds: ids,
          claimToken: claim.claimToken,
          recipient: address,
          text: renderWake(claim.events),
          baseline,
        });
      } catch (caught) {
        if (caught instanceof WakeClaimLostError) {
          result.skipped += ids.length;
          continue;
        }
        result.skipped += ids.length;
        result.error = `could not prepare wake delivery: ${
          caught instanceof Error ? caught.message : String(caught)
        }`;
        result.outcome = options.signal?.aborted ? "aborted" : "budget_exhausted";
        break;
      }
    }

    address = delivery.recipient;
    let delivered = false;
    let deliveryUnknown = false;
    let error: string | undefined;

    try {
      const response = await followUp(client, {
        sessionID: address.sessionID,
        id: delivery.promptId,
        text: delivery.text,
        wait: false,
        signal: options.signal,
        deadlineAt: deliveryDeadlineAt,
        httpTimeoutMs,
      });
      delivered = response.delivered === true;
      deliveryUnknown = response.deliveryUnknown === true;
      error = response.error;
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }

    if (!delivered && !deliveryUnknown && options.signal?.aborted) {
      // No prompt was accepted. Leave the prepared claim to expire rather than
      // writing a new outbox transition after the operator stopped the wave.
      result.outcome = "aborted";
      break;
    }

    if (deliveryUnknown) {
      const finalized = await finalizeWakeClaim(
        queue,
        ids,
        claim.claimToken,
        "fail",
        error ?? "prompt delivery unknown",
        deadlineAt,
        leaseMs,
        options.signal,
      );
      if (finalized.ok) {
        result.failed += ids.length;
      } else if (finalized.claimLost) {
        result.skipped += ids.length;
      } else {
        result.skipped += ids.length;
        stopForUnsafeOutbox(
          `delivery unknown, retry outbox transition failed: ${finalized.error ?? "unknown error"}`,
        );
        break;
      }
      continue;
    }

    if (delivered) {
      result.messages += 1;
      const finalized = await finalizeWakeClaim(
        queue,
        ids,
        claim.claimToken,
        "complete",
        undefined,
        deadlineAt,
        leaseMs,
        options.signal,
      );
      if (finalized.ok) {
        result.delivered += ids.length;
        deliveredIds.push(...ids);
      } else if (finalized.claimLost) {
        result.skipped += ids.length;
      } else {
        result.skipped += ids.length;
        stopForUnsafeOutbox(
          `delivery may have happened, outbox commit failed: ${finalized.error ?? "unknown error"}`,
        );
        break;
      }
    } else {
      const finalized = await finalizeWakeClaim(
        queue,
        ids,
        claim.claimToken,
        "fail",
        error ?? "message was not accepted",
        deadlineAt,
        leaseMs,
        options.signal,
      );
      if (finalized.ok) {
        result.failed += ids.length;
      } else if (finalized.claimLost) {
        result.skipped += ids.length;
      } else {
        // No accepted prompt here, so retry is safe. Leave the event pending
        // rather than disabling the whole queue on an ordinary wave timeout.
        result.skipped += ids.length;
        result.error = `outbox failure transition failed: ${finalized.error ?? "unknown error"}`;
        result.outcome = options.signal?.aborted ? "aborted" : "budget_exhausted";
        break;
      }
    }
  }

  if (deliveredIds.length > 0 && Date.now() < deadlineAt && !options.signal?.aborted) {
    await refreshWaveCost();
  } else if (deliveredIds.length > 0) {
    const summary = queue.costSummaryOf(deliveredIds);
    waveCost = summary.cost;
    result.costState = summary.state;
    if (summary.state === "unknown" && !costWarningAdded) {
      costWarningAdded = true;
      result.warnings.push(
        `wake cost is unknown for ${summary.unknownBatches} batch(es); continuing with known subtotal ~$${summary.cost.toFixed(4)}`,
      );
    }
  }

  const stats = queue.stats();
  result.expired = Math.max(0, stats.expired - expiredBefore);
  result.pendingLeft = stats.pending;
  result.cost = waveCost;
  return result;
}
