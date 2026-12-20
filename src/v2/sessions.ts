import fs from "node:fs";

import type { OpenCodeClient } from "./client.ts";
import type { Board } from "./board.ts";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  RequestAbortedError,
  RequestTimeoutError,
  sleepWithDeadline,
  withRequestDeadline,
} from "./http.ts";
import { parseModelRef } from "./model.ts";
import { estimateCost, isFreeModel } from "./pricing.ts";
import { runDirFor } from "./pipeline.ts";
import type { GateResult, PermissionRule, TokenUsage } from "./types.ts";

export const DEFAULT_FOLLOWUP_TIMEOUT_MS = 120_000;
export const DEFAULT_FIRST_OUTPUT_MS = 60_000;
const POLL_MS = 250;
const MAX_CONSECUTIVE_LIST_ERRORS = 5;

export interface SessionAddress {
  sessionID: string;
  /** Metadata, not the identifier. */
  runId?: string;
  stepId?: string;
  agent?: string;
}

export interface FollowUpInput {
  sessionID: string;
  text: string;
  /** Stable service message id. Reusing it makes prompt admission idempotent. */
  id?: string;
  /** Default 120 s. Non-finite or non-positive values fall back to the default. */
  timeoutMs?: number;
  /** Default 60 s after our message is admitted. */
  firstOutputMs?: number;
  /** false — only enqueue, do not wait for the answer. */
  wait?: boolean;
  /** Needed to price a turn when the provider reports no cost. */
  model?: string;
  signal?: AbortSignal;
  /** Per-call HTTP deadline, clamped to the absolute follow-up deadline. */
  httpTimeoutMs?: number;
  /** Optional earlier absolute deadline, e.g. the remaining wake-wave budget. */
  deadlineAt?: number;
}

export interface FollowUpResult {
  status: "completed" | "queued" | "failed";
  /**
   * The answer. On `completed` it is the full text; on `failed` it is set only
   * when the turn produced partial output (e.g. a truncated answer).
   */
  text?: string;
  /** Cost and tokens of this turn only: the delta since our message boundary. */
  cost?: number;
  tokens?: TokenUsage;
  /** Cost provenance of this turn; absent on failed turns that never finished. */
  costKnown?: boolean;
  costEstimated?: boolean;
  /** Set only when the turn itself failed; a board problem goes to `boardError`. */
  error?: string;
  sessionID: string;
  /** True once the service accepted the message, even if the answer timed out. */
  delivered?: boolean;
  /** The prompt was started, but timeout/abort left its acceptance unknown. */
  deliveryUnknown?: boolean;
  /** Stable id when supplied, otherwise the id returned by the service. */
  promptId?: string;
  /** What the service actually did: steer or queue. */
  delivery?: "steer" | "queue";
  /** Set when a board event was requested. */
  boardLogged?: boolean;
  /** Set when the board event was requested but could not be written. */
  boardError?: string;
}

/** The message fields the turn helpers read; the service sends more. */
export interface MessageLike {
  id: string;
  type: string;
  /** Persisted user messages carry the text here. */
  text?: string;
  finish?: string;
  content?: Array<{ type?: string; text?: string }>;
  /** Inbox messages carry the text under `payload`; kept for robustness. */
  payload?: { text?: string };
  error?: { message?: string } | string;
  time?: { created?: number; completed?: number };
}

interface Baseline {
  cost: number;
  tokens?: TokenUsage;
}

interface Snapshot extends Baseline {
  ids: Set<string>;
}

/** Deadlines of one runner-owned session call. */
export interface SessionRequestOptions {
  signal?: AbortSignal;
  deadlineAt: number;
  httpTimeoutMs: number;
}

function normalizeMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function formatWindow(ms: number): string {
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${Math.round(ms / 1_000)}s`;
}

function isMessage(value: unknown): value is MessageLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function isAssistant(message: MessageLike): boolean {
  return message.type === "assistant";
}

function userText(message: MessageLike): string | undefined {
  return message.text ?? message.payload?.text;
}

export function assistantText(message: MessageLike): string {
  return (message.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("");
}

export function toTokens(tokens: {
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
  const positive = (value: number): number => Math.max(0, value);
  return {
    input: positive(after.input - base.input),
    output: positive(after.output - base.output),
    reasoning: positive(after.reasoning - base.reasoning),
    cache: {
      read: positive(after.cache.read - base.cache.read),
      write: positive(after.cache.write - base.cache.write),
    },
  };
}

/** The transcript of a session, oldest first; one shared `message.list` call. */
export async function listSessionMessages(
  client: OpenCodeClient,
  sessionID: string,
  context: SessionRequestOptions,
): Promise<MessageLike[]> {
  const response = await withRequestDeadline(
    context.signal,
    context.deadlineAt,
    context.httpTimeoutMs,
    "message.list",
    (signal) => client.message.list({ sessionID, order: "asc" }, { signal }),
  );
  return (response.data as unknown[]).filter(isMessage);
}

async function snapshot(
  client: OpenCodeClient,
  sessionID: string,
  context: SessionRequestOptions,
): Promise<Snapshot> {
  const info = await withRequestDeadline(
    context.signal,
    context.deadlineAt,
    context.httpTimeoutMs,
    "session.get(snapshot)",
    (signal) => client.session.get({ sessionID }, { signal }),
  );
  const messages = await listSessionMessages(client, sessionID, context);
  return {
    cost: info.cost ?? 0,
    tokens: info.tokens ? toTokens(info.tokens) : undefined,
    ids: new Set(messages.map((message) => message.id)),
  };
}

/**
 * Boundary by the id we already know: the inbox id is echoed on the persisted
 * user message. -1 while that message is not in the transcript yet. A caller
 * that knows the id never falls back to guessing by text.
 */
export function findBoundaryById(
  messages: MessageLike[],
  inboxId: string | undefined,
): number {
  if (!inboxId) return -1;
  return messages.findIndex((message) => message.id === inboxId);
}

/**
 * The address of our own turn in the transcript. `session.prompt` returns the
 * inbox message; the persisted user message reuses its id (confirmed live), so
 * everything before this boundary belongs to an earlier turn.
 *
 * The id is the primary key. The text fallback exists for the case where the
 * service stops echoing the id; it refuses to guess when several new messages
 * carry the same text (two agents may send the same words), because a wrong
 * boundary would attribute another turn's answer to us.
 */
function findBoundary(
  messages: MessageLike[],
  inboxId: string | undefined,
  text: string,
  beforeIds: Set<string>,
  inboxCreated: number | undefined,
): number {
  const exact = findBoundaryById(messages, inboxId);
  if (exact >= 0) return exact;

  const candidates = messages
    .map((message, index) => ({ message, index }))
    .filter(
      ({ message }) =>
        message.type === "user" &&
        !beforeIds.has(message.id) &&
        userText(message) === text &&
        (inboxCreated === undefined || (message.time?.created ?? 0) >= inboxCreated),
    );

  if (candidates.length !== 1) return -1;
  return candidates[0].index;
}

/**
 * Message types that start a new block in the transcript. Our turn ends at the
 * first of them after the boundary: a later turn may not be marked `user`
 * (a subagent or a resumed run can write `synthetic`, `system`, `shell` or
 * `compaction`), and its `stop` must not become our answer.
 */
const TURN_BREAK_TYPES = new Set(["user", "synthetic", "system", "shell", "compaction"]);

/**
 * Assistant messages that belong to our turn: after our boundary and before the
 * next block. Informational messages (`idle`, `model-selected`, ...) are not a
 * boundary and are filtered out anyway.
 */
export function answerAfter(messages: MessageLike[], boundary: number): MessageLike[] {
  let end = messages.length;
  for (let index = boundary + 1; index < messages.length; index++) {
    if (TURN_BREAK_TYPES.has(messages[index].type)) {
      end = index;
      break;
    }
  }
  return messages.slice(boundary + 1, end).filter(isAssistant);
}

/**
 * A message that ends the turn unsuccessfully. `length` is included: a
 * truncated answer is not a completed one.
 */
function terminalFailure(message: MessageLike): string | undefined {
  const structured = message.error;
  const detail = typeof structured === "string" ? structured : structured?.message;
  if (detail) return detail;
  if (message.finish === "error") return "provider stopped the turn: error";
  if (message.finish === "content-filter") return "provider stopped the turn: content-filter";
  if (message.finish === "length") return "response truncated: finish=length";
  return undefined;
}

/**
 * A turn may add an errored message and then recover with a successful stop.
 * The later message wins, so a recovered turn is not reported as failed.
 */
function lastIndexWhere(
  answers: MessageLike[],
  predicate: (message: MessageLike) => boolean,
): number {
  for (let index = answers.length - 1; index >= 0; index--) {
    if (predicate(answers[index])) return index;
  }
  return -1;
}

export interface TurnClassification {
  /** Index of the last successful stop, -1 while the turn did not stop. */
  stoppedAt: number;
  /** Index of the last terminal failure, -1 when there is none. */
  failedAt: number;
  /** Reason of the failure at `failedAt`, when there is one. */
  failure?: string;
}

/**
 * Where a turn stands: the last stop and the last terminal failure. A failure
 * after the stop is still a failure; a stop after an errored message is a
 * recovered turn.
 */
export function classifyTurn(answers: MessageLike[]): TurnClassification {
  const failedAt = lastIndexWhere(
    answers,
    (message) => terminalFailure(message) !== undefined,
  );
  return {
    stoppedAt: lastIndexWhere(answers, (message) => message.finish === "stop"),
    failedAt,
    ...(failedAt >= 0 ? { failure: terminalFailure(answers[failedAt]) } : {}),
  };
}

export interface TurnCost {
  cost?: number;
  tokens?: TokenUsage;
  costKnown: boolean;
  costEstimated: boolean;
}

/**
 * Cost of one turn: the delta between the session snapshot after it and the
 * baseline taken at prompt admission. A reported delta wins; the model price
 * is the fallback; neither means unknown, never zero.
 */
export function turnCost(
  after: { cost?: number; tokens?: TokenUsage },
  baseline: SessionBaseline,
  model?: string,
): TurnCost {
  const tokens = deltaTokens(after.tokens, baseline.tokens);
  const reported = Math.max(0, (after.cost ?? 0) - baseline.cost);
  if (reported > 0) {
    return { cost: reported, tokens, costKnown: true, costEstimated: false };
  }
  if (model && tokens) {
    const estimated = estimateCost(model, tokens);
    if (estimated !== undefined) {
      return { cost: estimated, tokens, costKnown: true, costEstimated: !isFreeModel(model) };
    }
  }
  return { tokens, costKnown: false, costEstimated: false };
}

async function finish(
  client: OpenCodeClient,
  sessionID: string,
  baseline: Baseline,
  text: string,
  model: string | undefined,
  delivered: boolean,
  delivery: "steer" | "queue" | undefined,
  context: SessionRequestOptions,
): Promise<FollowUpResult> {
  let cost: number | undefined;
  let tokens: TokenUsage | undefined;
  let costKnown = false;
  let costEstimated = false;

  try {
    const after = await withRequestDeadline(
      context.signal,
      context.deadlineAt,
      context.httpTimeoutMs,
      "session.get(finish)",
      (signal) => client.session.get({ sessionID }, { signal }),
    );
    const turn = turnCost(
      { cost: after.cost, tokens: after.tokens ? toTokens(after.tokens) : undefined },
      baseline,
      model,
    );
    cost = turn.cost;
    tokens = turn.tokens;
    costKnown = turn.costKnown;
    costEstimated = turn.costEstimated;
  } catch {
    // The answer arrived; a failed metadata read must not discard it.
  }

  return {
    status: "completed",
    sessionID,
    text: text.trim(),
    cost,
    tokens,
    costKnown,
    costEstimated,
    delivered,
    delivery,
  };
}

/**
 * Inputs of one runner-owned OpenCode session. The session is the only unit
 * that owns a working directory and a permission overlay.
 */
export interface RunnerSessionInput {
  title: string;
  agent: string;
  model: string;
  directory: string;
  permissions: PermissionRule[];
  signal?: AbortSignal;
  /** Absolute deadline of this call; defaults to now + httpTimeoutMs. */
  deadlineAt?: number;
  httpTimeoutMs?: number;
}

/**
 * Creates one session on the shared service. This is the single
 * `session.create` path of the V2 runner: executor steps and conductor
 * children both go through it, so the request deadline and the session fields
 * stay in one place.
 */
export async function createRunnerSession(
  client: OpenCodeClient,
  input: RunnerSessionInput,
): Promise<{ id: string }> {
  const httpTimeoutMs = input.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const deadlineAt = input.deadlineAt ?? Date.now() + httpTimeoutMs;
  const session = await withRequestDeadline(
    input.signal,
    deadlineAt,
    httpTimeoutMs,
    "session.create",
    (signal) =>
      client.session.create(
        {
          title: input.title,
          agent: input.agent,
          model: parseModelRef(input.model),
          location: { directory: input.directory },
          permissions: input.permissions,
        },
        { signal },
      ),
  );
  return { id: session.id };
}

/** Cost and tokens of a session at one moment; a delta needs both ends. */
export interface SessionBaseline {
  cost: number;
  tokens?: TokenUsage;
}

/**
 * Snapshot taken when a prompt is admitted: the matching turn result is the
 * delta from it. A failed read is an error the caller decides how to treat; it
 * is never a silent zero baseline.
 */
export async function readSessionBaseline(
  client: OpenCodeClient,
  sessionID: string,
  options: { signal?: AbortSignal; deadlineAt?: number; httpTimeoutMs?: number } = {},
): Promise<SessionBaseline> {
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const deadlineAt = options.deadlineAt ?? Date.now() + httpTimeoutMs;
  const info = await withRequestDeadline(
    options.signal,
    deadlineAt,
    httpTimeoutMs,
    "session.get(baseline)",
    (signal) => client.session.get({ sessionID }, { signal }),
  );
  return {
    cost: info.cost ?? 0,
    tokens: info.tokens ? toTokens(info.tokens) : undefined,
  };
}

/**
 * Sends another turn into an existing session and, by default, waits for the
 * answer to *that* turn.
 *
 * The answer is located after the boundary of our own user message, not by a
 * raw "any new assistant message" diff: a running session keeps producing
 * output for the current turn, and a diff would return it as the follow-up
 * answer. Messages are explicitly queued (`delivery: "queue"`), so a running
 * session finishes its turn first.
 */
export async function followUp(
  client: OpenCodeClient,
  input: FollowUpInput,
): Promise<FollowUpResult> {
  const sessionID = input.sessionID;

  if (input.text.trim().length === 0) {
    return { status: "failed", sessionID, error: "message text is empty" };
  }
  if (input.signal?.aborted) {
    return { status: "failed", sessionID, error: "aborted before sending" };
  }

  const started = Date.now();
  const timeoutMs = normalizeMs(input.timeoutMs, DEFAULT_FOLLOWUP_TIMEOUT_MS);
  const firstOutputMs = normalizeMs(input.firstOutputMs, DEFAULT_FIRST_OUTPUT_MS);
  const requestedDeadline = Number.isFinite(input.deadlineAt)
    ? (input.deadlineAt as number)
    : started + timeoutMs;
  const deadlineAt = Math.min(requestedDeadline, started + timeoutMs);
  const context: SessionRequestOptions = {
    signal: input.signal,
    deadlineAt,
    httpTimeoutMs: input.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
  };

  let before: Snapshot;
  try {
    before = await snapshot(client, sessionID, context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "failed",
      sessionID,
      error:
        error instanceof RequestTimeoutError
          ? `follow-up timed out before sending: ${message}`
          : `session not found or unreadable: ${message}`,
    };
  }

  let inbox:
    | { id?: string; delivery?: "steer" | "queue"; time?: { created?: number } }
    | undefined;
  try {
    inbox = (await withRequestDeadline(
      input.signal,
      deadlineAt,
      context.httpTimeoutMs,
      "session.prompt",
      (signal) =>
        client.session.prompt(
          { sessionID, id: input.id, text: input.text, delivery: "queue" },
          { signal },
        ),
    )) as { id?: string; delivery?: "steer" | "queue"; time?: { created?: number } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const deliveryUnknown =
      error instanceof RequestTimeoutError || error instanceof RequestAbortedError;
    return {
      status: "failed",
      sessionID,
      error: deliveryUnknown ? `prompt delivery unknown: ${message}` : message,
      deliveryUnknown: deliveryUnknown || undefined,
      promptId: input.id,
    };
  }

  const delivered = true;
  const delivery = inbox?.delivery;

  if (input.wait === false) {
    return {
      status: "queued",
      sessionID,
      delivered,
      delivery,
      promptId: input.id ?? inbox?.id,
    };
  }

  let boundary = -1;
  let boundaryAt = 0;
  // Cost/tokens as of the boundary: the previous turn's spending must not be
  // counted as this turn's cost.
  let baseline: Baseline = { cost: before.cost, tokens: before.tokens };
  let consecutiveErrors = 0;

  while (Date.now() < deadlineAt) {
    if (input.signal?.aborted) {
      return {
        status: "failed",
        sessionID,
        delivered,
        delivery,
        error: "aborted while waiting; the message was already delivered",
      };
    }

    let messages: MessageLike[];
    try {
      messages = await listSessionMessages(client, sessionID, context);
      consecutiveErrors = 0;
    } catch (error) {
      if (error instanceof RequestAbortedError) {
        return {
          status: "failed",
          sessionID,
          delivered,
          delivery,
          error: "aborted while waiting; the message was already delivered",
        };
      }
      if (error instanceof RequestTimeoutError && Date.now() >= deadlineAt) break;

      consecutiveErrors++;
      if (consecutiveErrors >= MAX_CONSECUTIVE_LIST_ERRORS) {
        try {
          await withRequestDeadline(
            input.signal,
            deadlineAt,
            context.httpTimeoutMs,
            "session.get(probe)",
            (signal) => client.session.get({ sessionID }, { signal }),
          );
          consecutiveErrors = 0;
        } catch (probeError) {
          if (probeError instanceof RequestAbortedError) {
            return {
              status: "failed",
              sessionID,
              delivered,
              delivery,
              error: "aborted while waiting; the message was already delivered",
            };
          }
          if (probeError instanceof RequestTimeoutError && Date.now() >= deadlineAt) break;
          return {
            status: "failed",
            sessionID,
            delivered,
            delivery,
            error: `session not found: ${
              probeError instanceof Error ? probeError.message : String(probeError)
            }`,
          };
        }
      }
      try {
        await sleepWithDeadline(POLL_MS, input.signal, deadlineAt, "follow-up poll");
      } catch {
        return {
          status: "failed",
          sessionID,
          delivered,
          delivery,
          error: "aborted while waiting; the message was already delivered",
        };
      }
      continue;
    }

    if (boundary === -1) {
      boundary = findBoundary(messages, inbox?.id, input.text, before.ids, inbox?.time?.created);
      if (boundary >= 0) {
        boundaryAt = Date.now();
        try {
          const info = await withRequestDeadline(
            input.signal,
            deadlineAt,
            context.httpTimeoutMs,
            "session.get(boundary)",
            (signal) => client.session.get({ sessionID }, { signal }),
          );
          baseline = {
            cost: info.cost ?? before.cost,
            tokens: info.tokens ? toTokens(info.tokens) : before.tokens,
          };
        } catch (error) {
          if (error instanceof RequestAbortedError) {
            return {
              status: "failed",
              sessionID,
              delivered,
              delivery,
              error: "aborted while waiting; the message was already delivered",
            };
          }
          // Keep the pre-turn baseline; the delta is then slightly wide, but the
          // answer itself is unaffected.
        }
      }
    }

    if (boundary === -1) {
      try {
        await sleepWithDeadline(POLL_MS, input.signal, deadlineAt, "follow-up poll");
      } catch {
        return {
          status: "failed",
          sessionID,
          delivered,
          delivery,
          error: "aborted while waiting; the message was already delivered",
        };
      }
      continue;
    }

    const answers = answerAfter(messages, boundary);
    const turn = classifyTurn(answers);

    if (turn.failedAt > turn.stoppedAt) {
      // A truncated turn still produced useful text; return it next to the error.
      const partial = answers
        .slice(0, turn.failedAt + 1)
        .map(assistantText)
        .filter((part) => part.trim().length > 0)
        .join("\n\n")
        .trim();
      return {
        status: "failed",
        sessionID,
        delivered,
        delivery,
        error: turn.failure,
        text: partial.length > 0 ? partial : undefined,
      };
    }

    if (turn.stoppedAt >= 0) {
      const stopping = answers[turn.stoppedAt];
      // A final `stop` may be empty when the text arrived in an earlier part of
      // the same turn; join what the turn actually said before failing.
      const text =
        assistantText(stopping).trim() ||
        answers.map(assistantText).filter((part) => part.trim().length > 0).join("\n\n");
      if (text.trim().length === 0) {
        return {
          status: "failed",
          sessionID,
          delivered,
          delivery,
          error: "empty assistant response",
        };
      }
      return finish(client, sessionID, baseline, text, input.model, delivered, delivery, context);
    }

    if (Date.now() >= deadlineAt) break;
    if (Date.now() - boundaryAt > firstOutputMs) {
      let grew = false;
      try {
        const info = await withRequestDeadline(
          input.signal,
          deadlineAt,
          context.httpTimeoutMs,
          "session.get(progress)",
          (signal) => client.session.get({ sessionID }, { signal }),
        );
        const current = info.tokens ? toTokens(info.tokens) : undefined;
        grew = tokenTotal(current) > tokenTotal(baseline.tokens);
      } catch (error) {
        if (error instanceof RequestAbortedError) {
          return {
            status: "failed",
            sessionID,
            delivered,
            delivery,
            error: "aborted while waiting; the message was already delivered",
          };
        }
        grew = false;
      }
      // Either a fresh assistant message or token growth counts as progress.
      if (!grew && answers.length === 0 && Date.now() < deadlineAt) {
        return {
          status: "failed",
          sessionID,
          delivered,
          delivery,
          error: `no model output after ${formatWindow(firstOutputMs)}; the message is queued or the provider is silent`,
        };
      }
    }

    try {
      await sleepWithDeadline(POLL_MS, input.signal, deadlineAt, "follow-up poll");
    } catch {
      return {
        status: "failed",
        sessionID,
        delivered,
        delivery,
        error: "aborted while waiting; the message was already delivered",
      };
    }
  }

  return {
    status: "failed",
    sessionID,
    delivered,
    delivery,
    error: `follow-up timed out after ${formatWindow(Math.max(1, deadlineAt - started))}; the message may still be queued`,
  };
}

/** Parses `.deus/runs/<runId>/run.json` and finds the session of a step. */
export function resolveTaskSession(
  projectDir: string,
  executionRef: string,
): SessionAddress | undefined {
  const slash = executionRef.indexOf("/");
  if (slash <= 0 || slash === executionRef.length - 1) return undefined;

  const runId = executionRef.slice(0, slash);
  const stepId = executionRef.slice(slash + 1);

  let runDir: string;
  try {
    runDir = runDirFor(projectDir, runId);
  } catch {
    return undefined;
  }
  const file = `${runDir}/run.json`;
  if (!fs.existsSync(file)) return undefined;

  let state: unknown;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }

  if (typeof state !== "object" || state === null) return undefined;
  if ((state as { version?: unknown }).version !== 1) return undefined;

  const rawSteps = (state as { steps?: unknown }).steps;
  const steps: Array<Record<string, unknown>> = Array.isArray(rawSteps)
    ? (rawSteps as Array<Record<string, unknown>>)
    : [];

  // The last match wins: a resumed run may have rerun the same step.
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step?.stepId !== stepId) continue;
    if (typeof step.sessionID !== "string" || step.sessionID.length === 0) continue;
    return {
      sessionID: step.sessionID,
      runId,
      stepId,
      agent: typeof step.agent === "string" ? step.agent : undefined,
    };
  }

  return undefined;
}

const GATE_STATUSES = new Set(["passed", "failed", "skipped"]);
const CHECK_STATUSES = new Set(["passed", "failed", "timedOut"]);

/**
 * A stored baseline gate is only trusted when the fields its consumer
 * (`applyBaseline`) reads are present and well-typed; anything else is treated
 * as "no recorded baseline", never as a crash.
 */
function isGateResult(value: unknown): value is GateResult {
  if (typeof value !== "object" || value === null) return false;
  const gate = value as { status?: unknown; checks?: unknown };
  if (typeof gate.status !== "string" || !GATE_STATUSES.has(gate.status)) return false;
  if (!Array.isArray(gate.checks)) return false;
  return gate.checks.every((check) => {
    if (typeof check !== "object" || check === null) return false;
    const record = check as Record<string, unknown>;
    return (
      typeof record.name === "string" &&
      typeof record.status === "string" &&
      CHECK_STATUSES.has(record.status) &&
      typeof record.output === "string" &&
      typeof record.durationMs === "number"
    );
  });
}

/**
 * Reads the durable baseline of a team run from its `run.json`: the HEAD the
 * run started from and the checks as they were then. Never throws — a missing
 * or malformed baseline simply means there is none recorded.
 */
export function readRunBaseline(
  projectDir: string,
  runId: string,
): { head: string; gate: GateResult } | undefined {
  try {
    const file = `${runDirFor(projectDir, runId)}/run.json`;
    if (!fs.existsSync(file)) return undefined;
    const state = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    if (typeof state !== "object" || state === null) return undefined;
    const head = state.baselineHead;
    if (typeof head !== "string" || head.length === 0) return undefined;
    if (!isGateResult(state.baselineGate)) return undefined;
    return { head, gate: state.baselineGate };
  } catch {
    return undefined;
  }
}

/**
 * Writes the run baseline into `run.json`, keeping the recorded step sessions.
 * A pipeline run state is refused, exactly as in `recordStepSession`.
 */
export function writeRunBaseline(
  projectDir: string,
  runId: string,
  baseline: { head: string; gate: GateResult },
): void {
  const runDir = runDirFor(projectDir, runId);
  const file = `${runDir}/run.json`;
  fs.mkdirSync(runDir, { recursive: true });

  // A directory where the file belongs cannot be replaced by rename; refuse
  // before writing anything so no partial record is left behind.
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
    throw new Error(`run ${runId} has a directory where run.json belongs; refusing to overwrite`);
  }

  let steps: Array<Record<string, unknown>> = [];
  if (fs.existsSync(file)) {
    try {
      const existing = JSON.parse(fs.readFileSync(file, "utf-8")) as {
        pipeline?: unknown;
        workDir?: unknown;
        steps?: unknown;
      };
      if (existing.pipeline !== undefined || existing.workDir !== undefined) {
        throw new Error(
          `run ${runId} belongs to a pipeline run; refusing to overwrite its state`,
        );
      }
      if (Array.isArray(existing.steps)) {
        steps = existing.steps as Array<Record<string, unknown>>;
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("belongs to a pipeline")) {
        throw error;
      }
      // A truncated file is replaced: it cannot be trusted anyway.
      steps = [];
    }
  }

  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    `${JSON.stringify(
      { version: 1, baselineHead: baseline.head, baselineGate: baseline.gate, steps },
      null,
      2,
    )}\n`,
    "utf-8",
  );
  fs.renameSync(tmp, file);
}

/**
 * Records the session of a run step so `resolveTaskSession` can find it later
 * (a rework wakes the agent that wrote the code). The file is the same shape
 * `pipeline.ts` writes; a full pipeline run state is never overwritten.
 */
export function recordStepSession(
  projectDir: string,
  runId: string,
  step: { stepId: string; sessionID: string; agent: string },
): void {
  if (step.sessionID.trim().length === 0) return;

  const runDir = runDirFor(projectDir, runId);
  const file = `${runDir}/run.json`;
  fs.mkdirSync(runDir, { recursive: true });

  let steps: Array<Record<string, unknown>> = [];
  let baselineHead: unknown;
  let baselineGate: unknown;
  if (fs.existsSync(file)) {
    try {
      const existing = JSON.parse(fs.readFileSync(file, "utf-8")) as {
        pipeline?: unknown;
        workDir?: unknown;
        steps?: unknown;
        baselineHead?: unknown;
        baselineGate?: unknown;
      };
      if (existing.pipeline !== undefined || existing.workDir !== undefined) {
        throw new Error(
          `run ${runId} belongs to a pipeline run; refusing to overwrite its state`,
        );
      }
      if (Array.isArray(existing.steps)) {
        steps = existing.steps as Array<Record<string, unknown>>;
      }
      // The run baseline survives every step record; it is never rewritten here.
      baselineHead = existing.baselineHead;
      baselineGate = existing.baselineGate;
    } catch (error) {
      if (error instanceof Error && error.message.includes("belongs to a pipeline")) {
        throw error;
      }
      // A truncated file is replaced: it cannot be trusted anyway.
      steps = [];
      baselineHead = undefined;
      baselineGate = undefined;
    }
  }

  steps.push({ stepId: step.stepId, sessionID: step.sessionID, agent: step.agent });

  const record: Record<string, unknown> = { version: 1, steps };
  if (baselineHead !== undefined) record.baselineHead = baselineHead;
  if (baselineGate !== undefined) record.baselineGate = baselineGate;

  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, file);
}

export interface MessageTaskInput {
  taskId: string;
  executionRef: string;
  text: string;
  wait?: boolean;
  timeoutMs?: number;
  firstOutputMs?: number;
  model?: string;
  signal?: AbortSignal;
  httpTimeoutMs?: number;
  deadlineAt?: number;
  /** Optional board: a delivered message is recorded as `task/message`. */
  board?: Board;
  /** Required together with `board`; without it the event is skipped loudly. */
  actor?: string;
}

/** Resolves a board task's session and sends it a message. */
export async function messageTask(
  client: OpenCodeClient,
  projectDir: string,
  input: MessageTaskInput,
): Promise<FollowUpResult> {
  if (input.text.trim().length === 0) {
    return { status: "failed", sessionID: "", error: "message text is empty" };
  }

  const address = resolveTaskSession(projectDir, input.executionRef);
  if (!address) {
    return {
      status: "failed",
      sessionID: "",
      error: `no session found for ${input.executionRef}`,
    };
  }

  const result = await followUp(client, {
    sessionID: address.sessionID,
    text: input.text,
    wait: input.wait,
    timeoutMs: input.timeoutMs,
    firstOutputMs: input.firstOutputMs,
    model: input.model,
    signal: input.signal,
    httpTimeoutMs: input.httpTimeoutMs,
    deadlineAt: input.deadlineAt,
  });

  if (input.board && result.delivered) {
    if (!input.actor) {
      result.boardLogged = false;
      result.boardError = "message delivered, but no actor was given: board event skipped";
    } else {
      try {
        input.board.addMessage(input.taskId, input.actor, input.text);
        result.boardLogged = true;
      } catch (error) {
        // The turn already happened; a board write failure must not lose it.
        result.boardLogged = false;
        result.boardError = `message delivered, but the board event failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
  }

  return result;
}
