import type {
  PermissionRequest,
  SessionMessageAssistant,
  SessionMessageAssistantText,
  SessionMessageInfo,
  TokenUsageInfo,
} from "@opencode/client";

import { parseModelRef, type OpenCodeClient } from "./client.ts";
import {
  DEFAULT_CLEANUP_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  remainingMs,
  RequestAbortedError,
  RequestTimeoutError,
  sleepWithDeadline,
  withRequestDeadline,
} from "./http.ts";
import { decidePermission, DEFAULT_POLICY, type PermissionPolicy } from "./permissions.ts";
import { resolveCost } from "./pricing.ts";
import type { AgentWorkspace } from "./registry.ts";
import { isWriteStep, resolveSessionDirectory } from "./workspace.ts";
import type {
  Executor,
  ExecutorInput,
  PermissionDecision,
  PermissionRule,
  PipelineStepDef,
  StepExecution,
  TokenUsage,
} from "./types.ts";

export const SESSION_OVERLAY: PermissionRule[] = [
  { action: "shell", resource: "*", effect: "ask" },
  { action: "websearch", resource: "*", effect: "ask" },
  { action: "webfetch", resource: "*", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "ask" },
  { action: "read", resource: "**/.env", effect: "ask" },
  { action: "read", resource: "**/.env.*", effect: "ask" },
  { action: "read", resource: "**/.envrc", effect: "ask" },
  { action: "read", resource: "**/id_rsa", effect: "ask" },
  { action: "read", resource: "**/id_ed25519", effect: "ask" },
  { action: "read", resource: "**/*.pem", effect: "ask" },
  { action: "read", resource: "**/*.key", effect: "ask" },
  { action: "read", resource: "**/*.p12", effect: "ask" },
  { action: "read", resource: "**/*.pfx", effect: "ask" },
  { action: "read", resource: "**/.ssh/**", effect: "ask" },
  { action: "read", resource: "**/.aws/**", effect: "ask" },
  { action: "read", resource: "**/.gnupg/**", effect: "ask" },
  { action: "edit", resource: "**/.env", effect: "ask" },
  { action: "edit", resource: "**/.env.*", effect: "ask" },
  { action: "edit", resource: "**/.envrc", effect: "ask" },
  { action: "edit", resource: "**/*.pem", effect: "ask" },
  { action: "edit", resource: "**/*.key", effect: "ask" },
  { action: "edit", resource: "**/*.p12", effect: "ask" },
  { action: "edit", resource: "**/*.pfx", effect: "ask" },
  { action: "edit", resource: "**/id_rsa", effect: "ask" },
  { action: "edit", resource: "**/id_ed25519", effect: "ask" },
  { action: "edit", resource: "**/.ssh/**", effect: "ask" },
  { action: "edit", resource: "**/.aws/**", effect: "ask" },
  { action: "edit", resource: "**/.gnupg/**", effect: "ask" },
];

export const DEFAULT_FIRST_OUTPUT_MS = 300_000;

export interface SessionExecutorOptions {
  model: string;
  policy?: PermissionPolicy;
  keepSessions?: boolean;
  onLog?: (message: string) => void;
  firstOutputMs?: number;
  /** Per-call HTTP deadline; always clamped to the remaining step deadline. */
  httpTimeoutMs?: number;
  /** Shared budget for metadata, interrupt and remove cleanup. */
  cleanupTimeoutMs?: number;
  /** Per-step model override; the run-level model stays the fallback. */
  modelFor?: (step: PipelineStepDef) => string | undefined;
  /** Workspace policy per agent from the run's registry; absent means inherit. */
  workspaceFor?: (agent: string) => AgentWorkspace | undefined;
}

function isAssistant(message: SessionMessageInfo): message is SessionMessageAssistant {
  return message.type === "assistant";
}

function assistantText(message: SessionMessageAssistant): string {
  return message.content
    .filter(
      (part): part is SessionMessageAssistantText =>
        part.type === "text" && typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("");
}

function mapTokens(tokens?: TokenUsageInfo): TokenUsage | undefined {
  if (!tokens) return undefined;
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cache: { read: tokens.cache.read, write: tokens.cache.write },
  };
}

/**
 * Runs one pipeline step as an isolated OpenCode V2 session.
 *
 * The session lifecycle is owned by the shared service. This class only
 * creates a session, sends a prompt, answers permission requests according to
 * policy, waits for completion, and extracts the final assistant message.
 */
