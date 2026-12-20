import type { OpenCodeClient } from "./client.ts";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  RequestAbortedError,
  RequestTimeoutError,
  sleepWithDeadline,
  withRequestDeadline,
} from "./http.ts";
import { decidePermission, type PermissionPolicy } from "./permissions.ts";
import {
  answerAfter,
  assistantText,
  classifyTurn,
  findBoundaryById,
  listSessionMessages,
  readSessionBaseline,
  turnCost,
  type MessageLike,
  type SessionBaseline,
  type SessionRequestOptions,
} from "./sessions.ts";
import type { PermissionDecision, TokenUsage } from "./types.ts";

/**
 * Watching one live session: answering its permission requests by policy and
 * waiting for a turn to end. Two real consumers share it: the executor (its
 * permission loop) and the conductor (waiting for a child turn). The module
 * imports sessions, never the executor or the conductor.
 */

const POLL_MS = 250;
/** Same give-up policy as the follow-up loop: a burst of list errors is retried. */
const MAX_CONSECUTIVE_LIST_ERRORS = 5;
const DEFAULT_MAX_REPLY_ATTEMPTS = 5;
const PROGRESS_CHECK_MS = 1_000;

export interface AnswerPermissionsOptions {
  sessionID: string;
  /** Decides allow/deny for every pending request. */
  policy: PermissionPolicy;
  /** Ids already answered (restored on resume); every answer is added here. */
  handled: Set<string>;
  /** Per-request reply attempts, kept across polls; cleared after a success. */
  replyAttempts?: Map<string, number>;
  /** Give up on one request after this many failed replies (default 5). */
  maxReplyAttempts?: number;
  signal?: AbortSignal;
  deadlineAt: number;
  httpTimeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * Answers every pending permission request of the session once, by policy.
 * Answered ids go into `handled`, so a later poll (or a restored wait) never
 * answers the same request twice. Returns the decisions made in this pass.
 */
export async function answerPendingPermissions(
  client: OpenCodeClient,
  options: AnswerPermissionsOptions,
): Promise<PermissionDecision[]> {
  const log = options.log ?? ((): void => {});
  const attempts = options.replyAttempts ?? new Map<string, number>();
  const maxAttempts = options.maxReplyAttempts ?? DEFAULT_MAX_REPLY_ATTEMPTS;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const answered: PermissionDecision[] = [];

  let requests: Array<{
    id: string;
    action: string;
    resources: string[];
  }>;
  try {
    requests = await withRequestDeadline(
      options.signal,
      options.deadlineAt,
      httpTimeoutMs,
      "permission.list",
      (signal) => client.permission.list({ sessionID: options.sessionID }, { signal }),
    );
  } catch (error) {
    log(`permission poll failed: ${error instanceof Error ? error.message : String(error)}`);
    return answered;
  }

  for (const request of requests) {
    if (options.handled.has(request.id)) continue;

    const tried = attempts.get(request.id) ?? 0;
    if (tried >= maxAttempts) {
      options.handled.add(request.id);
      log(
        `permission reply failed ${maxAttempts} times, giving up: ${request.action} ${request.resources.join(" ")}`,
      );
      continue;
    }
    attempts.set(request.id, tried + 1);

    const verdict = decidePermission(options.policy, {
      action: request.action,
      resources: request.resources,
    });

    try {
      await withRequestDeadline(
        options.signal,
        options.deadlineAt,
        httpTimeoutMs,
        "permission.reply",
        (signal) =>
          client.permission.reply(
            {
              sessionID: options.sessionID,
              requestID: request.id,
              decision: verdict.decision === "allow" ? "once" : "reject",
              message: verdict.reason,
            },
            { signal },
          ),
      );
    } catch (error) {
      log(
        `permission reply failed, will retry: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    attempts.delete(request.id);
    options.handled.add(request.id);
    answered.push({
      requestID: request.id,
      action: request.action,
      resources: request.resources,
      decision: verdict.decision,
      reason: verdict.reason,
    });
    log(
      `permission ${verdict.decision}: ${request.action} ${request.resources.join(" ")} (${verdict.reason})`,
    );
  }

  return answered;
}

export interface WaitTurnOptions {
  sessionID: string;
  /** Id of our own user message; the turn boundary. */
  promptId: string;
  /** Cost/token snapshot at prompt admission; the result is the delta from it. */
  baseline?: SessionBaseline;
  /** Needed to price a turn when the provider reports no cost. */
  model?: string;
  /** Absolute deadline of the wait. */
  deadlineAt: number;
  signal?: AbortSignal;
  httpTimeoutMs?: number;
  /** How a pending permission request is answered. */
  policy: PermissionPolicy;
  /** Ids already answered; newly answered ids are added. */
  handled?: Set<string>;
  /** Awaited for every answered request, so the caller can persist the id. */
  onAnswered?: (decision: PermissionDecision) => void | Promise<void>;
  log?: (message: string) => void;
}

export interface WaitTurnResult {
  status: "idle" | "failed" | "timeout" | "aborted";
  /** Tail of the answer (idle) or the partial output (failed). */
  text?: string;
  cost?: number;
  tokens?: TokenUsage;
  costKnown: boolean;
  costEstimated: boolean;
  /** Permission requests answered during this wait. */
  permissionsAnswered: number;
  permissions: PermissionDecision[];
  /** The session disappeared; the caller marks the child lost, not failed. */
  sessionLost?: boolean;
  error?: string;
  /** Output grew during the wait: a new assistant message or more tokens. */
  progress: boolean;
}

/**
 * Waits for the turn that started at `promptId` to end, answering permission
 * requests by policy on the way. Timeout and abort are not errors: they say
 * the turn is still running. Cost is the delta from the admission baseline;
 * without one (or without a readable end) it stays unknown, never zero.
 */
export async function waitForSessionTurn(
  client: OpenCodeClient,
  options: WaitTurnOptions,
): Promise<WaitTurnResult> {
  const log = options.log ?? ((): void => {});
  const handled = options.handled ?? new Set<string>();
  const replyAttempts = new Map<string, number>();
  const permissions: PermissionDecision[] = [];
  const context: SessionRequestOptions = {
    signal: options.signal,
    deadlineAt: options.deadlineAt,
    httpTimeoutMs: options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
  };

  let progress = false;
  let answersSeen = 0;
  let tokenTotalSeen = 0;
  let consecutiveErrors = 0;
  let lastProgressCheck = 0;

  const result = (
    status: WaitTurnResult["status"],
    extra: Partial<WaitTurnResult> = {},
  ): WaitTurnResult => ({
    status,
    costKnown: false,
    costEstimated: false,
    permissionsAnswered: permissions.length,
    permissions,
    progress,
    ...extra,
  });

  const costOfTurn = async (): Promise<
    Pick<WaitTurnResult, "cost" | "tokens" | "costKnown" | "costEstimated">
  > => {
    if (options.baseline === undefined) return { costKnown: false, costEstimated: false };
    try {
      const after = await readSessionBaseline(client, options.sessionID, context);
      const turn = turnCost(after, options.baseline, options.model);
      return {
        cost: turn.cost,
        tokens: turn.tokens,
        costKnown: turn.costKnown,
        costEstimated: turn.costEstimated,
      };
    } catch (error) {
      log(`wait: cost read failed: ${error instanceof Error ? error.message : String(error)}`);
      return { costKnown: false, costEstimated: false };
    }
  };

  const poll = async (): Promise<void> => {
    try {
      await sleepWithDeadline(POLL_MS, options.signal, options.deadlineAt, "wait poll");
    } catch {
      throw new RequestAbortedError("wait poll");
    }
  };

  while (Date.now() < options.deadlineAt) {
    if (options.signal?.aborted) return result("aborted", { error: "aborted" });

    const answered = await answerPendingPermissions(client, {
      sessionID: options.sessionID,
      policy: options.policy,
      handled,
      replyAttempts,
      signal: options.signal,
      deadlineAt: options.deadlineAt,
      httpTimeoutMs: context.httpTimeoutMs,
      log,
    });
    for (const decision of answered) {
      permissions.push(decision);
      progress = true;
      try {
        await options.onAnswered?.(decision);
      } catch (error) {
        log(
          `wait: failed to persist handled permission ${decision.requestID}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    let messages: MessageLike[];
    try {
      messages = await listSessionMessages(client, options.sessionID, context);
      consecutiveErrors = 0;
    } catch (error) {
      if (error instanceof RequestAbortedError) return result("aborted", { error: "aborted" });
      if (error instanceof RequestTimeoutError && Date.now() >= options.deadlineAt) break;

      consecutiveErrors++;
      log(
        `wait: message list failed (${consecutiveErrors}/${MAX_CONSECUTIVE_LIST_ERRORS}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (consecutiveErrors >= MAX_CONSECUTIVE_LIST_ERRORS) {
        try {
          await readSessionBaseline(client, options.sessionID, context);
          consecutiveErrors = 0;
        } catch (probeError) {
          if (probeError instanceof RequestAbortedError) {
            return result("aborted", { error: "aborted" });
          }
          if (probeError instanceof RequestTimeoutError && Date.now() >= options.deadlineAt) {
            break;
          }
          return result("failed", {
            sessionLost: true,
            error: `session not found: ${
              probeError instanceof Error ? probeError.message : String(probeError)
            }`,
          });
        }
      }
      try {
        await poll();
      } catch {
        return result("aborted", { error: "aborted" });
      }
      continue;
    }

    const boundary = findBoundaryById(messages, options.promptId);
    if (boundary < 0) {
      try {
        await poll();
      } catch {
        return result("aborted", { error: "aborted" });
      }
      continue;
    }

    const answers = answerAfter(messages, boundary);
    if (answers.length > answersSeen) {
      answersSeen = answers.length;
      progress = true;
    }
    const turn = classifyTurn(answers);

    if (turn.failedAt > turn.stoppedAt) {
      const text = answers
        .slice(0, turn.failedAt + 1)
        .map(assistantText)
        .filter((part) => part.trim().length > 0)
        .join("\n\n")
        .trim();
      return result("failed", {
        ...(text.length > 0 ? { text } : {}),
        error: turn.failure ?? "the turn failed",
        ...(await costOfTurn()),
      });
    }

    if (turn.stoppedAt >= 0) {
      // A final `stop` may be empty when the text arrived in an earlier part of
      // the same turn; join what the turn actually said.
      const stopping = answers[turn.stoppedAt];
      const text =
        assistantText(stopping).trim() ||
        answers
          .map(assistantText)
          .filter((part) => part.trim().length > 0)
          .join("\n\n");
      if (text.trim().length === 0) {
        return result("failed", {
          error: "empty assistant response",
          ...(await costOfTurn()),
        });
      }
      return result("idle", { text: text.trim(), ...(await costOfTurn()) });
    }

    // Still running. Token growth is progress too, but it costs one read, so
    // it is checked at most once a second.
    if (Date.now() - lastProgressCheck >= PROGRESS_CHECK_MS) {
      lastProgressCheck = Date.now();
      try {
        const info = await readSessionBaseline(client, options.sessionID, context);
        const total = info.tokens
          ? info.tokens.input + info.tokens.output + info.tokens.reasoning
          : 0;
        if (total > tokenTotalSeen) {
          tokenTotalSeen = total;
          progress = true;
        }
      } catch (error) {
        if (error instanceof RequestAbortedError) return result("aborted", { error: "aborted" });
        if (error instanceof RequestTimeoutError && Date.now() >= options.deadlineAt) break;
        // A failed progress read is not a failed turn.
      }
    }

    try {
      await poll();
    } catch {
      return result("aborted", { error: "aborted" });
    }
  }

  return result("timeout", { error: "the deadline passed; the turn may still be running" });
}