export class SessionExecutor implements Executor {
  private readonly client: OpenCodeClient;
  private readonly options: Required<
    Pick<
      SessionExecutorOptions,
      | "model"
      | "policy"
      | "keepSessions"
      | "firstOutputMs"
      | "httpTimeoutMs"
      | "cleanupTimeoutMs"
    >
  > &
    Pick<SessionExecutorOptions, "onLog" | "modelFor" | "workspaceFor">;

  constructor(client: OpenCodeClient, options: SessionExecutorOptions) {
    this.client = client;
    this.options = {
      model: options.model,
      policy: options.policy ?? DEFAULT_POLICY,
      keepSessions: options.keepSessions ?? true,
      firstOutputMs: options.firstOutputMs ?? DEFAULT_FIRST_OUTPUT_MS,
      httpTimeoutMs: options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
      cleanupTimeoutMs: options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS,
      onLog: options.onLog,
      modelFor: options.modelFor,
      workspaceFor: options.workspaceFor,
    };
  }

  private log(message: string): void {
    this.options.onLog?.(message);
  }

  async run(input: ExecutorInput): Promise<StepExecution> {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const timeoutMs = input.step.timeoutMs ?? input.timeoutMs;
    const deadlineAt = started + timeoutMs;
    const firstOutputDeadlineAt = started + Math.min(this.options.firstOutputMs, timeoutMs);
    const model = this.options.modelFor?.(input.step) ?? this.options.model;
    if (model !== this.options.model) {
      this.log(`step ${input.step.id}: model ${model}`);
    }
    const title = `[deus-v2] ${input.runId} · ${input.step.id}`;

    let sessionID = "";
    let promptDeliveryUnknown = false;
    let cleanupDeadlineAt: number | undefined;
    const permissionDecisions: PermissionDecision[] = [];

    const cleanupDeadline = (): number => {
      cleanupDeadlineAt ??= Math.min(
        started + timeoutMs + this.options.cleanupTimeoutMs,
        Date.now() + this.options.cleanupTimeoutMs,
      );
      return cleanupDeadlineAt;
    };
    const request = <T>(
      operation: string,
      call: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> =>
      withRequestDeadline(
        input.signal,
        deadlineAt,
        this.options.httpTimeoutMs,
        operation,
        call,
      );
    const cleanupRequest = <T>(
      operation: string,
      call: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const deadline = cleanupDeadline();
      if (remainingMs(deadline) <= 0) {
        return Promise.reject(new RequestTimeoutError(operation, 0, 0));
      }
      // Cleanup deliberately gets a fresh signal: an aborted run must still be
      // able to interrupt/remove its session, but only inside this one budget.
      return withRequestDeadline(
        undefined,
        deadline,
        this.options.httpTimeoutMs,
        operation,
        call,
      );
    };

    try {
      const workspace = input.step.workspace ?? this.options.workspaceFor?.(input.step.agent);
      const directory = resolveSessionDirectory(input.workDir, workspace, input.step.agent);
      if (workspace?.kind === "read-only" && isWriteStep(input.step)) {
        throw new Error(
          `${input.step.agent}: workspace is read-only, but step ${input.step.id} requires write access`,
        );
      }

      const session = await request("session.create", (signal) =>
        this.client.session.create(
          {
            title,
            agent: input.step.agent,
            model: parseModelRef(model),
            location: { directory },
            permissions: [...SESSION_OVERLAY, ...(input.step.permissions ?? [])],
          },
          { signal },
        ),
      );
      sessionID = session.id;

      const handled = new Set<string>();
      const replyAttempts = new Map<string, number>();

      const pollPermissions = async (): Promise<void> => {
        try {
          const requests: PermissionRequest[] = await request("permission.list", (signal) =>
            this.client.permission.list({ sessionID }, { signal }),
          );

          for (const permissionRequest of requests) {
            if (handled.has(permissionRequest.id)) continue;

            const attempts = replyAttempts.get(permissionRequest.id) ?? 0;
            if (attempts >= 5) {
              handled.add(permissionRequest.id);
              this.log(
                `permission reply failed 5 times, giving up: ${permissionRequest.action} ${permissionRequest.resources.join(" ")}`,
              );
              continue;
            }
            replyAttempts.set(permissionRequest.id, attempts + 1);

            const verdict = decidePermission(this.options.policy, {
              action: permissionRequest.action,
              resources: permissionRequest.resources,
            });

            try {
              await request("permission.reply", (signal) =>
                this.client.permission.reply(
                  {
                    sessionID,
                    requestID: permissionRequest.id,
                    decision: verdict.decision === "allow" ? "once" : "reject",
                    message: verdict.reason,
                  },
                  { signal },
                ),
              );
            } catch (error) {
              this.log(
                `permission reply failed, will retry: ${error instanceof Error ? error.message : String(error)}`,
              );
              continue;
            }

            replyAttempts.delete(permissionRequest.id);
            handled.add(permissionRequest.id);
            permissionDecisions.push({
              requestID: permissionRequest.id,
              action: permissionRequest.action,
              resources: permissionRequest.resources,
              decision: verdict.decision,
              reason: verdict.reason,
            });
            this.log(
              `permission ${verdict.decision}: ${permissionRequest.action} ${permissionRequest.resources.join(" ")} (${verdict.reason})`,
            );
          }
        } catch (error) {
          this.log(
            `permission poll failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };

      try {
        await request("session.prompt", (signal) =>
          this.client.session.prompt({ sessionID, text: input.prompt }, { signal }),
        );
      } catch (error) {
        if (error instanceof RequestTimeoutError || error instanceof RequestAbortedError) {
          promptDeliveryUnknown = true;
        }
        throw error;
      }

      let timedOut = false;
      let aborted = false;
      let noFirstOutput = false;
      let info = await request("session.get(initial)", (signal) =>
        this.client.session.get({ sessionID }, { signal }),
      );
      let consecutiveErrors = 0;

      const interruptAndWait = async (): Promise<void> => {
        await cleanupRequest("session.interrupt", (signal) =>
          this.client.session.interrupt({ sessionID }, { signal }),
        ).catch(() => undefined);
        const deadline = cleanupDeadline();
        const graceEnd = Math.min(Date.now() + 2000, deadline);
        while (!info.outcome && Date.now() < graceEnd) {
          const waitMs = Math.min(250, graceEnd - Date.now());
          if (waitMs <= 0) break;
          try {
            await sleepWithDeadline(waitMs, undefined, deadline, "session cleanup wait");
          } catch {
            break;
          }
          info = await cleanupRequest("session.get(cleanup)", (signal) =>
            this.client.session.get({ sessionID }, { signal }),
          ).catch(() => info);
        }
      };

      // A pending permission request makes session.wait fail, so poll the
      // session state instead. The same loop answers permission requests.
      while (!info.outcome) {
        if (input.signal?.aborted) {
          aborted = true;
          await interruptAndWait();
          break;
        }

        if (Date.now() >= deadlineAt) {
          timedOut = true;
          await interruptAndWait();
          break;
        }

        const hasOutput =
          !!info.tokens &&
          (info.tokens.input + info.tokens.output + info.tokens.reasoning) > 0;
        if (!hasOutput && Date.now() >= firstOutputDeadlineAt) {
          noFirstOutput = true;
          await interruptAndWait();
          break;
        }

        await pollPermissions();
        await sleepWithDeadline(250, input.signal, deadlineAt, "session poll");
        if (Date.now() >= deadlineAt) {
          timedOut = true;
          await interruptAndWait();
          break;
        }

        try {
          info = await request("session.get(poll)", (signal) =>
            this.client.session.get({ sessionID }, { signal }),
          );
          consecutiveErrors = 0;
        } catch (error) {
          consecutiveErrors++;
          this.log(
            `session poll failed (${consecutiveErrors}/5): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          if (consecutiveErrors >= 5 || Date.now() >= deadlineAt) throw error;
        }
      }

      let all: SessionMessageInfo[] = [];
      if (!aborted && !timedOut && !noFirstOutput) {
        const response = await request("message.list", (signal) =>
          this.client.message.list({ sessionID, order: "asc" }, { signal }),
        );
        all = response.data;
      }
      const messages = all.filter(isAssistant);

      const transcript = messages
        .map(assistantText)
        .filter((text) => text.trim().length > 0)
        .join("\n\n---\n\n");

      const lastAssistant = messages[messages.length - 1];
      const finalMessage =
        [...messages].reverse().find((message) => message.finish === "stop") ?? lastAssistant;
      const text = finalMessage ? assistantText(finalMessage) : "";
      const structuredError = [...all]
        .reverse()
        .map((message) => ("error" in message ? message.error : undefined))
        .find((error) => error !== undefined);
      const error =
        structuredError?.message ??
        (aborted ? "run interrupted" : undefined) ??
        (timedOut ? `step timed out after ${Math.round(timeoutMs / 1000)}s` : undefined) ??
        (noFirstOutput
          ? `no model output after ${Math.round(this.options.firstOutputMs / 1000)}s: the provider did not start responding`
          : undefined) ??
        (info.outcome === "failed" ? "session failed" : undefined) ??
        (info.outcome === "interrupted" ? "session interrupted" : undefined);

      const succeeded = !error && text.trim().length > 0;
      const tokens = mapTokens(info.tokens);
      const resolvedCost = resolveCost(model, info.cost, tokens);
      if (resolvedCost.warning) this.log(resolvedCost.warning);
      const result: StepExecution = {
        stepId: input.step.id,
        agent: input.step.agent,
        model,
        sessionID,
        status: succeeded ? "succeeded" : "failed",
        text: text.trim(),
        transcript,
        error: succeeded ? undefined : (error ?? "empty assistant response"),
        cwd: workspace?.kind === "path" ? directory : undefined,
        tokens,
        cost: resolvedCost.cost,
        costEstimated: resolvedCost.costEstimated,
        costKnown: resolvedCost.costKnown,
        deliveryUnknown: promptDeliveryUnknown || undefined,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        permissionDecisions,
      };

      if (succeeded && !this.options.keepSessions) {
        await cleanupRequest("session.remove", (signal) =>
          this.client.session.remove({ sessionID }, { signal }),
        ).catch((removeError) => {
          this.log(
            `session cleanup failed: ${
              removeError instanceof Error ? removeError.message : String(removeError)
            }`,
          );
        });
      }

      return result;
    } catch (error) {
      if (error instanceof RequestTimeoutError) {
        this.log(
          `http ${error.operation} timed out after ${Math.round(error.elapsedMs)}ms ` +
            `(deadline ${Math.round(error.deadlineMs)}ms; run ${input.runId}; ` +
            `step ${input.step.id}; session ${sessionID || "none"})`,
        );
      }

      let tokens: TokenUsage | undefined;
      let cost: number | undefined;
      let costEstimated = false;
      let costKnown = false;

      if (sessionID) {
        if (remainingMs(cleanupDeadline()) <= 0) {
          this.log("session cleanup skipped: cleanup deadline exhausted");
        } else {
          try {
            const info = await cleanupRequest("session.get(cleanup)", (signal) =>
              this.client.session.get({ sessionID }, { signal }),
            );
            tokens = mapTokens(info.tokens);
            const resolvedCost = resolveCost(model, info.cost, tokens);
            cost = resolvedCost.cost;
            costEstimated = resolvedCost.costEstimated;
            costKnown = resolvedCost.costKnown;
            if (resolvedCost.warning) this.log(resolvedCost.warning);
          } catch {
            // The session may already be gone; keep the error as is.
          }
        }
      }

      if (sessionID) {
        if (remainingMs(cleanupDeadline()) > 0) {
          await cleanupRequest("session.interrupt", (signal) =>
            this.client.session.interrupt({ sessionID }, { signal }),
          ).catch((cleanupError) => {
            this.log(
              `session interrupt failed: ${
                cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
              }`,
            );
          });
        }
        if (!this.options.keepSessions && remainingMs(cleanupDeadline()) > 0) {
          await cleanupRequest("session.remove", (signal) =>
            this.client.session.remove({ sessionID }, { signal }),
          ).catch((removeError) => {
            this.log(
              `session cleanup failed: ${
                removeError instanceof Error ? removeError.message : String(removeError)
              }`,
            );
          });
        }
      }

      // A failure before session.create spent nothing; claiming otherwise would
      // poison --max-cost and per-agent budgets on every resume.
      const neverStarted = sessionID === "";
      return {
        stepId: input.step.id,
        agent: input.step.agent,
        model,
        sessionID,
        status: "failed",
        text: "",
        transcript: "",
        error:
          error instanceof RequestAbortedError && input.signal?.aborted
            ? "run interrupted"
            : error instanceof Error
              ? error.message
              : String(error),
        tokens,
        cost: neverStarted ? 0 : cost,
        costEstimated: neverStarted ? false : costEstimated,
        costKnown: neverStarted ? true : costKnown,
        deliveryUnknown: promptDeliveryUnknown || undefined,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        permissionDecisions,
      };
    }
  }
}
