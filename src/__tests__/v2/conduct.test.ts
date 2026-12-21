import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  childSessionPermissions,
  CONDUCT_CONTINUE_PROMPT,
  CONTRACT_DENY_RULES,
  appendConductJournal,
  assertProjectContractForApply,
  conductExitCode,
  conductJournalPath,
  conductorAnswerCommand,
  conductorResumeCommand,
  ContractChangedError,
  contractChanges,
  createConductLock,
  decideClosing,
  decideNeedsPerson,
  finalizeConductRun,
  hashAnswer,
  hashContract,
  hashContractAtCommit,
  hashContractBytes,
  interruptSessionStrict,
  isSessionGoneError,
  recordConductEvent,
  restoreContractSnapshot,
  resumeConductor,
  runConductor,
  stageContractSnapshot,
  validateConductorCheckpoint,
  contractSnapshotPath,
  type ConductBoard,
  type ConductChild,
  type ConductEvent,
  type ConductResumeOutcome,
  type ConductSessionInfo,
  type ConductorRuntime,
  type ConductorResult,
  type ConductorSessionInput,
  type ConductorState,
  type ConductorTurnHooks,
  type ConductorTurnResult,
  type ConductWaiting,
  type RunConductorOptions,
} from "../../v2/conduct.ts";
import {
  CONDUCT_TOOL_NAMES,
  buildConductTools,
  type ConductDeps,
} from "../../v2/conduct-tools.ts";
import type { OpenCodeClient } from "../../v2/client.ts";
import { SESSION_OVERLAY } from "../../v2/executor.ts";
import { loadRunState } from "../../v2/pipeline.ts";
import { READ_ONLY_RULES } from "../../v2/pipelines.ts";
import {
  resolveTaskSession,
  type FollowUpInput,
} from "../../v2/sessions.ts";
import {
  waitForSessionTurn,
  type ConductorPermissionGate,
  type ConductorPermissionRequest,
  type WaitTurnOptions,
  type WaitTurnResult,
} from "../../v2/session-watch.ts";
import type { RunState, StepExecution } from "../../v2/types.ts";
import type { ClientMcpTool, ClientMcpToolResult } from "@opencode/client/mcp";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-conduct-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function conductorState(overrides: Partial<ConductorState> = {}): ConductorState {
  return {
    version: 1,
    phase: "active",
    agent: "deus-conductor",
    model: "test/model",
    autonomy: "auto",
    children: [],
    events: [],
    waitingSeq: 1,
    childrenSeq: 1,
    turns: 0,
    closeAttempt: 0,
    ...overrides,
  };
}

function child(
  id: string,
  status: ConductChild["status"],
  mode: "read" | "change" = "read",
  overrides: Partial<ConductChild> = {},
): ConductChild {
  return {
    id,
    boardTaskId: `bt-${id}`,
    agent: "build",
    mode,
    status,
    generation: 1,
    sessionID: `ses-${id}`,
    ...overrides,
  };
}

function runState(dir: string, overrides: Partial<RunState> = {}): RunState {
  return {
    version: 1,
    runId: "run-conduct1",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    pipeline: "conduct",
    task: "do it",
    model: "test/model",
    status: "running",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    steps: [],
    ...overrides,
  };
}

interface FakePermissionReply {
  requestID: string;
  decision: "once" | "reject";
  message?: string;
}

/** Per-test knobs for the permission side of the fake runtime. */
interface FakeRuntimeConfig {
  /** Requests `pendingPermissions` returns; a function may throw. */
  pendingPermissions?: ConductorPermissionRequest[] | (() => Promise<ConductorPermissionRequest[]>);
  /** Error thrown by `replyPermission` on the given 1-based call (undefined = ok). */
  replyError?: (call: number) => unknown;
  /** One scripted `waitTurn` outcome per call; the last one repeats. */
  waitTurns?: Array<Partial<WaitTurnResult>>;
}

interface FakeRuntime {
  runtime: ConductorRuntime;
  prompts: string[];
  ids: Array<string | undefined>;
  /** Prompt ids the runtime returned for each conductor turn. */
  promptIds: string[];
  sessions: string[];
  interrupts: string[];
  baselines: string[];
  /** Permission replies the runtime made through the gate. */
  replies: FakePermissionReply[];
  /** Every `waitTurn` call, in order. */
  waitInputs: WaitTurnOptions[];
  /** Session ids `pendingPermissions` was called for. */
  pendingCalls: string[];
  created: () => number;
}

function fakeRuntime(
  handler: (
    input: FollowUpInput,
    call: number,
  ) => Partial<ConductorTurnResult> | Promise<Partial<ConductorTurnResult>> = () => ({}),
  sessionInfo: (
    sessionID: string,
  ) => ConductSessionInfo | undefined | Promise<ConductSessionInfo | undefined> = () => ({}),
  /** Pending permission requests listed at the start of each conductor turn (1-based). */
  permissionsByTurn: ConductorPermissionRequest[][] = [],
  config: FakeRuntimeConfig = {},
): FakeRuntime {
  const prompts: string[] = [];
  const ids: Array<string | undefined> = [];
  const promptIds: string[] = [];
  const sessions: string[] = [];
  const interrupts: string[] = [];
  const baselines: string[] = [];
  const replies: FakePermissionReply[] = [];
  const waitInputs: WaitTurnOptions[] = [];
  const pendingCalls: string[] = [];
  let created = 0;
  const replyPermission: ConductorRuntime["replyPermission"] = async (input) => {
    replies.push({
      requestID: input.requestID,
      decision: input.decision,
      ...(input.message === undefined ? {} : { message: input.message }),
    });
    const error = config.replyError?.(replies.length);
    if (error !== undefined) throw error;
  };
  return {
    runtime: {
      createSession: async () => {
        created++;
        return { id: "ses-conductor" };
      },
      followUp: async (input, gate) => {
        prompts.push(input.text);
        ids.push(input.id);
        sessions.push(input.sessionID);
        const extra = await handler(input, prompts.length);
        // Drives a scripted request through the real conduct gate the way the
        // watcher does: allow/deny are answered at once, an ask stops the turn
        // in strict/balanced and is rejected in auto.
        for (const request of permissionsByTurn[prompts.length - 1] ?? []) {
          if (gate === undefined || gate.handled.has(request.requestID)) continue;
          const verdict = gate.decide({
            action: request.action,
            resources: request.resources,
          });
          if (verdict.decision === "ask" && gate.askPolicy === "stop") {
            const promptId = extra.promptId ?? input.id ?? `inbox-${prompts.length}`;
            promptIds.push(promptId);
            return {
              sessionID: input.sessionID,
              status: "completed",
              text: "",
              promptId,
              permission: request,
            };
          }
          await replyPermission({
            sessionID: input.sessionID,
            requestID: request.requestID,
            decision: verdict.decision === "allow" ? "once" : "reject",
            message:
              verdict.decision === "ask"
                ? `${verdict.reason}; используй allow-лист read-only git или делегируй работу ребёнку`
                : verdict.reason,
          });
          gate.handled.add(request.requestID);
          await gate.onAnswered?.({
            ...request,
            decision: verdict.decision,
            reason: verdict.reason,
          });
        }
        const result = {
          sessionID: input.sessionID,
          status: "completed" as const,
          text: "ok",
          promptId: input.id ?? `inbox-${prompts.length}`,
          ...extra,
        };
        if (result.promptId !== undefined) promptIds.push(result.promptId);
        return result;
      },
      interruptSession: async (sessionID) => {
        interrupts.push(sessionID);
      },
      sessionBaseline: async (sessionID) => {
        baselines.push(sessionID);
        return { cost: 0 };
      },
      sessionInfo: async (sessionID) => sessionInfo(sessionID),
      waitTurn: async (input) => {
        waitInputs.push(input);
        const scripted = config.waitTurns?.length
          ? config.waitTurns[Math.min(waitInputs.length - 1, config.waitTurns.length - 1)]
          : undefined;
        return {
          status: "idle",
          text: "done",
          costKnown: true,
          costEstimated: false,
          permissionsAnswered: 0,
          permissions: [],
          progress: true,
          ...scripted,
        };
      },
      pendingPermissions: async (sessionID) => {
        pendingCalls.push(sessionID);
        const value = config.pendingPermissions ?? [];
        return typeof value === "function" ? value() : value;
      },
      replyPermission,
    },
    prompts,
    ids,
    promptIds,
    sessions,
    interrupts,
    baselines,
    replies,
    waitInputs,
    pendingCalls,
    created: () => created,
  };
}

function baseOptions(
  dir: string,
  overrides: Partial<RunConductorOptions> & { runtime: ConductorRuntime },
): RunConductorOptions {
  return {
    runId: "run-conduct1",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    task: "do it",
    model: "test/model",
    autonomy: "auto",
    timeoutMs: 5_000,
    checks: [],
    ...overrides,
  };
}

/** Notes the given number of tool calls at the start of each turn. */
function turnPlan(calls: number[]): (turn: number, hooks: ConductorTurnHooks) => void {
  return (turn, hooks) => {
    for (let index = 0; index < (calls[turn - 1] ?? 0); index++) hooks.noteToolCall();
  };
}

void describe("conductor turn loop", () => {
  void it("sends a continuation after a turn that called tools, then closes", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, onTurn: turnPlan([1, 0]) }),
    );

    assert.equal(fake.prompts.length, 2);
    assert.equal(fake.prompts[1], CONDUCT_CONTINUE_PROMPT);
    assert.equal(result.state.conductor?.phase, "done");
    assert.equal(result.state.status, "succeeded");
    assert.equal(conductExitCode(result.state), 0);
  });

  void it("enters closing and finishes on a tool-less turn with no children", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, onTurn: turnPlan([0]) }),
    );

    assert.equal(fake.prompts.length, 1);
    assert.equal(result.state.conductor?.phase, "done");
    assert.equal(result.state.conductor?.closeAttempt, 1);
    assert.equal(result.state.status, "succeeded");
  });

  void it("stays active and sends the corrective prompt while a child is open", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const fake = fakeRuntime();
    const resume = runState(dir, {
      conductor: conductorState({
        sessionID: "ses-conductor",
        children: [child("child-1", "running")],
      }),
    });

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume,
        signal: controller.signal,
        checks: [{ name: "fail", command: "exit 1" }],
        onTurn: (turn) => {
          if (turn === 2) controller.abort();
        },
      }),
    );

    assert.equal(fake.created(), 0);
    assert.equal(fake.prompts.length, 2);
    assert.match(fake.prompts[1], /Сначала заверши или отмени детей: child-1\(running\)/);
    assert.equal(result.state.conductor?.phase, "active");
    assert.equal(result.state.conductor?.closeAttempt, 0);
    assert.equal(result.state.status, "interrupted");
  });

  void it("records the baseline and finishes when the closing gate passes", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        checks: [{ name: "ok", command: "true" }],
        onTurn: turnPlan([0]),
      }),
    );

    assert.equal(result.state.baseline?.status, "passed");
    assert.equal(result.state.conductor?.phase, "done");
    assert.equal(result.state.status, "succeeded");
  });

  void it("persists baseCommit so the final gate judges the merged tree against it", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        worktree: true,
        baseCommit: "base-1",
        baseBranch: "main",
        checks: [{ name: "ok", command: "true" }],
        onTurn: turnPlan([0]),
      }),
    );

    assert.equal(result.state.baseCommit, "base-1");
    assert.equal(result.state.baseBranch, "main");
    assert.equal(result.state.baseline?.status, "passed");
    const saved = JSON.parse(
      fs.readFileSync(path.join(result.runDir, "run.json"), "utf-8"),
    ) as RunState;
    assert.equal(saved.baseCommit, "base-1", "the run baseline survives the checkpoint");

    // The post-merge gate really runs: with a baseline and a moved HEAD it is
    // not the old "skipped (no run baseline)".
    result.state.apply = { status: "merged" };
    await finalizeConductRun({
      runId: result.state.runId,
      projectDir: dir,
      runDir: result.runDir,
      state: result.state,
      checks: [{ name: "ok", command: "true" }],
      gate: async () => ({ status: "passed", checks: [], durationMs: 0 }),
      head: () => "merged-head",
    });
    assert.equal(result.state.conductor?.finalGate?.status, "passed");
  });

  void it("skips the final gate without a recorded baseline, as before", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        worktree: true,
        baseCommit: "base-1",
        onTurn: turnPlan([0]),
      }),
    );

    assert.equal(result.state.baseCommit, "base-1");
    assert.equal(result.state.baseline, undefined, "no checks: no baseline is recorded");
    result.state.apply = { status: "merged" };
    await finalizeConductRun({
      runId: result.state.runId,
      projectDir: dir,
      runDir: result.runDir,
      state: result.state,
      checks: [{ name: "ok", command: "true" }],
      gate: async () => ({ status: "passed", checks: [], durationMs: 0 }),
      head: () => "merged-head",
    });
    const verdict = result.state.conductor?.finalGate;
    assert.equal(verdict?.status, "skipped");
    assert.equal(verdict?.status === "skipped" ? verdict.reason : undefined, "no run baseline");
  });

  void it("feeds closing-gate evidence back and fails after three attempts", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        baseline: false,
        checks: [{ name: "fail", command: "echo boom >&2; exit 1" }],
        onTurn: turnPlan([0, 0, 0]),
      }),
    );

    assert.equal(fake.prompts.length, 3);
    assert.match(fake.prompts[1], /boom/);
    assert.match(fake.prompts[1], /попытка 1\/3/);
    assert.match(fake.prompts[2], /попытка 2\/3/);
    assert.equal(result.state.conductor?.closeAttempt, 3);
    assert.equal(result.state.conductor?.phase, "failed");
    assert.equal(result.state.status, "failed");
    assert.equal(conductExitCode(result.state), 1);
  });

  void it("interrupts the session and fails on a turn timeout", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({
      status: "failed",
      error: "follow-up timed out after 5s; the message may still be queued",
    }));

    const result = await runConductor(baseOptions(dir, { runtime: fake.runtime }));

    assert.deepEqual(fake.interrupts, ["ses-conductor"]);
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /no output\/timeout/);
    assert.equal(conductExitCode(result.state), 1);
  });

  void it("returns a waiting checkpoint without touching a session", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const resume = runState(dir, {
      status: "waiting",
      conductor: conductorState({
        sessionID: "ses-conductor",
        phase: "waiting",
        waiting: {
          id: "wait-1",
          question: "Which database?",
          klass: 1,
          origin: "conductor",
          requestedAt: "2026-12-20T00:00:00.000Z",
        },
      }),
    });

    const result = await runConductor(baseOptions(dir, { runtime: fake.runtime, resume }));

    assert.equal(fake.prompts.length, 0);
    assert.equal(fake.created(), 0);
    assert.equal(result.state.status, "waiting");
    assert.equal(conductExitCode(result.state), 2);
  });
});

void describe("conduct answers", () => {
  function waitingState(dir: string, overrides: Partial<ConductorState> = {}): RunState {
    return runState(dir, {
      status: "waiting",
      conductor: conductorState({
        sessionID: "ses-conductor",
        phase: "waiting",
        waiting: {
          id: "wait-1",
          question: "Which database?",
          klass: 1,
          origin: "conductor",
          requestedAt: "2026-12-20T00:00:00.000Z",
        },
        ...overrides,
      }),
    });
  }

  void it("delivers a waiting answer once and continues the loop", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: waitingState(dir), answer: "postgres" }),
    );

    assert.deepEqual(fake.prompts, ["postgres"]);
    assert.deepEqual(fake.ids, ["msg_conduct-answer-run-conduct1-wait-1"]);
    assert.deepEqual(fake.sessions, ["ses-conductor"], "the answer goes to the same session");
    assert.equal(result.state.conductor?.waiting, undefined);
    assert.equal(result.state.conductor?.phase, "done");
    assert.equal(result.state.status, "succeeded");
  });

  void it("delivers the answer to the same session after a restart", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const checkpoint = waitingState(dir);
    const runDir = path.join(dir, ".deus", "runs", checkpoint.runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(checkpoint), "utf-8");
    const loaded = loadRunState(dir, checkpoint.runId);

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: loaded, answer: "postgres" }),
    );

    assert.deepEqual(fake.sessions, ["ses-conductor"]);
    assert.deepEqual(fake.ids, ["msg_conduct-answer-run-conduct1-wait-1"]);
    assert.equal(result.state.status, "succeeded");
    assert.equal(loadRunState(dir, checkpoint.runId).conductor?.waiting, undefined);
  });

  void it("does not deliver the same answer twice", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const resume = waitingState(dir, {
      waiting: {
        id: "wait-1",
        question: "Which database?",
        klass: 1,
        origin: "conductor",
        requestedAt: "2026-12-20T00:00:00.000Z",
        answer: "postgres",
        answerHash: hashAnswer("postgres"),
        deliveredAt: "2026-12-20T00:01:00.000Z",
      },
    });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "postgres" }),
    );

    assert.deepEqual(fake.prompts, [CONDUCT_CONTINUE_PROMPT]);
    assert.equal(result.state.status, "succeeded");
  });

  void it("refuses a different answer for the same waiting id", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const resume = waitingState(dir, {
      waiting: {
        id: "wait-1",
        question: "Which database?",
        klass: 1,
        origin: "conductor",
        requestedAt: "2026-12-20T00:00:00.000Z",
        answer: "postgres",
        answerHash: hashAnswer("postgres"),
        deliveredAt: "2026-12-20T00:01:00.000Z",
      },
    });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "mysql" }),
    );

    assert.equal(fake.prompts.length, 0);
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /another answer was already delivered for wait-1/);
  });

  void it("keeps the waiting snapshot when the answer delivery is unknown", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({
      status: "failed",
      deliveryUnknown: true,
      error: "prompt delivery unknown: timed out",
    }));

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: waitingState(dir), answer: "postgres" }),
    );

    assert.equal(result.state.status, "failed");
    assert.equal(conductExitCode(result.state), 1);
    assert.equal(result.state.conductor?.phase, "waiting");
    assert.equal(result.state.conductor?.waiting?.id, "wait-1");
    assert.equal(
      result.state.conductor?.waiting?.answerHash,
      undefined,
      "an unknown delivery is not claimed as delivered",
    );
    const persisted = loadRunState(dir, "run-conduct1");
    assert.equal(persisted.conductor?.waiting?.id, "wait-1");
    assert.equal(persisted.status, "failed");
  });

  void it("records a delivered answer even when its turn fails, so another text is refused", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({
      status: "failed",
      delivered: true,
      error: "turn crashed after admission",
    }));

    const first = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: waitingState(dir), answer: "postgres" }),
    );

    assert.equal(first.state.status, "failed");
    assert.equal(conductExitCode(first.state), 1);
    const waiting = first.state.conductor?.waiting;
    assert.equal(waiting?.id, "wait-1", "the waiting snapshot is not cleared");
    assert.equal(waiting?.answer, "postgres");
    assert.equal(waiting?.answerHash, hashAnswer("postgres"));
    assert.equal(waiting?.answerPromptId, "msg_conduct-answer-run-conduct1-wait-1");
    assert.ok(waiting?.deliveredAt, "the delivery time is recorded");

    const retry = fakeRuntime();
    const refused = await runConductor(
      baseOptions(dir, { runtime: retry.runtime, resume: first.state, answer: "mysql" }),
    );
    assert.equal(retry.prompts.length, 0);
    assert.equal(refused.state.status, "failed");
    assert.match(refused.state.error ?? "", /another answer was already delivered for wait-1/);
  });

  void it("stops with a gone-session error, keeping the waiting snapshot", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: waitingState(dir, { sessionID: undefined }),
        answer: "postgres",
      }),
    );

    assert.equal(fake.prompts.length, 0);
    assert.equal(fake.created(), 0, "no new session is started");
    assert.equal(result.state.status, "failed");
    assert.equal(conductExitCode(result.state), 1);
    assert.match(result.state.error ?? "", /conductor session is gone/);
    assert.equal(result.state.conductor?.phase, "waiting");
    assert.equal(result.state.conductor?.waiting?.id, "wait-1");
  });

  void it("reports a service-lost session as gone and keeps waiting", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({
      status: "failed",
      error: "session not found or unreadable: 404",
    }));

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: waitingState(dir), answer: "postgres" }),
    );

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.conductor?.phase, "waiting");
    assert.match(result.state.error ?? "", /conductor session is gone/);
    assert.equal(result.state.conductor?.waiting?.id, "wait-1");
  });

  void it("re-bases the contract on a runner waiting without sending the text", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v1");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
    const fake = fakeRuntime();
    const resume = waitingState(dir, {
      waiting: {
        id: "wait-1",
        question: "contract changed?",
        klass: 1,
        origin: "runner",
        reason: "contract-changed",
        requestedAt: "2026-12-20T00:00:00.000Z",
      },
      contractHashes: hashContract(dir),
    });
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v2");

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume,
        answer: "the new SPEC is the contract",
      }),
    );

    assert.deepEqual(fake.prompts, [CONDUCT_CONTINUE_PROMPT], "the answer text is not sent");
    assert.equal(result.state.conductor?.waiting, undefined);
    assert.deepEqual(result.state.conductor?.contractHashes, hashContract(dir));
    assert.equal(
      (result.state.conductor?.events ?? []).some((event) => event.kind === "contract-answer"),
      true,
      "the human answer is journaled",
    );
  });
});

void describe("conduct decisions and exit codes", () => {
  void it("never finishes with non-terminal or failed children", () => {
    const passed = { status: "passed" as const, checks: [], durationMs: 1 };
    const skipped = { status: "skipped" as const, checks: [], durationMs: 0 };
    const failed = { status: "failed" as const, checks: [], durationMs: 1 };

    assert.equal(decideClosing(conductorState({ children: [child("c1", "running")] }), passed), "rework");
    assert.equal(decideClosing(conductorState({ children: [child("c1", "idle")] }), passed), "rework");
    assert.equal(decideClosing(conductorState({ children: [child("c1", "failed")] }), passed), "rework");
    assert.equal(decideClosing(conductorState({ children: [child("c1", "lost")] }), passed), "rework");
    // A failed/lost child with no attempts left is a real failure, never done,
    // and no longer holds the route in rework forever:
    assert.equal(
      decideClosing(conductorState({ children: [child("c1", "failed", "read", { attempts: 2 })] }), passed),
      "failed",
    );
    assert.equal(
      decideClosing(conductorState({ children: [child("c1", "lost", "read", { attempts: 2 })] }), skipped),
      "failed",
    );
    // cancel closes the child and the route can finish:
    assert.equal(decideClosing(conductorState({ children: [child("c1", "cancelled")] }), passed), "done");
    assert.equal(decideClosing(conductorState({ children: [child("c1", "done")] }), passed), "done");
    assert.equal(decideClosing(conductorState({ children: [child("c1", "cancelled")] }), skipped), "done");
    assert.equal(decideClosing(conductorState({ closeAttempt: 1 }), failed), "retry");
    assert.equal(decideClosing(conductorState({ closeAttempt: 3 }), failed), "failed");
  });

  void it("maps the conduct exit table", () => {
    const dir = tempDir();
    const base = runState(dir);

    assert.equal(conductExitCode({ ...base, status: "waiting" }), 2);
    assert.equal(conductExitCode({ ...base, status: "blocked" }), 2);
    assert.equal(conductExitCode({ ...base, status: "failed" }), 1);
    assert.equal(conductExitCode({ ...base, status: "interrupted" }), 1);
    assert.equal(conductExitCode({ ...base, status: "succeeded", worktree: true }), 2);
    assert.equal(
      conductExitCode({ ...base, status: "succeeded", worktree: true, apply: { status: "merged" } }),
      0,
    );
    assert.equal(
      conductExitCode({
        ...base,
        status: "succeeded",
        worktree: true,
        apply: { status: "no-changes" },
      }),
      0,
    );
    assert.equal(conductExitCode({ ...base, status: "succeeded", worktree: false }), 0);
    assert.equal(
      conductExitCode({
        ...base,
        status: "succeeded",
        worktree: false,
        conductor: conductorState({
          finalGate: {
            status: "failed",
            baselineHead: "a",
            head: "b",
            error: "boom",
            failedChecks: ["test"],
          },
        }),
      }),
      1,
    );
  });

  void it("journals the full event and clips only the run.json copy", () => {
    const dir = tempDir();
    const conductor = conductorState();
    const detail = "x".repeat(400);

    const full = recordConductEvent(conductor, {
      turn: 1,
      kind: "end",
      tool: "spawn",
      detail,
    });
    appendConductJournal(dir, full);

    assert.equal(conductor.events[0]?.detail?.length, 300);
    const line = JSON.parse(
      fs.readFileSync(conductJournalPath(dir), "utf-8").trim(),
    ) as { detail?: string };
    assert.equal(line.detail, detail);
  });

  void it("snapshots contract hashes and marks absent files", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "hello");

    const hashes = hashContract(dir);

    assert.equal(
      hashes.spec,
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    assert.equal(hashes.plan, "absent");
  });

  void it("builds resume and answer commands", () => {
    const state = runState("/tmp/proj with 'q'", { runId: "run-x", modelExplicit: true });

    const resume = conductorResumeCommand(state, "/tmp/deus cli.ts");
    assert.match(resume, /--conduct --resume 'run-x'/);
    assert.match(resume, /--cwd '\/tmp\/proj with '"'"'q'"'"''/);
    assert.match(resume, /--model 'test\/model'/);

    const answer = conductorAnswerCommand(state, "yes", "/tmp/deus cli.ts");
    assert.match(answer, /--answer 'yes' --run 'run-x'/);
  });
});

void describe("conductor mutex", () => {
  void it("serializes overlapping sections in arrival order", async () => {
    const lock = createConductLock();
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const section = (name: string, ms: number) =>
      lock(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        order.push(`end ${name}`);
        active--;
      });

    await Promise.all([section("a", 20), section("b", 1), section("c", 5)]);

    assert.equal(maxActive, 1);
    assert.deepEqual(order, [
      "start a",
      "end a",
      "start b",
      "end b",
      "start c",
      "end c",
    ]);
  });

  void it("keeps the chain alive after a failed section", async () => {
    const lock = createConductLock();

    await assert.rejects(
      lock(async () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal(
      await lock(() => 42),
      42,
    );
  });
});

void describe("conductor tool connection", () => {
  void it("serves the eight tools over the endpoint and closes afterwards", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    let server: string | undefined;
    let directory: string | undefined;
    let tools: string[] = [];
    let closed = 0;

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        mcp: {
          endpoint: { url: "http://127.0.0.1:1" },
          connect: (options) => {
            server = options.name;
            directory = options.directory;
            tools = options.tools.map((tool) => tool.name);
            return {
              close: async () => {
                closed++;
              },
            };
          },
        },
        onTurn: turnPlan([0]),
      }),
    );

    assert.equal(server, "deus-conductor");
    assert.equal(directory, dir);
    assert.deepEqual(tools, [...CONDUCT_TOOL_NAMES]);
    assert.equal(closed, 1);
    assert.equal(result.state.status, "succeeded");
  });

  void it("closes the tool connection when the run fails", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({ status: "failed", error: "boom" }));
    let closed = 0;

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        mcp: {
          endpoint: { url: "http://127.0.0.1:1" },
          connect: () => ({
            close: async () => {
              closed++;
            },
          }),
        },
      }),
    );

    assert.equal(closed, 1);
    assert.equal(result.state.status, "failed");
  });
});

// ---------------------------------------------------------------------------
// spawn: board card + child session
// ---------------------------------------------------------------------------

interface BoardCall {
  op: string;
  args: unknown[];
}

interface SpawnHarness {
  dir: string;
  created: ConductorSessionInput[];
  results: ClientMcpToolResult[];
  boardCalls: BoardCall[];
  done: Promise<{ runDir: string; state: RunState }>;
}

interface SpawnOptions {
  /** Arguments of the spawn tool calls made in the first conductor turn. */
  calls: Array<Record<string, unknown>>;
  /** Fire the spawn calls together instead of one after another. */
  parallel?: boolean;
  agents?: RunConductorOptions["agents"];
  workspaceFor?: RunConductorOptions["workspaceFor"];
  resume?: (dir: string) => RunState;
  /** Runs inside the board claim, i.e. after the intent was persisted. */
  onClaim?: (dir: string) => void;
  createSession?: (input: ConductorSessionInput) => Promise<{ id: string }>;
  runtime?: (base: ConductorRuntime) => ConductorRuntime;
}

/**
 * Drives one conductor run whose first turn calls the real `spawn` tool
 * through the served MCP surface, with a fake board and a fake runtime. The
 * second turn aborts, so the run always ends.
 */
function runSpawnCalls(options: SpawnOptions): SpawnHarness {
  const dir = tempDir();
  const controller = new AbortController();
  const created: ConductorSessionInput[] = [];
  const results: ClientMcpToolResult[] = [];
  const boardCalls: BoardCall[] = [];
  let tools: readonly ClientMcpTool[] = [];
  let childSeq = 0;
  let taskSeq = 0;
  let conductorTurns = 0;

  const board: ConductBoard = {
    getTeamByName: (name) => {
      boardCalls.push({ op: "getTeamByName", args: [name] });
      return undefined;
    },
    createTeam: (input) => {
      boardCalls.push({ op: "createTeam", args: [input] });
      return { teamId: "team-1" };
    },
    createTask: (input) => {
      boardCalls.push({ op: "createTask", args: [input] });
      taskSeq += 1;
      return { boardTaskId: `bt-${taskSeq}` };
    },
    claim: (taskId, actor) => {
      boardCalls.push({ op: "claim", args: [taskId, actor] });
      options.onClaim?.(dir);
      return { claimToken: "tok-1" };
    },
    start: (taskId, claimToken, executionRef) => {
      boardCalls.push({ op: "start", args: [taskId, claimToken, executionRef] });
    },
    block: (taskId, actor, reason, claimToken) => {
      boardCalls.push({ op: "block", args: [taskId, actor, reason, claimToken] });
    },
  };

  const fake = fakeRuntime(async (input) => {
    if (input.sessionID !== "ses-conductor") return {};
    conductorTurns += 1;
    if (conductorTurns > 1) return {};
    const spawnTool = tools.find((tool) => tool.name === "spawn");
    assert.ok(spawnTool, "the spawn tool is served");
    const invoke = async (args: Record<string, unknown>): Promise<ClientMcpToolResult> =>
      spawnTool.handler(args, { sessionID: "ses-conductor" });
    if (options.parallel) {
      results.push(...(await Promise.all(options.calls.map(invoke))));
    } else {
      for (const args of options.calls) results.push(await invoke(args));
    }
    return {};
  });

  const base: ConductorRuntime = {
    ...fake.runtime,
    createSession: async (input) => {
      created.push(input);
      if (options.createSession) return options.createSession(input);
      if (input.agent === "deus-conductor") return { id: "ses-conductor" };
      childSeq += 1;
      return { id: `ses-child-${childSeq}` };
    },
  };
  const runtime = options.runtime ? options.runtime(base) : base;

  const done = runConductor(
    baseOptions(dir, {
      runtime,
      board,
      agents: options.agents ?? [{ id: "build", model: "test/model" }],
      workspaceFor: options.workspaceFor ?? (() => ({ kind: "inherit" })),
      resume: options.resume?.(dir),
      signal: controller.signal,
      mcp: {
        endpoint: { url: "http://127.0.0.1:1" },
        connect: (config) => {
          tools = config.tools;
          return { close: async () => undefined };
        },
      },
      onTurn: (turn) => {
        if (turn === 2) controller.abort();
      },
    }),
  );

  return { dir, created, results, boardCalls, done };
}

function textOf(result: ClientMcpToolResult): string {
  return result.content[0]?.type === "text" ? result.content[0].text : "";
}

void describe("spawn: child card and session", () => {
  void it("creates the card and the session, persists the intent before claim, and commits running", async () => {
    let intentAtClaim: string | undefined;
    const h = runSpawnCalls({
      calls: [{ title: "feature", goal: "do the thing", agent: "build", mode: "change" }],
      onClaim: (dir) => {
        const persisted = JSON.parse(
          fs.readFileSync(path.join(dir, ".deus", "runs", "run-conduct1", "run.json"), "utf-8"),
        ) as RunState;
        intentAtClaim = persisted.conductor?.children[0]?.status;
      },
    });

    const result = await h.done;

    assert.equal(h.results.length, 1);
    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.equal(intentAtClaim, "starting", "the intent is durable before claim/start");
    assert.deepEqual(
      h.boardCalls
        .filter((call) => ["createTask", "claim", "start"].includes(call.op))
        .map((call) => call.op),
      ["createTask", "claim", "start"],
    );
    assert.equal(h.boardCalls.find((call) => call.op === "start")?.args[2], "run-conduct1/child-1");

    const spawned = result.state.conductor?.children[0];
    assert.equal(spawned?.status, "running");
    assert.equal(spawned?.generation, 1);
    assert.equal(spawned?.sessionID, "ses-child-1");
    assert.equal(spawned?.claimToken, "tok-1", "the card token survives for result/submit");
    assert.equal(spawned?.lastPromptId, "msg_conduct-run-conduct1-child-1-1");
    assert.deepEqual(spawned?.turnBaseline, { cost: 0 });

    assert.equal(h.created.length, 2);
    assert.equal(h.created[1]?.directory, h.dir);
    assert.deepEqual(h.created[1]?.permissions, childSessionPermissions("change"));
    assert.ok(
      (h.created[1]?.permissions ?? []).some(
        (rule) =>
          rule.action === "edit" && rule.resource === "SPEC.md" && rule.effect === "deny",
      ),
      "the contract deny travels with the child overlay",
    );

    const events = result.state.conductor?.events ?? [];
    assert.ok(events.some((event) => event.kind === "start" && event.tool === "spawn"));
    assert.ok(
      events.some(
        (event) => event.kind === "end" && event.tool === "spawn" && event.detail === "ok",
      ),
    );
  });

  void it("blocks the card and fails the child when the session cannot be created", async () => {
    const h = runSpawnCalls({
      calls: [{ title: "feature", goal: "g", agent: "build" }],
      createSession: async (input) => {
        if (input.agent === "deus-conductor") return { id: "ses-conductor" };
        throw new Error("session create failed");
      },
    });

    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /spawn failed: session create failed/);
    const blocked = h.boardCalls.find((call) => call.op === "block");
    assert.ok(blocked, "the card is blocked");
    assert.match(String(blocked.args[2]), /session create failed/);

    const failed = result.state.conductor?.children[0];
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.generation, 1);
    assert.equal(failed?.sessionID, undefined);
  });

  void it("blocks the card and fails the child when the first prompt is not delivered", async () => {
    const h = runSpawnCalls({
      calls: [{ title: "feature", goal: "g", agent: "build" }],
      runtime: (base) => ({
        ...base,
        followUp: async (input) =>
          input.sessionID.startsWith("ses-child")
            ? {
                status: "failed",
                sessionID: input.sessionID,
                error: "prompt rejected by the service",
              }
            : base.followUp(input),
      }),
    });

    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /prompt rejected by the service/);
    assert.ok(h.boardCalls.some((call) => call.op === "block"));
    assert.equal(result.state.conductor?.children[0]?.status, "failed");
  });

  void it("keeps the child running with a warning when the first prompt delivery is unknown", async () => {
    const h = runSpawnCalls({
      calls: [{ title: "feature", goal: "g", agent: "build" }],
      runtime: (base) => ({
        ...base,
        followUp: async (input) =>
          input.sessionID.startsWith("ses-child")
            ? {
                status: "failed",
                sessionID: input.sessionID,
                deliveryUnknown: true,
                error: "prompt delivery unknown",
              }
            : base.followUp(input),
      }),
    });

    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /delivery is unknown/);
    assert.equal(h.boardCalls.some((call) => call.op === "block"), false);
    const kept = result.state.conductor?.children[0];
    assert.equal(kept?.status, "running");
    assert.match(kept?.summary ?? "", /delivery unknown/);
  });

  void it("lets exactly one of two parallel change spawns through", async () => {
    const h = runSpawnCalls({
      calls: [
        { title: "a", goal: "g", agent: "build", mode: "change" },
        { title: "b", goal: "g", agent: "build", mode: "change" },
      ],
      parallel: true,
    });

    const result = await h.done;

    assert.equal(result.state.conductor?.children.length, 1);
    assert.equal(
      h.boardCalls.filter((call) => call.op === "createTask").length,
      1,
      "the loser is refused before its card exists",
    );
    const refused = h.results.filter((entry) => entry.isError === true);
    assert.equal(refused.length, 1);
    assert.match(textOf(refused[0]), /another change child is not terminal/);
    assert.equal(h.results.filter((entry) => entry.isError === undefined).length, 1);
  });

  void it("keeps read children out of the change slot and gives them the read-only overlay", async () => {
    const h = runSpawnCalls({
      calls: [
        { title: "reader", goal: "g", agent: "build", mode: "read" },
        { title: "writer", goal: "g", agent: "build", mode: "change" },
      ],
    });

    const result = await h.done;

    assert.equal(
      h.results.every((entry) => entry.isError === undefined),
      true,
    );
    const children = result.state.conductor?.children ?? [];
    assert.deepEqual(
      children.map((entry) => [entry.mode, entry.status]),
      [
        ["read", "running"],
        ["change", "running"],
      ],
    );
    assert.deepEqual(h.created[1]?.permissions, [...READ_ONLY_RULES]);
    assert.deepEqual(h.created[2]?.permissions, [...SESSION_OVERLAY, ...CONTRACT_DENY_RULES]);
  });

  void it("refuses a change spawn while another change child is non-terminal", async () => {
    for (const status of ["starting", "running", "idle", "gating"] as const) {
      const h = runSpawnCalls({
        calls: [{ title: "x", goal: "g", agent: "build", mode: "change" }],
        resume: (dir) =>
          runState(dir, {
            conductor: conductorState({
              sessionID: "ses-conductor",
              children: [child("child-1", status, "change")],
            }),
          }),
      });

      const result = await h.done;
      assert.equal(h.results[0]?.isError, true, status);
      assert.match(textOf(h.results[0]), /another change child is not terminal/, status);
      assert.equal(result.state.conductor?.children.length, 1, `${status}: no second child`);
    }
  });
});

// ---------------------------------------------------------------------------
// needs_person: the autonomy policy
// ---------------------------------------------------------------------------

interface NeedsPersonHarness {
  dir: string;
  results: ClientMcpToolResult[];
  done: Promise<{ runDir: string; state: RunState }>;
}

/**
 * Drives one conductor run whose first turn calls the real `needs_person`
 * tool through the served MCP surface. A wait decision ends the run; a
 * continue decision lets the tool-less second turn close it.
 */
function runNeedsPersonCalls(options: {
  calls: Array<Record<string, unknown>>;
  autonomy?: RunConductorOptions["autonomy"];
}): NeedsPersonHarness {
  const dir = tempDir();
  const results: ClientMcpToolResult[] = [];
  let tools: readonly ClientMcpTool[] = [];
  let conductorTurns = 0;

  const fake = fakeRuntime(async (input) => {
    if (input.sessionID !== "ses-conductor") return {};
    conductorTurns += 1;
    if (conductorTurns > 1) return {};
    const tool = tools.find((entry) => entry.name === "needs_person");
    assert.ok(tool, "the needs_person tool is served");
    for (const args of options.calls) {
      results.push(await tool.handler(args, { sessionID: "ses-conductor" }));
    }
    return {};
  });

  const done = runConductor(
    baseOptions(dir, {
      runtime: fake.runtime,
      autonomy: options.autonomy ?? "auto",
      mcp: {
        endpoint: { url: "http://127.0.0.1:1" },
        connect: (config) => {
          tools = config.tools;
          return { close: async () => undefined };
        },
      },
    }),
  );

  return { dir, results, done };
}

void describe("needs_person: autonomy policy", () => {
  void it("maps all nine cells of the waiting × autonomy table", () => {
    const table = {
      strict: ["wait", "wait", "wait"],
      balanced: ["wait", "wait", "continue"],
      auto: ["wait", "continue", "continue"],
    } as const;
    for (const autonomy of ["strict", "balanced", "auto"] as const) {
      for (const klass of [1, 2, 3] as const) {
        assert.equal(
          decideNeedsPerson(autonomy, klass),
          table[autonomy][klass - 1],
          `${autonomy} × class ${klass}`,
        );
      }
    }
  });

  void it("keeps class 1 for the human even at auto", () => {
    assert.equal(decideNeedsPerson("auto", 1), "wait");
  });

  void it("stops the run with a waiting snapshot when the table says wait", async () => {
    const h = runNeedsPersonCalls({
      calls: [{ question: "deliver everything now?", class: 1, options: ["yes", "no"] }],
    });
    const result = await h.done;

    assert.equal(h.results.length, 1);
    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.equal(result.state.status, "waiting");
    assert.equal(result.state.conductor?.phase, "waiting");
    assert.equal(conductExitCode(result.state), 2);
    const persisted = loadRunState(h.dir, "run-conduct1");
    assert.equal(persisted.status, "waiting");
    assert.equal(persisted.conductor?.waiting?.id, "wait-1");
    const waiting = result.state.conductor?.waiting;
    assert.equal(waiting?.id, "wait-1");
    assert.equal(waiting?.klass, 1);
    assert.equal(waiting?.question, "deliver everything now?");
    assert.deepEqual(waiting?.options, ["yes", "no"]);
    assert.equal(waiting?.origin, "conductor");

    const event = (result.state.conductor?.events ?? []).find(
      (entry) => entry.kind === "needs-person",
    );
    assert.ok(event, "the policy decision is journaled");
    assert.equal(event?.tool, "needs_person");
    assert.equal(event?.klass, 1);
    assert.equal(event?.decision, "wait");
    assert.equal(event?.autonomy, "auto");
  });

  void it("answers a needs_person waiting after a restart in the same session", async () => {
    const h = runNeedsPersonCalls({ calls: [{ question: "which database?", class: 1 }] });
    const waiting = await h.done;
    assert.equal(waiting.state.conductor?.waiting?.id, "wait-1");

    const loaded = loadRunState(h.dir, "run-conduct1");
    const fake = fakeRuntime();
    const answered = await runConductor(
      baseOptions(h.dir, { runtime: fake.runtime, resume: loaded, answer: "postgres" }),
    );

    assert.deepEqual(fake.sessions, ["ses-conductor"], "the same live session gets the answer");
    assert.deepEqual(fake.ids, ["msg_conduct-answer-run-conduct1-wait-1"]);
    assert.equal(answered.state.conductor?.waiting, undefined);
    assert.equal(answered.state.status, "succeeded");
  });

  void it("lets the model decide class 2 at auto and journals the decision", async () => {
    const h = runNeedsPersonCalls({ calls: [{ question: "route A or B?", class: 2 }] });
    const result = await h.done;

    assert.equal(result.state.conductor?.waiting, undefined);
    assert.match(textOf(h.results[0]), /реши сам/);
    const event = (result.state.conductor?.events ?? []).find(
      (entry) => entry.kind === "needs-person",
    );
    assert.ok(event);
    assert.equal(event?.klass, 2);
    assert.equal(event?.decision, "continue");
    assert.equal(event?.autonomy, "auto");
    assert.equal(event?.detail, "route A or B?");
    assert.equal(result.state.status, "succeeded");
  });

  void it("waits for class 3 under strict and continues it under balanced", async () => {
    const strict = await runNeedsPersonCalls({
      autonomy: "strict",
      calls: [{ question: "routine?", class: 3 }],
    }).done;
    assert.equal(strict.state.status, "waiting");
    assert.equal(strict.state.conductor?.waiting?.klass, 3);

    const balanced = await runNeedsPersonCalls({
      autonomy: "balanced",
      calls: [{ question: "routine?", class: 3 }],
    }).done;
    assert.equal(balanced.state.conductor?.waiting, undefined);
  });

  void it("refuses an invalid class instead of defaulting", async () => {
    const h = runNeedsPersonCalls({ calls: [{ question: "q?", class: 4 }] });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /must be <= 3/);
    assert.equal(result.state.conductor?.waiting, undefined);
  });

  void it("refuses every other tool once waiting, keeping the first snapshot", async () => {
    const h = runNeedsPersonCalls({
      calls: [
        { question: "first?", class: 1 },
        { question: "second?", class: 2 },
      ],
    });
    const result = await h.done;

    assert.equal(h.results.length, 2);
    assert.equal(h.results[0]?.isError, undefined);
    assert.equal(h.results[1]?.isError, true);
    assert.match(textOf(h.results[1]), /waiting for a human answer/);
    assert.equal(result.state.conductor?.waiting?.id, "wait-1");
    assert.equal(result.state.conductor?.waiting?.question, "first?");
  });

  void it("clips the journaled question to 300 characters and keeps the snapshot whole", async () => {
    const question = "x".repeat(500);
    const h = runNeedsPersonCalls({ calls: [{ question, class: 1 }] });
    const result = await h.done;

    assert.equal(result.state.conductor?.waiting?.question, question);
    const event = (result.state.conductor?.events ?? []).find(
      (entry) => entry.kind === "needs-person",
    );
    assert.equal(event?.detail?.length, 300);
    assert.ok(event?.detail?.endsWith("…"));
  });
});

// ---------------------------------------------------------------------------
// budget: conductor turn cost, cap and child cost in one aggregate
// ---------------------------------------------------------------------------

function executionStep(id: string, cost?: number): StepExecution {
  return {
    stepId: id,
    agent: "build",
    sessionID: `ses-${id}`,
    status: "succeeded",
    text: "",
    transcript: "",
    ...(cost === undefined ? {} : { cost }),
    costKnown: cost !== undefined,
    startedAt: "2026-12-20T00:00:00.000Z",
    endedAt: "2026-12-20T00:00:01.000Z",
    durationMs: 1000,
    permissionDecisions: [],
  };
}

void describe("conductor budget and cost", () => {
  void it("records every paid conductor turn as a run step and sums its cost", async () => {
    const dir = tempDir();
    const tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
    const fake = fakeRuntime(() => ({ delivered: true, cost: 0.25, tokens }));
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, onTurn: turnPlan([1, 0]) }),
    );

    assert.equal(fake.prompts.length, 2);
    assert.deepEqual(
      result.state.steps.map((step) => step.stepId),
      ["conductor", "conductor"],
    );
    assert.deepEqual(result.state.steps.map((step) => step.cost), [0.25, 0.25]);
    assert.deepEqual(result.state.steps.map((step) => step.tokens), [tokens, tokens]);
    assert.equal(result.state.cost, 0.5);
    assert.equal(result.state.costKnown, true);
  });

  void it("keeps an unreported conductor cost unknown instead of zero", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({ delivered: true }));
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, onTurn: turnPlan([0]) }),
    );

    const step = result.state.steps[0];
    assert.equal(step?.stepId, "conductor");
    assert.equal(step?.cost, undefined);
    assert.equal(step?.costKnown, false);
    assert.equal(result.state.costKnown, false, "the aggregate never claims knowledge it lacks");
  });

  void it("does not record a prompt the service never admitted", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({ status: "failed", error: "session not found" }));
    const result = await runConductor(baseOptions(dir, { runtime: fake.runtime }));

    assert.equal(result.state.steps.length, 0);
  });

  void it("stops before a new turn when the known spend reached the cap", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({ delivered: true, cost: 0.5 }));
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, maxCost: 0.5, onTurn: turnPlan([1, 0]) }),
    );

    assert.equal(fake.prompts.length, 1, "the second turn is not started");
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost cap reached/);
  });

  void it("fails the turn that spent over the cap", async () => {
    const dir = tempDir();
    const fake = fakeRuntime((_input, call) => ({ delivered: true, cost: call === 1 ? 0.4 : 0.7 }));
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, maxCost: 1, onTurn: turnPlan([1, 0]) }),
    );

    assert.equal(fake.prompts.length, 2);
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost limit exceeded: ~\$1\.1000 > \$1\.0000/);
  });

  void it("fails closed when the conductor cost is unknown under a cap", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(() => ({ delivered: true }));
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, maxCost: 1, onTurn: turnPlan([0]) }),
    );

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost is unknown/);
  });

  void it("resumes from accumulated spend and starts no turn at the cap", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const resume = runState(dir, {
      conductor: conductorState({ sessionID: "ses-conductor" }),
      steps: [executionStep("conductor", 0.6)],
    });
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, maxCost: 0.5 }),
    );

    assert.equal(fake.prompts.length, 0);
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost cap reached/);
  });
});

interface WaitHarness {
  dir: string;
  results: ClientMcpToolResult[];
  done: Promise<{ runDir: string; state: RunState }>;
}

/**
 * Drives one conductor turn that calls the real `wait` tool for a running
 * child, with a fake runtime. The second turn aborts, so the run always ends.
 */
function runWaitCall(options: {
  waitTurn?: Partial<WaitTurnResult>;
  conductor?: Partial<ConductorTurnResult>;
  maxCost?: number;
}): WaitHarness {
  const dir = tempDir();
  const controller = new AbortController();
  const results: ClientMcpToolResult[] = [];
  let tools: readonly ClientMcpTool[] = [];
  let conductorTurns = 0;

  const fake = fakeRuntime(async (input) => {
    if (input.sessionID !== "ses-conductor") return {};
    conductorTurns += 1;
    // The harness aborts the run on turn 2: nothing was sent, nothing was paid.
    if (conductorTurns > 1) return { status: "failed", error: "aborted before sending" };
    const waitTool = tools.find((tool) => tool.name === "wait");
    assert.ok(waitTool, "the wait tool is served");
    results.push(await waitTool.handler({ child: "child-1" }, { sessionID: "ses-conductor" }));
    return { delivered: true, ...options.conductor };
  });

  const runtime: ConductorRuntime = {
    ...fake.runtime,
    createSession: async (input) =>
      input.agent === "deus-conductor" ? { id: "ses-conductor" } : { id: "ses-child-1" },
    waitTurn: async () => ({
      status: "idle",
      text: "child answer",
      costKnown: true,
      costEstimated: false,
      permissionsAnswered: 0,
      permissions: [],
      progress: true,
      ...options.waitTurn,
    }),
  };

  const resume = runState(dir, {
    conductor: conductorState({
      sessionID: "ses-conductor",
      children: [
        {
          ...child("child-1", "running"),
          sessionID: "ses-child-1",
          model: "test/model",
          lastPromptId: "msg-1",
          turnBaseline: { cost: 1 },
        },
      ],
    }),
  });

  const done = runConductor(
    baseOptions(dir, {
      runtime,
      resume,
      maxCost: options.maxCost,
      signal: controller.signal,
      mcp: {
        endpoint: { url: "http://127.0.0.1:1" },
        connect: (config) => {
          tools = config.tools;
          return { close: async () => undefined };
        },
      },
      onTurn: (turn) => {
        if (turn === 2) controller.abort();
      },
    }),
  );

  return { dir, results, done };
}

void describe("child cost in the run aggregate", () => {
  void it("counts the conductor turn and the child turn in one run cost", async () => {
    const h = runWaitCall({ waitTurn: { cost: 0.25 }, conductor: { cost: 0.2 } });
    const result = await h.done;

    const childStep = result.state.steps.find((step) => step.stepId === "child-1");
    const conductorStep = result.state.steps.find((step) => step.stepId === "conductor");
    assert.equal(childStep?.cost, 0.25);
    assert.equal(conductorStep?.cost, 0.2);
    assert.equal(result.state.cost, 0.45);
    assert.equal(result.state.costKnown, true);

    const resolved = resolveTaskSession(h.dir, "run-conduct1/child-1");
    assert.equal(resolved?.sessionID, "ses-child-1");
    assert.equal(resolved?.stepId, "child-1");
  });

  void it("keeps a child turn without reported cost unknown, not zero", async () => {
    const h = runWaitCall({
      waitTurn: { cost: undefined, costKnown: false },
      conductor: { cost: 0.2 },
    });
    const result = await h.done;

    const childStep = result.state.steps.find((step) => step.stepId === "child-1");
    assert.equal(childStep?.cost, undefined);
    assert.equal(childStep?.costKnown, false);
    assert.equal(result.state.costKnown, false);
  });

  void it("fails the turn when a child turn crossed the cap", async () => {
    const h = runWaitCall({ waitTurn: { cost: 0.6 }, conductor: { cost: 0.2 }, maxCost: 0.5 });
    const result = await h.done;

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost limit exceeded/);
  });
});

// ---------------------------------------------------------------------------
// resume: classify by outcome, reconcile the board, restore counters
// ---------------------------------------------------------------------------

interface ResumeBoard extends ConductBoard {
  calls: BoardCall[];
  tasks: Array<{ boardTaskId: string; status: string }>;
}

/** A board that applies its own blocks, so a second resume sees the new statuses. */
function resumeBoard(
  tasks: Array<{ boardTaskId: string; status: string }> = [],
): ResumeBoard {
  const calls: BoardCall[] = [];
  const rows = tasks.map((task) => ({ ...task }));
  return {
    calls,
    tasks: rows,
    getTeamByName: (name) => {
      calls.push({ op: "getTeamByName", args: [name] });
      return { teamId: "team-1" };
    },
    createTeam: () => ({ teamId: "team-1" }),
    createTask: () => ({ boardTaskId: "bt-new" }),
    claim: () => ({ claimToken: "tok" }),
    start: () => undefined,
    block: (taskId, actor, reason, claimToken) => {
      calls.push({ op: "block", args: [taskId, actor, reason, claimToken] });
      const row = rows.find((task) => task.boardTaskId === taskId);
      if (row) row.status = "blocked";
    },
    addMessage: (taskId, actor, text) => {
      calls.push({ op: "addMessage", args: [taskId, actor, text] });
    },
    list: (filter) => {
      calls.push({ op: "list", args: [filter] });
      return rows;
    },
  };
}

interface ResumeCheck {
  state: RunState;
  outcome: ConductResumeOutcome;
  board: ResumeBoard;
  fake: FakeRuntime;
  infoCalls: string[];
}

async function resumeCheckpoint(options: {
  dir: string;
  conductor?: Partial<ConductorState>;
  state?: Partial<RunState>;
  board?: ResumeBoard;
  sessionInfo?: (sessionID: string) => ConductSessionInfo | undefined;
}): Promise<ResumeCheck> {
  const board = options.board ?? resumeBoard();
  const infoCalls: string[] = [];
  const custom = options.sessionInfo;
  const fake = fakeRuntime(undefined, (sessionID) => {
    infoCalls.push(sessionID);
    return custom === undefined ? {} : custom(sessionID);
  });
  const state = runState(options.dir, {
    conductor: conductorState({ sessionID: "ses-conductor", ...options.conductor }),
    ...options.state,
  });
  const outcome = await resumeConductor(state, {
    runDir: path.join(options.dir, ".deus", "runs", "run-conduct1"),
    runtime: fake.runtime,
    board,
  });
  return { state, outcome, board, fake, infoCalls };
}

void describe("resume: classify by session outcome", () => {
  void it("restores the counters from the recorded children and waiting", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        children: [child("child-3", "done"), child("child-5", "done")],
        childrenSeq: 1,
        waitingSeq: 0,
        waiting: {
          id: "wait-2",
          question: "q?",
          klass: 1,
          origin: "conductor",
          requestedAt: "2026-12-20T00:00:00.000Z",
        },
        turns: 4,
        closeAttempt: 2,
      },
    });

    const conductor = check.state.conductor;
    assert.equal(conductor?.childrenSeq, 5, "a lagging counter is raised to the last child");
    assert.equal(conductor?.waitingSeq, 2);
    assert.equal(conductor?.turns, 4, "turns cannot be derived and are kept");
    assert.equal(conductor?.closeAttempt, 2);
  });

  void it("turns a succeeded session into idle, never running or lost", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { children: [child("child-1", "running")] },
      sessionInfo: (sessionID) =>
        sessionID === "ses-child-1" ? { outcome: "succeeded", lastText: "all done" } : {},
    });

    const resumed = check.state.conductor?.children[0];
    assert.equal(resumed?.status, "idle");
    assert.equal(resumed?.summary, "all done");
    assert.equal(resumed?.turnBaseline, undefined, "the finished turn is consumed");
    assert.equal(check.board.calls.some((call) => call.op === "block"), false);
  });

  void it("keeps a busy session running and takes only the summary from it", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { children: [child("child-1", "running")] },
      sessionInfo: (sessionID) =>
        sessionID === "ses-child-1" ? { busy: true, lastText: "half way" } : {},
    });

    const resumed = check.state.conductor?.children[0];
    assert.equal(resumed?.status, "running", "no output alone is not proof of loss");
    assert.equal(resumed?.summary, "half way");
  });

  void it("fails a child whose session failed or was interrupted", async () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      const dir = tempDir();
      const check = await resumeCheckpoint({
        dir,
        conductor: { children: [child("child-1", "running")] },
        sessionInfo: (sessionID) =>
          sessionID === "ses-child-1" ? { outcome, lastText: "boom" } : {},
      });

      const resumed = check.state.conductor?.children[0];
      assert.equal(resumed?.status, "failed", outcome);
      assert.match(resumed?.summary ?? "", new RegExp(outcome));
    }
  });

  void it("marks a child lost when its session is unavailable and blocks the card", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { children: [child("child-1", "running")] },
      sessionInfo: (sessionID) => (sessionID === "ses-child-1" ? undefined : {}),
    });

    const resumed = check.state.conductor?.children[0];
    assert.equal(resumed?.status, "lost");
    assert.match(resumed?.summary ?? "", /no output after restart/);
    const blocked = check.board.calls.find((call) => call.op === "block");
    assert.equal(blocked?.args[0], "bt-child-1");
    assert.match(String(blocked?.args[2]), /no output after restart/);
    assert.ok(
      check.board.calls.some((call) => call.op === "addMessage"),
      "the card gets a note",
    );
  });

  void it("fails a starting child without a session and blocks the card (crash window)", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        children: [{ ...child("child-1", "starting"), sessionID: undefined }],
      },
    });

    const resumed = check.state.conductor?.children[0];
    assert.equal(resumed?.status, "failed");
    assert.match(resumed?.summary ?? "", /session was never created/);
    const blocked = check.board.calls.find((call) => call.op === "block");
    assert.equal(blocked?.args[0], "bt-child-1");
    assert.match(String(blocked?.args[2]), /session was never created/);
  });

  void it("classifies a starting child that has a session like a running one", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { children: [child("child-1", "starting")] },
    });

    const resumed = check.state.conductor?.children[0];
    assert.equal(resumed?.status, "running");
    assert.equal(check.board.calls.some((call) => call.op === "block"), false);
  });

  void it("returns a gating child to idle and keeps its gate evidence", async () => {
    const dir = tempDir();
    const gate = { status: "passed" as const, checks: [], durationMs: 1 };
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        children: [
          { ...child("child-1", "gating"), gate, gateFingerprint: "fp-1" },
        ],
      },
    });

    const resumed = check.state.conductor?.children[0];
    assert.equal(resumed?.status, "idle");
    assert.deepEqual(resumed?.gate, gate, "the gate is reused by fingerprint, not discarded");
    assert.equal(resumed?.gateFingerprint, "fp-1");
    assert.ok(check.board.calls.some((call) => call.op === "addMessage"));
  });

  void it("blocks an orphan card that has no child in the state", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { children: [] },
      board: resumeBoard([
        { boardTaskId: "bt-orphan", status: "running" },
        { boardTaskId: "bt-parked", status: "blocked" },
        { boardTaskId: "bt-done", status: "done" },
      ]),
    });

    const blocked = check.board.calls.filter((call) => call.op === "block");
    assert.equal(blocked.length, 1, "only the live orphan is touched");
    assert.equal(blocked[0]?.args[0], "bt-orphan");
    assert.match(String(blocked[0]?.args[2]), /child is not in the conductor state/);
  });

  void it("stops the run when the conductor session is gone", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      sessionInfo: () => undefined,
    });

    assert.equal(check.outcome.continue, false);
    assert.equal(check.state.status, "failed");
    assert.equal(check.state.conductor?.phase, "failed");
    assert.match(check.state.error ?? "", /conductor session is gone/);
    assert.equal(conductExitCode(check.state), 1);
  });

  void it("keeps the waiting snapshot when the conductor session is gone", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        phase: "waiting",
        waiting: {
          id: "wait-1",
          question: "q?",
          klass: 1,
          origin: "conductor",
          requestedAt: "2026-12-20T00:00:00.000Z",
        },
      },
      state: { status: "waiting" },
      sessionInfo: () => undefined,
    });

    assert.equal(check.outcome.continue, false);
    assert.equal(check.state.status, "failed");
    assert.equal(check.state.conductor?.phase, "waiting", "the question is not replaced");
    assert.equal(check.state.conductor?.waiting?.id, "wait-1");
  });

  void it("is idempotent: a second resume blocks and notes nothing twice", async () => {
    const dir = tempDir();
    const board = resumeBoard([{ boardTaskId: "bt-orphan", status: "running" }]);
    const first = await resumeCheckpoint({
      dir,
      conductor: { children: [child("child-1", "running")] },
      board,
      sessionInfo: (sessionID) => (sessionID === "ses-child-1" ? undefined : {}),
    });
    const blocksAfterFirst = board.calls.filter((call) => call.op === "block").length;
    assert.equal(blocksAfterFirst, 2, "the lost child card and the orphan card");

    await resumeConductor(first.state, {
      runDir: path.join(dir, ".deus", "runs", "run-conduct1"),
      runtime: first.fake.runtime,
      board,
    });

    assert.equal(
      board.calls.filter((call) => call.op === "block").length,
      blocksAfterFirst,
      "a terminal child and a blocked card are not touched again",
    );
    assert.equal(first.state.conductor?.children[0]?.status, "lost");
  });

  void it("refuses an invalid checkpoint before touching a session", async () => {
    const dir = tempDir();
    const infoCalls: string[] = [];
    const fake = fakeRuntime(undefined, (sessionID) => {
      infoCalls.push(sessionID);
      return {};
    });
    const duplicate = conductorState({
      sessionID: "ses-conductor",
      children: [child("child-1", "done"), child("child-1", "done")],
    });
    await assert.rejects(
      resumeConductor(runState(dir, { conductor: duplicate }), {
        runDir: path.join(dir, ".deus", "runs", "run-conduct1"),
        runtime: fake.runtime,
        board: resumeBoard(),
      }),
      /invalid_checkpoint: duplicate child id/,
    );
    assert.deepEqual(infoCalls, [], "no session was read");

    assert.throws(
      () => validateConductorCheckpoint(runState(dir, { conductor: undefined })),
      /invalid_checkpoint/,
    );
    assert.throws(
      () =>
        validateConductorCheckpoint(
          runState(dir, { conductor: conductorState({ version: 2 as unknown as 1 }) }),
        ),
      /unsupported conductor version/,
    );
    assert.throws(
      () =>
        validateConductorCheckpoint(
          runState(dir, {
            conductor: conductorState({
              children: [{ ...child("child-1", "running"), status: "zombie" as never }],
            }),
          }),
        ),
      /unknown status/,
    );
  });

  void it("propagates an interrupt error instead of swallowing it", async () => {
    await assert.rejects(
      interruptSessionStrict(
        {
          session: {
            interrupt: async () => {
              throw new Error("interrupt failed");
            },
          },
        },
        "ses-x",
      ),
      /interrupt failed/,
    );

    const seen: string[] = [];
    await interruptSessionStrict(
      {
        session: {
          interrupt: async (input) => {
            seen.push(input.sessionID);
          },
        },
      },
      "ses-x",
    );
    assert.deepEqual(seen, ["ses-x"]);
  });
});

void describe("resume: the loop after a restart", () => {
  void it("resumes a finished child as idle and asks the conductor to close it", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const fake = fakeRuntime(undefined, (sessionID) =>
      sessionID === "ses-child-1" ? { outcome: "succeeded", lastText: "done work" } : {},
    );

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: runState(dir, {
          conductor: conductorState({
            sessionID: "ses-conductor",
            children: [child("child-1", "running")],
          }),
        }),
        signal: controller.signal,
        onTurn: (turn) => {
          if (turn === 2) controller.abort();
        },
      }),
    );

    assert.equal(result.state.conductor?.children[0]?.status, "idle");
    assert.match(fake.prompts[1] ?? "", /Сначала заверши или отмени детей: child-1\(idle\)/);
    assert.equal(result.state.status, "interrupted");
  });

  void it("closes after a failed child was cancelled", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: runState(dir, {
          conductor: conductorState({
            sessionID: "ses-conductor",
            children: [child("child-1", "cancelled", "read", { attempts: 2 })],
          }),
        }),
        onTurn: turnPlan([0]),
      }),
    );

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.conductor?.phase, "done");
  });

  void it("fails the close instead of done when a failed child has no attempts left", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: runState(dir, {
          conductor: conductorState({
            sessionID: "ses-conductor",
            children: [child("child-1", "failed", "read", { attempts: 2 })],
          }),
        }),
        onTurn: turnPlan([0]),
      }),
    );

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.conductor?.phase, "failed");
    assert.match(
      result.state.error ?? "",
      /children used all attempts and were not cancelled: child-1\(failed\)/,
    );
    assert.notEqual(result.state.conductor?.phase, "done");
  });

  void it("stops on a waiting checkpoint without an answer and reads no session", async () => {
    const dir = tempDir();
    let infoCalls = 0;
    const fake = fakeRuntime(undefined, () => {
      infoCalls++;
      return {};
    });
    const resume = runState(dir, {
      status: "waiting",
      conductor: conductorState({
        sessionID: "ses-conductor",
        phase: "waiting",
        waiting: {
          id: "wait-1",
          question: "Which database?",
          klass: 1,
          origin: "conductor",
          requestedAt: "2026-12-20T00:00:00.000Z",
        },
      }),
    });

    const result = await runConductor(baseOptions(dir, { runtime: fake.runtime, resume }));

    assert.equal(result.state.status, "waiting");
    assert.equal(conductExitCode(result.state), 2);
    assert.equal(fake.prompts.length, 0);
    assert.equal(infoCalls, 0, "no session is touched before the human answers");
  });
});

void describe("review fixes: resume cost, partial hashes and gone-session detection", () => {
  void it("records a resumed child turn's cost from the session delta instead of dropping it", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        children: [
          child("child-1", "running", "read", {
            model: "tokenharbor/deepseek-v4.1-flash",
            lastPromptId: "msg-1",
            turnBaseline: { cost: 1 },
          }),
        ],
      },
      sessionInfo: (sessionID) =>
        sessionID === "ses-child-1"
          ? { outcome: "succeeded", cost: 1.4, lastText: "done" }
          : {},
    });

    const step = check.state.steps.find((entry) => entry.stepId === "child-1");
    assert.ok(step, "the resumed turn is written as a step");
    assert.equal(step.status, "succeeded");
    assert.equal(step.costKnown, true);
    assert.ok(step.cost !== undefined && Math.abs(step.cost - 0.4) < 1e-9, `cost=${step.cost}`);
    assert.equal(check.state.conductor?.children[0]?.turnBaseline, undefined);
  });

  void it("records a resumed child turn with unknowable cost as unknown, never zero", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        children: [
          child("child-1", "running", "read", {
            model: "test/unpriced",
            lastPromptId: "msg-1",
            turnBaseline: { cost: 1 },
          }),
        ],
      },
      sessionInfo: (sessionID) =>
        sessionID === "ses-child-1" ? { outcome: "succeeded", lastText: "done" } : {},
    });

    const step = check.state.steps.find((entry) => entry.stepId === "child-1");
    assert.ok(step, "the resumed turn is still recorded");
    assert.equal(step.costKnown, false);
    assert.equal(step.cost, undefined);
  });

  void it("records an in-flight conductor turn's cost from its persisted baseline", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { turnBaseline: { cost: 2 } },
      sessionInfo: (sessionID) =>
        sessionID === "ses-conductor" ? { outcome: "succeeded", cost: 2.5 } : {},
    });

    const step = check.state.steps.find((entry) => entry.stepId === "conductor");
    assert.ok(step);
    assert.equal(step.costKnown, true);
    assert.ok(step.cost !== undefined && Math.abs(step.cost - 0.5) < 1e-9, `cost=${step.cost}`);
    assert.equal(check.state.conductor?.turnBaseline, undefined);
  });

  void it("re-fills each missing contract hash on resume instead of leaving a file unguarded", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec", "utf-8");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan", "utf-8");
    const hashes = hashContract(dir);

    const check = await resumeCheckpoint({
      dir,
      conductor: { contractHashes: { spec: hashes.spec } },
    });

    assert.deepEqual(check.state.conductor?.contractHashes, hashes);
  });

  void it("keeps a starting child with a persisted session (crash before first commit)", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        children: [
          child("child-1", "starting", "change", {
            sessionID: "ses-child-1",
            pendingPromptId: "msg-pending",
            turnBaseline: { cost: 0 },
          }),
        ],
      },
      sessionInfo: (sessionID) =>
        sessionID === "ses-child-1"
          ? { outcome: "succeeded", cost: 0.5, lastText: "finished" }
          : {},
    });

    const resumed = check.state.conductor?.children[0];
    assert.equal(resumed?.status, "idle", "the live session is classified, not failed");
    assert.equal(resumed?.lastPromptId, "msg-pending");
    assert.ok(check.state.steps.some((step) => step.stepId === "child-1" && step.costKnown));
  });

  void it("keeps the estimated flag of a conductor turn reported as an estimate", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const fake = fakeRuntime(() => ({
      status: "completed",
      cost: 0.25,
      costEstimated: true,
      costKnown: true,
    }));

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        signal: controller.signal,
        onTurn: (turn, hooks) => {
          if (turn === 1) hooks.noteToolCall();
          else controller.abort();
        },
      }),
    );

    const step = result.state.steps.find((entry) => entry.stepId === "conductor");
    assert.ok(step);
    assert.equal(step.cost, 0.25);
    assert.equal(step.costEstimated, true);
    assert.equal(step.costKnown, true);
  });

  void it("distinguishes a gone session from a transient service failure", () => {
    assert.equal(isSessionGoneError({ status: 404 }), true);
    assert.equal(isSessionGoneError({ statusCode: 404 }), true);
    assert.equal(isSessionGoneError(new Error("Session not found")), true);
    assert.equal(isSessionGoneError(new Error("request timed out")), false);
    assert.equal(isSessionGoneError(new Error("HTTP 500 internal error")), false);
    assert.equal(isSessionGoneError({ status: 503 }), false);
    assert.equal(isSessionGoneError(new Error("session not found after timeout")), false);
  });
});

// ---------------------------------------------------------------------------
// contract snapshot: the accepted contract version under <runDir>/contract/
// ---------------------------------------------------------------------------

void describe("contract snapshot", () => {
  const snapshotList = (runDir: string): string[] =>
    fs.existsSync(path.join(runDir, "contract"))
      ? fs.readdirSync(path.join(runDir, "contract")).sort()
      : [];
  const noTempFiles = (dir: string): void => {
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
      `no temp file survives in ${dir}`,
    );
  };

  void it("stages SPEC.md and PLAN.md with the hash of exactly the written bytes", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v1");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan v1");

    const hashes = stageContractSnapshot(dir, runDir);

    assert.deepEqual(hashes, hashContract(dir));
    assert.deepEqual(snapshotList(runDir), ["PLAN.md", "SPEC.md"]);
    for (const file of ["SPEC.md", "PLAN.md"] as const) {
      const bytes = fs.readFileSync(contractSnapshotPath(runDir, file));
      assert.equal(
        hashes[file === "SPEC.md" ? "spec" : "plan"],
        hashContractBytes(bytes),
        `${file}: the returned hash is the snapshot's hash`,
      );
    }
    noTempFiles(path.join(runDir, "contract"));
  });

  void it("records absent and removes the snapshot of a missing file", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
    stageContractSnapshot(dir, runDir);

    fs.rmSync(path.join(dir, "PLAN.md"));
    const hashes = stageContractSnapshot(dir, runDir);

    assert.equal(hashes.plan, "absent");
    assert.equal(hashes.spec, hashContractBytes(Buffer.from("spec")));
    assert.deepEqual(snapshotList(runDir), ["SPEC.md"]);
  });

  void it("overwrites the snapshot when a new version is accepted", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v1");
    stageContractSnapshot(dir, runDir);

    fs.writeFileSync(path.join(dir, "SPEC.md"), "v2");
    const hashes = stageContractSnapshot(dir, runDir);

    assert.equal(fs.readFileSync(contractSnapshotPath(runDir, "SPEC.md"), "utf-8"), "v2");
    assert.equal(hashes.spec, hashContract(dir).spec);
    noTempFiles(path.join(runDir, "contract"));
  });

  void it("restores the accepted bytes atomically and is idempotent", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "accepted");
    stageContractSnapshot(dir, runDir);
    fs.writeFileSync(path.join(dir, "SPEC.md"), "unapproved");

    restoreContractSnapshot(runDir, dir, "SPEC.md");
    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "accepted");
    restoreContractSnapshot(runDir, dir, "SPEC.md");
    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "accepted");
    noTempFiles(dir);
    noTempFiles(path.join(runDir, "contract"));
  });

  void it("restores absent by deleting the working file", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec");
    stageContractSnapshot(dir, runDir);
    fs.writeFileSync(path.join(dir, "PLAN.md"), "created after the snapshot");

    restoreContractSnapshot(runDir, dir, "PLAN.md");
    assert.equal(fs.existsSync(path.join(dir, "PLAN.md")), false);
    restoreContractSnapshot(runDir, dir, "PLAN.md"); // absent stays absent, no throw
    assert.equal(fs.existsSync(path.join(dir, "PLAN.md")), false);
  });

  void it("keeps the last accepted version across a re-base and a later edit", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v1");
    stageContractSnapshot(dir, runDir);

    // A human re-bases to v2 after contract-changed; v3 is edited later.
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v2");
    stageContractSnapshot(dir, runDir);
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v3");

    restoreContractSnapshot(runDir, dir, "SPEC.md");
    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "v2");
  });

  void it("stages the snapshot at the start of a run", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, onTurn: turnPlan([0]) }),
    );

    assert.deepEqual(result.state.conductor?.contractHashes, hashContract(dir));
    assert.equal(fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"), "spec");
    assert.equal(fs.readFileSync(contractSnapshotPath(result.runDir, "PLAN.md"), "utf-8"), "plan");
  });

  void it("stages no snapshot for an absent contract file at the start", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec");
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, onTurn: turnPlan([0]) }),
    );

    assert.equal(
      result.state.conductor?.contractHashes?.spec,
      hashContractBytes(Buffer.from("spec")),
    );
    assert.equal(result.state.conductor?.contractHashes?.plan, "absent");
    assert.equal(fs.existsSync(contractSnapshotPath(result.runDir, "PLAN.md")), false);
  });

  void it("re-stages the snapshot on resume when a hash is backfilled", async () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
    const hashes = hashContract(dir);

    const check = await resumeCheckpoint({
      dir,
      conductor: { contractHashes: { spec: hashes.spec } },
    });

    assert.deepEqual(check.state.conductor?.contractHashes, hashes);
    assert.equal(fs.readFileSync(contractSnapshotPath(runDir, "SPEC.md"), "utf-8"), "spec");
    assert.equal(fs.readFileSync(contractSnapshotPath(runDir, "PLAN.md"), "utf-8"), "plan");
  });

  void it("never snapshots an unapproved edit on resume", async () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "accepted");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
    const hashes = hashContract(dir);
    stageContractSnapshot(dir, runDir);

    fs.writeFileSync(path.join(dir, "SPEC.md"), "unapproved");
    const check = await resumeCheckpoint({ dir, conductor: { contractHashes: hashes } });

    assert.deepEqual(check.state.conductor?.contractHashes, hashes, "the hash is not re-based");
    assert.equal(
      fs.readFileSync(contractSnapshotPath(runDir, "SPEC.md"), "utf-8"),
      "accepted",
      "the snapshot keeps the last accepted version",
    );
  });
});

// ---------------------------------------------------------------------------
// contract attribution: a completed conductor turn owns its contract edit
// ---------------------------------------------------------------------------

void describe("contract attribution at the turn boundary", () => {
  const write = (dir: string, file: "SPEC.md" | "PLAN.md", text: string): void => {
    fs.writeFileSync(path.join(dir, file), text);
  };
  const contractEdited = (conductor: ConductorState | undefined): ConductEvent[] =>
    (conductor?.events ?? []).filter((entry) => entry.kind === "contract-edited");

  void it("accepts a direct PLAN.md edit at strict, balanced and auto", async () => {
    for (const autonomy of ["strict", "balanced", "auto"] as const) {
      const dir = tempDir();
      write(dir, "PLAN.md", "plan v1");
      const fake = fakeRuntime();
      const result = await runConductor(
        baseOptions(dir, {
          runtime: fake.runtime,
          autonomy,
          onTurn: (turn) => {
            if (turn === 1) write(dir, "PLAN.md", "plan v2");
          },
        }),
      );
      const conductor = result.state.conductor;

      assert.equal(result.state.status, "succeeded", autonomy);
      assert.equal(conductor?.waiting, undefined, autonomy);
      assert.equal(
        conductor?.contractHashes?.plan,
        hashContractBytes(Buffer.from("plan v2")),
        autonomy,
      );
      const events = contractEdited(conductor);
      assert.equal(events.length, 1, autonomy);
      assert.match(events[0]?.detail ?? "", /PLAN\.md/, autonomy);
      assert.match(events[0]?.detail ?? "", /approval: direct/, autonomy);
      assert.equal(events[0]?.hashBefore, hashContractBytes(Buffer.from("plan v1")), autonomy);
      assert.equal(events[0]?.hashAfter, hashContract(dir).plan, autonomy);
      assert.equal(events[0]?.autonomy, autonomy);
      assert.equal(
        fs.readFileSync(contractSnapshotPath(result.runDir, "PLAN.md"), "utf-8"),
        "plan v2",
        `${autonomy}: the snapshot is re-staged from the accepted bytes`,
      );
    }
  });

  void it("accepts a direct SPEC.md edit at balanced and auto", async () => {
    for (const autonomy of ["balanced", "auto"] as const) {
      const dir = tempDir();
      write(dir, "SPEC.md", "spec v1");
      const fake = fakeRuntime();
      const result = await runConductor(
        baseOptions(dir, {
          runtime: fake.runtime,
          autonomy,
          onTurn: (turn) => {
            if (turn === 1) write(dir, "SPEC.md", "spec v2");
          },
        }),
      );
      const conductor = result.state.conductor;

      assert.equal(result.state.status, "succeeded", autonomy);
      assert.equal(conductor?.waiting, undefined, autonomy);
      assert.equal(
        conductor?.contractHashes?.spec,
        hashContractBytes(Buffer.from("spec v2")),
        autonomy,
      );
      const events = contractEdited(conductor);
      assert.equal(events.length, 1, autonomy);
      assert.match(events[0]?.detail ?? "", /SPEC\.md/, autonomy);
      assert.match(events[0]?.detail ?? "", /approval: direct/, autonomy);
      assert.equal(
        fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"),
        "spec v2",
        autonomy,
      );
    }
  });

  void it("stops a strict SPEC.md edit in spec-approval without moving the hash", async () => {
    const dir = tempDir();
    write(dir, "SPEC.md", "spec v1");
    write(dir, "PLAN.md", "plan v1");
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        autonomy: "strict",
        onTurn: (turn) => {
          if (turn === 1) write(dir, "SPEC.md", "spec v2");
        },
      }),
    );
    const conductor = result.state.conductor;
    const waiting = conductor?.waiting;

    assert.equal(result.state.status, "waiting");
    assert.equal(conductExitCode(result.state), 2);
    assert.equal(waiting?.reason, "spec-approval");
    assert.equal(waiting?.origin, "runner");
    assert.equal(waiting?.klass, 1);
    assert.equal(waiting?.file, "SPEC.md");
    assert.deepEqual(waiting?.options, ["принять", "отклонить"]);
    assert.match(waiting?.question ?? "", /SPEC\.md/);
    assert.match(waiting?.question ?? "", /откатит файл к последней принятой версии/);
    assert.equal(waiting?.hashBefore, hashContractBytes(Buffer.from("spec v1")));
    assert.equal(waiting?.hashAfter, hashContractBytes(Buffer.from("spec v2")));
    assert.equal(
      conductor?.contractHashes?.spec,
      hashContractBytes(Buffer.from("spec v1")),
      "the pending hash is not applied",
    );
    const event = (conductor?.events ?? []).find((entry) => entry.kind === "spec-edit-pending");
    assert.ok(event, "the pending approval is journaled");
    assert.equal(event?.hashBefore, waiting?.hashBefore);
    assert.equal(event?.hashAfter, waiting?.hashAfter);
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"),
      "spec v1",
      "the snapshot keeps the last accepted version",
    );
    // The checkpoint round-trips: a bare resume validates it and prints the question.
    const persisted = loadRunState(dir, "run-conduct1");
    assert.doesNotThrow(() => validateConductorCheckpoint(persisted));
    assert.equal(persisted.conductor?.waiting?.reason, "spec-approval");
  });

  void it("accepts PLAN while a strict SPEC edit waits for approval", async () => {
    const dir = tempDir();
    write(dir, "SPEC.md", "spec v1");
    write(dir, "PLAN.md", "plan v1");
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        autonomy: "strict",
        onTurn: (turn) => {
          if (turn !== 1) return;
          write(dir, "SPEC.md", "spec v2");
          write(dir, "PLAN.md", "plan v2");
        },
      }),
    );
    const conductor = result.state.conductor;

    assert.equal(result.state.status, "waiting");
    assert.equal(conductor?.waiting?.reason, "spec-approval");
    assert.equal(
      conductor?.contractHashes?.spec,
      hashContractBytes(Buffer.from("spec v1")),
      "SPEC waits for the human",
    );
    assert.equal(
      conductor?.contractHashes?.plan,
      hashContractBytes(Buffer.from("plan v2")),
      "PLAN is accepted at every autonomy",
    );
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "PLAN.md"), "utf-8"),
      "plan v2",
    );
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"),
      "spec v1",
    );
  });

  void it("keeps the final PLAN hash when plan_update and a direct edit share a turn", async () => {
    const dir = tempDir();
    write(dir, "PLAN.md", "# plan\n");
    let tools: readonly ClientMcpTool[] = [];
    let calls = 0;
    const fake = fakeRuntime(async (input) => {
      if (input.sessionID !== "ses-conductor") return {};
      calls += 1;
      if (calls > 1) return {};
      const planUpdate = tools.find((tool) => tool.name === "plan_update");
      assert.ok(planUpdate, "plan_update is served to the conductor");
      const outcome = await planUpdate.handler(
        { markdown: "## extra\n", reason: "grow" },
        { sessionID: "ses-conductor" },
      );
      assert.equal(outcome.isError, undefined);
      write(dir, "PLAN.md", "# final plan\n");
      return { delivered: true };
    });
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        mcp: {
          endpoint: { url: "http://127.0.0.1:1" },
          connect: (config) => {
            tools = config.tools;
            return { close: async () => undefined };
          },
        },
      }),
    );
    const conductor = result.state.conductor;

    assert.equal(
      conductor?.contractHashes?.plan,
      hashContractBytes(Buffer.from("# final plan\n")),
      "the last hash follows the file as it is",
    );
    const events = contractEdited(conductor);
    assert.equal(events.length, 1, "plan_update is not mixed into contract-edited");
    assert.match(events[0]?.detail ?? "", /PLAN\.md/);
    assert.match(events[0]?.detail ?? "", /approval: direct/);
    const updates = (conductor?.events ?? []).filter(
      (entry) => entry.kind === "end" && entry.tool === "plan_update",
    );
    assert.equal(updates.length, 1);
    assert.match(updates[0]?.detail ?? "", /plan_update/);
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "PLAN.md"), "utf-8"),
      "# final plan\n",
    );
  });

  void it("does not attribute an edit when a change child was active in the turn", async () => {
    const dir = tempDir();
    write(dir, "PLAN.md", "plan v1");
    const fake = fakeRuntime();
    const resume = runState(dir, {
      conductor: conductorState({
        sessionID: "ses-conductor",
        contractHashes: hashContract(dir),
        children: [child("child-1", "running", "change")],
      }),
    });
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume,
        onTurn: (turn) => {
          if (turn === 1) write(dir, "PLAN.md", "plan v2");
        },
      }),
    );

    assert.equal(result.state.status, "waiting");
    assert.equal(conductExitCode(result.state), 2);
    assert.equal(result.state.conductor?.waiting?.reason, "contract-changed");
    assert.equal(contractEdited(result.state.conductor).length, 0);
    assert.equal(fake.prompts.length, 1, "the next turn never runs against the changed contract");
  });

  void it("blocks on an idle change child, then re-bases and continues on --answer", async () => {
    const dir = tempDir();
    write(dir, "PLAN.md", "plan v1");
    const resume = runState(dir, {
      conductor: conductorState({
        sessionID: "ses-conductor",
        contractHashes: hashContract(dir),
        children: [child("child-1", "idle", "change")],
      }),
    });
    const first = fakeRuntime();
    const stopped = await runConductor(
      baseOptions(dir, {
        runtime: first.runtime,
        resume,
        onTurn: (turn) => {
          if (turn === 1) write(dir, "PLAN.md", "plan v2");
        },
      }),
    );
    assert.equal(stopped.state.conductor?.waiting?.reason, "contract-changed");
    assert.equal(contractEdited(stopped.state.conductor).length, 0, "an idle change child blocks");

    // The human accepts the new version: the hashes and the snapshot are re-based.
    const saved = loadRunState(dir, "run-conduct1");
    const controller = new AbortController();
    const second = fakeRuntime();
    const answered = await runConductor(
      baseOptions(dir, {
        runtime: second.runtime,
        resume: saved,
        answer: "the new plan is the contract",
        onTurn: (turn) => {
          if (turn === 2) controller.abort();
        },
        signal: controller.signal,
      }),
    );

    assert.equal(answered.state.conductor?.waiting, undefined);
    assert.deepEqual(answered.state.conductor?.contractHashes, hashContract(dir));
    assert.equal(
      fs.readFileSync(contractSnapshotPath(answered.runDir, "PLAN.md"), "utf-8"),
      "plan v2",
      "the answer re-stages the snapshot",
    );
    assert.ok(
      second.prompts.includes(CONDUCT_CONTINUE_PROMPT),
      "the loop continues after the answer",
    );
    assert.equal(
      fs.readFileSync(path.join(dir, "PLAN.md"), "utf-8"),
      "plan v2",
      "the text is never delivered as a file write",
    );
  });

  void it("stops on an edit made between turns before any turn runs", async () => {
    const dir = tempDir();
    write(dir, "PLAN.md", "plan v1");
    const resume = runState(dir, {
      conductor: conductorState({
        sessionID: "ses-conductor",
        contractHashes: hashContract(dir),
      }),
    });
    write(dir, "PLAN.md", "changed between turns");
    const fake = fakeRuntime();
    const result = await runConductor(baseOptions(dir, { runtime: fake.runtime, resume }));

    assert.equal(result.state.status, "waiting");
    assert.equal(result.state.conductor?.waiting?.reason, "contract-changed");
    assert.equal(fake.prompts.length, 0);
    assert.equal(contractEdited(result.state.conductor).length, 0);
  });

  void it("does not attribute an edit when the turn failed or timed out", async () => {
    for (const error of ["boom", "follow-up timed out after 5s"]) {
      const dir = tempDir();
      write(dir, "PLAN.md", "plan v1");
      const fake = fakeRuntime(() => ({ status: "failed", error }));
      const result = await runConductor(
        baseOptions(dir, {
          runtime: fake.runtime,
          onTurn: (turn) => {
            if (turn === 1) write(dir, "PLAN.md", "plan v2");
          },
        }),
      );

      assert.equal(result.state.status, "waiting", error);
      assert.equal(result.state.conductor?.waiting?.reason, "contract-changed", error);
      assert.equal(contractEdited(result.state.conductor).length, 0, error);
      assert.equal(
        result.state.conductor?.contractHashes?.plan,
        hashContractBytes(Buffer.from("plan v1")),
        error,
      );
      if (/timed out/.test(error)) {
        assert.ok(fake.interrupts.includes("ses-conductor"), "the timed-out turn is interrupted");
      }
    }
  });

  void it("does not hash or attribute .context notes", async () => {
    const dir = tempDir();
    write(dir, "SPEC.md", "spec");
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        onTurn: (turn) => {
          if (turn !== 1) return;
          fs.mkdirSync(path.join(dir, ".context"), { recursive: true });
          fs.writeFileSync(path.join(dir, ".context", "notes.md"), "note");
        },
      }),
    );

    assert.equal(result.state.status, "succeeded");
    assert.equal(contractEdited(result.state.conductor).length, 0);
  });

  void it("keeps .context notes out of the contract hash and the change list", () => {
    const dir = tempDir();
    write(dir, "SPEC.md", "spec");
    write(dir, "PLAN.md", "plan");
    const state = runState(dir, {
      conductor: conductorState({ contractHashes: hashContract(dir) }),
    });
    fs.mkdirSync(path.join(dir, ".context"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".context", "notes.md"), "note");

    assert.deepEqual(contractChanges(dir, state), []);
    assert.deepEqual(hashContract(dir), {
      spec: hashContractBytes(Buffer.from("spec")),
      plan: hashContractBytes(Buffer.from("plan")),
    });
  });

  void it("reads the contract at a commit for a pending merge", () => {
    const dir = tempDir();
    const git = (...args: string[]): void => {
      execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
    };
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    write(dir, "SPEC.md", "spec v1");
    git("add", "-A");
    git("commit", "-qm", "base");

    const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
      encoding: "utf-8",
    }).trim();
    assert.deepEqual(hashContractAtCommit(dir, head), {
      spec: hashContractBytes(Buffer.from("spec v1")),
      plan: "absent",
    });

    // A worktree edit does not change what the commit holds.
    write(dir, "SPEC.md", "spec v2");
    write(dir, "PLAN.md", "plan v1");
    assert.equal(
      hashContractAtCommit(dir, head).spec,
      hashContractBytes(Buffer.from("spec v1")),
    );
    assert.equal(hashContractAtCommit(dir, head).plan, "absent");
    assert.throws(() => hashContractAtCommit(dir, "no-such-commit"));
  });

  void it("accepts the baseCommit contract in projectDir while the merge is pending", () => {
    const dir = tempDir();
    const git = (...args: string[]): void => {
      execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
    };
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    write(dir, "SPEC.md", "spec v1");
    write(dir, "PLAN.md", "plan v1");
    git("add", "-A");
    git("commit", "-qm", "base");
    const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
      encoding: "utf-8",
    }).trim();
    const base = hashContract(dir);

    // The worktree accepted a new SPEC; the project tree still holds baseCommit.
    const accepted = { spec: hashContractBytes(Buffer.from("spec v2")), plan: base.plan };
    const state = runState(dir, {
      worktree: true,
      baseCommit: head,
      conductor: conductorState({ contractHashes: accepted }),
    });
    assert.doesNotThrow(() => assertProjectContractForApply(dir, state));

    // The accepted version in the project tree is fine too.
    const acceptedState = runState(dir, {
      worktree: true,
      baseCommit: head,
      conductor: conductorState({ contractHashes: base }),
    });
    assert.doesNotThrow(() => assertProjectContractForApply(dir, acceptedState));

    // A third version is neither accepted nor at baseCommit.
    write(dir, "SPEC.md", "spec v3");
    assert.throws(
      () => assertProjectContractForApply(dir, state),
      (error: unknown) =>
        error instanceof ContractChangedError && error.change.path === "SPEC.md",
    );

    // Without a readable base commit only the accepted hash is allowed.
    const unreadable = runState(dir, {
      worktree: true,
      baseCommit: "no-such-commit",
      conductor: conductorState({ contractHashes: accepted }),
    });
    assert.throws(() => assertProjectContractForApply(dir, unreadable), ContractChangedError);
  });
});

// ---------------------------------------------------------------------------
// spec-approval answers: accept, reject/rollback, absent, idempotency
// ---------------------------------------------------------------------------

void describe("spec-approval answers", () => {
  const runDirOf = (dir: string): string => path.join(dir, ".deus", "runs", "run-conduct1");

  /**
   * A waiting spec-approval checkpoint: the accepted SPEC (undefined = absent)
   * is staged as the snapshot first, then the pending text is written on disk.
   */
  function specApprovalState(
    dir: string,
    acceptedText: string | undefined,
    pendingText: string,
    overrides: Partial<ConductWaiting> = {},
  ): RunState {
    const runDir = runDirOf(dir);
    if (acceptedText !== undefined) fs.writeFileSync(path.join(dir, "SPEC.md"), acceptedText);
    const accepted = stageContractSnapshot(dir, runDir).spec;
    fs.writeFileSync(path.join(dir, "SPEC.md"), pendingText);
    const pending = hashContract(dir).spec;
    return runState(dir, {
      status: "waiting",
      conductor: conductorState({
        sessionID: "ses-conductor",
        phase: "waiting",
        autonomy: "strict",
        turns: 1,
        contractHashes: { spec: accepted },
        waiting: {
          id: "wait-1",
          question:
            `SPEC.md изменён дирижёром: принять? (${accepted} → ${pending}). ` +
            "Внимание: «отклонить» откатит файл к последней принятой версии.",
          klass: 1,
          options: ["принять", "отклонить"],
          origin: "runner",
          reason: "spec-approval",
          file: "SPEC.md",
          hashBefore: accepted,
          hashAfter: pending,
          requestedAt: "2026-12-20T00:00:00.000Z",
          ...overrides,
        },
      }),
    });
  }

  void it("accepts the actual file and re-stages the snapshot in the same persistence", async () => {
    const dir = tempDir();
    const resume = specApprovalState(dir, "spec v1", "spec v2");
    // The human edits the file by hand while the approval waits: the actual
    // file is what gets accepted, not the hash recorded in the waiting.
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v3");
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "  ПриНять  " }),
    );
    const conductor = result.state.conductor;
    const before = hashContractBytes(Buffer.from("spec v1"));
    const accepted = hashContractBytes(Buffer.from("spec v3"));

    assert.equal(conductor?.waiting, undefined);
    assert.ok(
      (conductor?.events ?? []).some(
        (entry) =>
          entry.kind === "phase" && /active: spec-approval answered/.test(entry.detail ?? ""),
      ),
      "the waiting phase moves to active",
    );
    assert.equal(conductor?.contractHashes?.spec, accepted, "the actual file is accepted");
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"),
      "spec v3",
      "the snapshot is re-staged from the accepted bytes",
    );
    const events = conductor?.events ?? [];
    const answered = events.find((entry) => entry.kind === "spec-approval-answer");
    assert.equal(answered?.decision, "allow");
    assert.equal(answered?.hashBefore, before);
    assert.equal(answered?.hashAfter, accepted);
    const edited = events.filter((entry) => entry.kind === "contract-edited");
    assert.equal(edited.length, 1);
    assert.match(edited[0]?.detail ?? "", /SPEC\.md/);
    assert.match(edited[0]?.detail ?? "", /approval: human/);
    assert.equal(edited[0]?.hashBefore, before);
    assert.equal(edited[0]?.hashAfter, accepted);
    assert.equal(edited[0]?.autonomy, "strict");
    assert.ok(fake.prompts.includes(CONDUCT_CONTINUE_PROMPT), "the loop continues");
    // Hash and snapshot land together in the checkpoint on disk.
    const saved = loadRunState(dir, "run-conduct1");
    assert.equal(saved.conductor?.contractHashes?.spec, accepted);
    assert.equal(saved.conductor?.waiting, undefined);
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"),
      "spec v3",
    );
  });

  void it("rejects: restores the snapshot, keeps the hash and journals the rejection", async () => {
    const dir = tempDir();
    const resume = specApprovalState(dir, "spec v1", "spec v2");
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "Отклонить" }),
    );
    const conductor = result.state.conductor;
    const accepted = hashContractBytes(Buffer.from("spec v1"));

    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "spec v1");
    assert.equal(conductor?.contractHashes?.spec, accepted, "the hash does not move");
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"),
      "spec v1",
    );
    const answered = (conductor?.events ?? []).find(
      (entry) => entry.kind === "spec-approval-answer",
    );
    assert.equal(answered?.decision, "reject");
    const rejected = (conductor?.events ?? []).find(
      (entry) => entry.kind === "contract-edit-rejected",
    );
    assert.equal(rejected?.hashBefore, accepted);
    assert.equal(rejected?.hashAfter, hashContractBytes(Buffer.from("spec v2")));
    assert.equal(conductor?.waiting, undefined);
    assert.ok(fake.prompts.includes(CONDUCT_CONTINUE_PROMPT));
  });

  void it("rejects to absent by deleting the created SPEC", async () => {
    const dir = tempDir();
    const resume = specApprovalState(dir, undefined, "spec v2");
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "отклонить" }),
    );

    assert.equal(fs.existsSync(path.join(dir, "SPEC.md")), false, "the created file is removed");
    assert.equal(result.state.conductor?.contractHashes?.spec, "absent");
    assert.equal(fs.existsSync(contractSnapshotPath(result.runDir, "SPEC.md")), false);
    const rejected = (result.state.conductor?.events ?? []).find(
      (entry) => entry.kind === "contract-edit-rejected",
    );
    assert.ok(rejected, "the rejection is journaled");
  });

  void it("refuses to reject when the snapshot of a non-absent version is gone", async () => {
    const dir = tempDir();
    const resume = specApprovalState(dir, "spec v1", "spec v2");
    // A stale checkpoint whose snapshot is gone: deleting the file would destroy
    // the accepted contract, so the rejection is refused (fail-closed).
    fs.rmSync(contractSnapshotPath(runDirOf(dir), "SPEC.md"), { force: true });
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "отклонить" }),
    );

    assert.equal(result.state.status, "failed");
    assert.equal(conductExitCode(result.state), 1);
    assert.match(result.state.error ?? "", /no contract snapshot/);
    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "spec v2");
    assert.equal(result.state.conductor?.waiting?.id, "wait-1");
    assert.deepEqual(fake.prompts, []);
  });

  void it("refuses any other answer without changing the waiting or the file", async () => {
    for (const answer of ["accept", "принять!", "ok"]) {
      const dir = tempDir();
      const resume = specApprovalState(dir, "spec v1", "spec v2");
      const fake = fakeRuntime();

      const result = await runConductor(
        baseOptions(dir, { runtime: fake.runtime, resume, answer }),
      );
      const waiting = result.state.conductor?.waiting;

      assert.equal(result.state.status, "failed", answer);
      assert.equal(conductExitCode(result.state), 1, answer);
      assert.match(result.state.error ?? "", /options принять \| отклонить/, answer);
      assert.equal(waiting?.id, "wait-1", answer);
      assert.equal(waiting?.answer, undefined, `${answer}: not marked delivered`);
      assert.equal(waiting?.answerHash, undefined, answer);
      assert.equal(
        waiting?.hashAfter,
        hashContractBytes(Buffer.from("spec v2")),
        answer,
      );
      assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "spec v2", answer);
      assert.deepEqual(fake.prompts, [], `${answer}: no turn runs`);
      const persisted = loadRunState(dir, "run-conduct1");
      assert.equal(persisted.conductor?.waiting?.id, "wait-1", answer);
    }
  });

  void it("repeats the accept idempotently: no second hash move, snapshot stays the hash", async () => {
    const dir = tempDir();
    const resume = specApprovalState(dir, "spec v1", "spec v2", {
      answer: "принять",
      answerHash: hashAnswer("принять"),
      deliveredAt: "2026-12-20T00:01:00.000Z",
    });
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "принять" }),
    );
    const conductor = result.state.conductor;
    const accepted = hashContractBytes(Buffer.from("spec v2"));

    assert.equal(conductor?.contractHashes?.spec, accepted);
    assert.equal(
      fs.readFileSync(contractSnapshotPath(result.runDir, "SPEC.md"), "utf-8"),
      "spec v2",
      "the snapshot equals the accepted hash",
    );
    assert.equal(conductor?.waiting, undefined);
    assert.equal(
      (conductor?.events ?? []).filter((entry) => entry.kind === "spec-approval-answer")
        .length,
      0,
      "the repeat does not journal a second answer",
    );
    assert.ok(fake.prompts.includes(CONDUCT_CONTINUE_PROMPT));
  });

  void it("repeats the reject idempotently", async () => {
    const dir = tempDir();
    const resume = specApprovalState(dir, "spec v1", "spec v2", {
      answer: "отклонить",
      answerHash: hashAnswer("отклонить"),
    });
    // The first attempt restored the file but crashed before clearing the waiting.
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v1");
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "отклонить" }),
    );

    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "spec v1");
    assert.equal(
      result.state.conductor?.contractHashes?.spec,
      hashContractBytes(Buffer.from("spec v1")),
    );
    assert.equal(result.state.conductor?.waiting, undefined);
  });

  void it("refuses a different answer for the same spec-approval waiting", async () => {
    const dir = tempDir();
    const resume = specApprovalState(dir, "spec v1", "spec v2", {
      answer: "принять",
      answerHash: hashAnswer("принять"),
    });
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume, answer: "отклонить" }),
    );

    assert.equal(result.state.status, "failed");
    assert.equal(conductExitCode(result.state), 1);
    assert.match(result.state.error ?? "", /another answer was already delivered for wait-1/);
    assert.equal(result.state.conductor?.waiting?.id, "wait-1");
    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "spec v2");
    assert.deepEqual(fake.prompts, []);
  });

  void it("touches no session when resuming a spec-approval without an answer", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();
    const resume = specApprovalState(dir, "spec v1", "spec v2");

    const result = await runConductor(baseOptions(dir, { runtime: fake.runtime, resume }));

    assert.equal(result.state.status, "waiting");
    assert.equal(conductExitCode(result.state), 2);
    assert.deepEqual(fake.prompts, []);
    assert.deepEqual(fake.replies, []);
    assert.deepEqual(fake.waitInputs, []);
    assert.deepEqual(fake.pendingCalls, []);
    assert.equal(result.state.conductor?.waiting?.reason, "spec-approval");
    assert.equal(
      result.state.conductor?.waiting?.hashAfter,
      hashContractBytes(Buffer.from("spec v2")),
    );
  });

  void it("rejects to the re-based version, not the one before the re-base", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v1");
    const resume = runState(dir, {
      conductor: conductorState({
        sessionID: "ses-conductor",
        autonomy: "strict",
        contractHashes: hashContract(dir),
      }),
    });
    // A human edit between turns is not attributed: the run stops on contract-changed.
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v2");
    const first = fakeRuntime();
    const stopped = await runConductor(
      baseOptions(dir, { runtime: first.runtime, resume, autonomy: "strict" }),
    );
    assert.equal(stopped.state.conductor?.waiting?.reason, "contract-changed");

    // The human re-bases: the snapshot becomes v2. The next turn edits SPEC to
    // v3, which strict turns into spec-approval.
    const saved = loadRunState(dir, "run-conduct1");
    const second = fakeRuntime();
    const edited = await runConductor(
      baseOptions(dir, {
        runtime: second.runtime,
        resume: saved,
        autonomy: "strict",
        answer: "re-base",
        onTurn: (turn) => {
          if (turn === 1) fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v3");
        },
      }),
    );
    assert.equal(edited.state.conductor?.waiting?.reason, "spec-approval");
    assert.equal(
      edited.state.conductor?.waiting?.hashBefore,
      hashContractBytes(Buffer.from("spec v2")),
    );

    // Rejecting returns the last accepted version (v2), never v1.
    const waitingCheckpoint = loadRunState(dir, "run-conduct1");
    const third = fakeRuntime();
    const rejected = await runConductor(
      baseOptions(dir, {
        runtime: third.runtime,
        resume: waitingCheckpoint,
        answer: "отклонить",
      }),
    );
    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "spec v2");
    assert.equal(
      rejected.state.conductor?.contractHashes?.spec,
      hashContractBytes(Buffer.from("spec v2")),
    );
  });

  void it("rejects to the version backfilled and re-staged on resume", async () => {
    const dir = tempDir();
    const runDir = runDirOf(dir);
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v1");

    // An old checkpoint without the SPEC hash: resume backfills it and re-stages.
    const check = await resumeCheckpoint({ dir, conductor: { contractHashes: {} } });
    const accepted = check.state.conductor?.contractHashes?.spec;
    assert.equal(accepted, hashContractBytes(Buffer.from("spec v1")));
    assert.equal(fs.readFileSync(contractSnapshotPath(runDir, "SPEC.md"), "utf-8"), "spec v1");

    // The later strict edit waits; rejecting it returns the backfilled version.
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec v2");
    const fake = fakeRuntime();
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: runState(dir, {
          status: "waiting",
          conductor: conductorState({
            sessionID: "ses-conductor",
            phase: "waiting",
            autonomy: "strict",
            turns: 1,
            contractHashes: { spec: accepted },
            waiting: {
              id: "wait-1",
              question: "SPEC.md changed: accept?",
              klass: 1,
              options: ["принять", "отклонить"],
              origin: "runner",
              reason: "spec-approval",
              file: "SPEC.md",
              hashBefore: accepted,
              hashAfter: hashContract(dir).spec,
              requestedAt: "2026-12-20T00:00:00.000Z",
            },
          }),
        }),
        answer: "отклонить",
      }),
    );
    assert.equal(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8"), "spec v1");
    assert.equal(result.state.conductor?.contractHashes?.spec, accepted);
  });

  void it("validates a spec-approval checkpoint", () => {
    const dir = tempDir();
    const valid = (overrides: Partial<ConductWaiting> = {}): RunState =>
      runState(dir, {
        status: "waiting",
        conductor: conductorState({
          phase: "waiting",
          waiting: {
            id: "wait-1",
            question: "SPEC.md changed: accept?",
            klass: 1,
            options: ["принять", "отклонить"],
            origin: "runner",
            reason: "spec-approval",
            file: "SPEC.md",
            hashBefore: "hash-a",
            hashAfter: "hash-b",
            requestedAt: "2026-12-20T00:00:00.000Z",
            ...overrides,
          },
        }),
      });

    assert.doesNotThrow(() => validateConductorCheckpoint(valid()));
    const cases: Array<[Partial<ConductWaiting>, RegExp]> = [
      [{ hashBefore: undefined }, /hashBefore and hashAfter/],
      [{ hashAfter: undefined }, /hashBefore and hashAfter/],
      [{ hashAfter: "" }, /hashAfter must be a non-empty string/],
      [{ file: "PLAN.md" }, /requires file SPEC\.md/],
      [{ file: undefined }, /requires file SPEC\.md/],
      [{ origin: "conductor" }, /must originate from the runner/],
      [{ klass: 2 }, /must be class 1/],
      [{ reason: "spec-approvalx" as never }, /unknown waiting reason/],
    ];
    for (const [overrides, pattern] of cases) {
      assert.throws(
        () => validateConductorCheckpoint(valid(overrides)),
        pattern,
        JSON.stringify(overrides),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// permission loop: shell-ask waiting, auto reject, allow/deny, handled ids
// ---------------------------------------------------------------------------

function permissionRequest(
  requestID: string,
  action: string,
  resources: string[],
): ConductorPermissionRequest {
  return { requestID, action, resources };
}

void describe("conductor permission loop", () => {
  void it("stops a strict/balanced turn on an ask with a shell-ask waiting", async () => {
    for (const autonomy of ["strict", "balanced"] as const) {
      const dir = tempDir();
      const request = permissionRequest(`perm-${autonomy}`, "shell", ["npm test"]);
      const fake = fakeRuntime(undefined, undefined, [[request]]);
      const result = await runConductor(
        baseOptions(dir, { runtime: fake.runtime, autonomy }),
      );
      const conductor = result.state.conductor;
      const waiting = conductor?.waiting;

      assert.equal(result.state.status, "waiting", autonomy);
      assert.equal(conductExitCode(result.state), 2, autonomy);
      assert.equal(fake.replies.length, 0, `${autonomy}: no reply before the human answers`);
      assert.equal(waiting?.reason, "shell-ask", autonomy);
      assert.equal(waiting?.requestId, request.requestID, autonomy);
      assert.equal(waiting?.command, "npm test", autonomy);
      assert.deepEqual(waiting?.options, ["разрешить", "отклонить"], autonomy);
      assert.equal(waiting?.klass, 2, autonomy);
      assert.equal(waiting?.origin, "runner", autonomy);
      assert.equal(waiting?.answer, undefined, autonomy);
      assert.equal(conductor?.pendingTurn?.promptId, fake.promptIds[0], autonomy);
      assert.deepEqual(conductor?.pendingTurn?.baseline, { cost: 0 }, autonomy);
      assert.equal(conductor?.turnBaseline, undefined, `${autonomy}: the baseline moved`);
      assert.equal(conductor?.turnInFlight, undefined, `${autonomy}: no turn is marked in flight`);
      assert.equal(conductor?.turns, 1, `${autonomy}: the suspended turn is counted once`);
      assert.equal(result.state.steps.length, 0, `${autonomy}: no completed step is claimed`);

      const persisted = loadRunState(dir, "run-conduct1");
      assert.equal(persisted.status, "waiting", autonomy);
      assert.equal(persisted.conductor?.waiting?.requestId, request.requestID, autonomy);
      assert.equal(persisted.conductor?.pendingTurn?.promptId, fake.promptIds[0], autonomy);
    }
  });

  void it("rejects an ask at once at auto and journals shell-ask-denied", async () => {
    const dir = tempDir();
    const request = permissionRequest("perm-auto", "shell", ["npm test"]);
    const fake = fakeRuntime(undefined, undefined, [[request]]);
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, autonomy: "auto", onTurn: turnPlan([0]) }),
    );

    assert.deepEqual(
      fake.replies.map((reply) => [reply.requestID, reply.decision]),
      [["perm-auto", "reject"]],
    );
    assert.match(fake.replies[0]?.message ?? "", /allow-лист read-only git/);
    assert.equal(result.state.conductor?.waiting, undefined, "auto never creates a waiting");
    assert.deepEqual(result.state.conductor?.handledConductorPermissionIds, ["perm-auto"]);
    assert.equal(result.state.conductor?.turns, 1);
    assert.equal(result.state.status, "succeeded", "the turn continues after the rejection");

    const event = (result.state.conductor?.events ?? []).find(
      (entry) => entry.kind === "shell-ask-denied",
    );
    assert.ok(event, "the auto rejection is journaled");
    assert.equal(event?.decision, "reject");
    assert.equal(event?.autonomy, "auto");
    assert.match(event?.detail ?? "", /shell npm test/);
  });

  void it("answers an allow-listed shell request once and persists the handled id", async () => {
    const dir = tempDir();
    const request = permissionRequest("perm-allow", "shell", ["git status"]);
    const fake = fakeRuntime(undefined, undefined, [[request]]);
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, autonomy: "strict", onTurn: turnPlan([0]) }),
    );

    assert.deepEqual(
      fake.replies.map((reply) => [reply.requestID, reply.decision]),
      [["perm-allow", "once"]],
    );
    const events = result.state.conductor?.events ?? [];
    assert.equal(
      events.some((entry) => entry.kind === "shell-denied" || entry.kind === "shell-ask-denied"),
      false,
      "an allow is persisted silently",
    );
    assert.deepEqual(result.state.conductor?.handledConductorPermissionIds, ["perm-allow"]);
    assert.equal(
      loadRunState(dir, "run-conduct1").conductor?.handledConductorPermissionIds?.[0],
      "perm-allow",
      "the handled id survives in run.json",
    );
    assert.equal(result.state.conductor?.waiting, undefined);
    assert.equal(result.state.status, "succeeded");
  });

  void it("rejects a denied shell request and journals shell-denied", async () => {
    const dir = tempDir();
    const request = permissionRequest("perm-deny", "shell", ["rm -rf x"]);
    const fake = fakeRuntime(undefined, undefined, [[request]]);
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, autonomy: "strict", onTurn: turnPlan([0]) }),
    );

    assert.deepEqual(
      fake.replies.map((reply) => [reply.requestID, reply.decision]),
      [["perm-deny", "reject"]],
    );
    assert.equal(result.state.conductor?.waiting, undefined);
    const event = (result.state.conductor?.events ?? []).find(
      (entry) => entry.kind === "shell-denied",
    );
    assert.ok(event, "the deny is journaled");
    assert.equal(event?.decision, "reject");
    assert.match(event?.detail ?? "", /shell rm -rf x: rm is destructive/);
  });

  void it("does not answer the same permission id twice", async () => {
    const dir = tempDir();
    const request = permissionRequest("perm-repeat", "shell", ["git status"]);
    const fake = fakeRuntime(undefined, undefined, [[request], [request]]);
    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, autonomy: "strict", onTurn: turnPlan([1, 0]) }),
    );

    assert.equal(fake.prompts.length, 2, "the second turn really ran");
    assert.deepEqual(
      fake.replies.map((reply) => reply.requestID),
      ["perm-repeat"],
      "one id is answered once even when it is listed again",
    );
    assert.deepEqual(result.state.conductor?.handledConductorPermissionIds, ["perm-repeat"]);
    assert.equal(result.state.conductor?.turns, 2);
  });
});

// ---------------------------------------------------------------------------
// shell-ask answers: reply once/reject, idempotency, expired, resume
// ---------------------------------------------------------------------------

void describe("shell-ask answers", () => {
  const request = permissionRequest("perm-1", "shell", ["npm test"]);

  function shellAskState(
    dir: string,
    conductor: Partial<ConductorState> = {},
    waiting: Partial<ConductWaiting> = {},
  ): RunState {
    return runState(dir, {
      status: "waiting",
      conductor: conductorState({
        sessionID: "ses-conductor",
        phase: "waiting",
        autonomy: "strict",
        turns: 1,
        pendingTurn: { promptId: "msg-turn-1", baseline: { cost: 0 } },
        waiting: {
          id: "wait-1",
          question: "Shell-команда ждёт разрешения: npm test (request perm-1)",
          klass: 2,
          origin: "runner",
          reason: "shell-ask",
          requestId: "perm-1",
          command: "npm test",
          requestedAt: "2026-12-20T00:00:00.000Z",
          ...waiting,
        },
        ...conductor,
      }),
    });
  }

  function conductorStep(result: ConductorResult): StepExecution | undefined {
    return result.state.steps.find((step) => step.stepId === "conductor");
  }

  void it("replies once for an allow answer, settles the turn and continues", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, () => ({ cost: 0.4 }), [], {
      pendingPermissions: [request],
      waitTurns: [{ status: "idle", text: "done", cost: 0.25, costKnown: true }],
    });

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: shellAskState(dir),
        answer: "  Разрешить  ",
      }),
    );

    assert.deepEqual(
      fake.replies.map((reply) => [reply.requestID, reply.decision]),
      [["perm-1", "once"]],
    );
    assert.deepEqual(fake.pendingCalls, ["ses-conductor"]);
    assert.equal(fake.waitInputs.length, 1);
    assert.equal(fake.waitInputs[0]?.promptId, "msg-turn-1");
    assert.deepEqual(fake.waitInputs[0]?.baseline, { cost: 0 });
    const conductor = result.state.conductor;
    assert.equal(conductor?.waiting, undefined);
    assert.equal(conductor?.pendingTurn, undefined);
    assert.deepEqual(conductor?.handledConductorPermissionIds, ["perm-1"]);
    assert.equal(conductor?.turns, 2, "one suspended turn + one continuation, each counted once");
    const step = conductorStep(result);
    assert.equal(step?.cost, 0.25);
    assert.equal(step?.costKnown, true);
    const event = conductor?.events.find((entry) => entry.kind === "shell-answer");
    assert.equal(event?.decision, "allow");
    assert.match(event?.detail ?? "", /npm test/);
    assert.ok(fake.prompts.includes(CONDUCT_CONTINUE_PROMPT), "the loop continues");
  });

  void it("rejects on отклонить and on any other text", async () => {
    for (const answer of ["отклонить", "нет", "maybe later"]) {
      const dir = tempDir();
      const fake = fakeRuntime(undefined, undefined, [], { pendingPermissions: [request] });
      const result = await runConductor(
        baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer }),
      );
      assert.deepEqual(
        fake.replies.map((reply) => [reply.requestID, reply.decision]),
        [["perm-1", "reject"]],
        answer,
      );
      assert.match(fake.replies[0]?.message ?? "", /allow-лист read-only git/, answer);
      assert.equal(result.state.conductor?.waiting, undefined, answer);
      assert.equal(result.state.conductor?.pendingTurn, undefined, answer);
    }
  });

  void it("repeats the same answer without a second reply and refuses another", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, () => ({ cost: 0.4 }));
    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: shellAskState(
          dir,
          {},
          {
            answer: "разрешить",
            answerHash: hashAnswer("разрешить"),
            deliveredAt: "2026-12-20T00:01:00.000Z",
          },
        ),
        answer: "разрешить",
      }),
    );

    assert.deepEqual(fake.replies, [], "the permission is not answered twice");
    assert.deepEqual(fake.pendingCalls, [], "an answered request is not re-read");
    assert.equal(fake.waitInputs.length, 1, "pendingTurn is still settled");
    assert.equal(result.state.conductor?.pendingTurn, undefined);
    assert.equal(result.state.conductor?.waiting, undefined);

    const otherDir = tempDir();
    const other = fakeRuntime();
    const refused = await runConductor(
      baseOptions(otherDir, {
        runtime: other.runtime,
        resume: shellAskState(
          otherDir,
          {},
          { answer: "разрешить", answerHash: hashAnswer("разрешить") },
        ),
        answer: "отклонить",
      }),
    );
    assert.equal(refused.state.status, "failed");
    assert.equal(conductExitCode(refused.state), 1);
    assert.match(refused.state.error ?? "", /another answer was already delivered for wait-1/);
    assert.deepEqual(other.replies, []);
    assert.equal(refused.state.conductor?.waiting?.requestId, "perm-1");
  });

  void it("expires a request that is no longer pending: event, unknown step, continuation", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, () => ({}), [], { pendingPermissions: [] });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer: "разрешить" }),
    );

    assert.deepEqual(fake.replies, [], "nothing is replied to a gone request");
    assert.equal(fake.waitInputs.length, 0);
    const conductor = result.state.conductor;
    assert.equal(conductor?.waiting, undefined);
    assert.equal(conductor?.pendingTurn, undefined);
    const expired = (conductor?.events ?? []).filter(
      (entry) => entry.kind === "shell-ask-expired",
    );
    assert.equal(expired.length, 1);
    const step = conductorStep(result);
    assert.ok(step, "the suspended turn is recorded");
    assert.equal(step?.costKnown, false);
    assert.equal(step?.cost, undefined, "unknown is not zero");
    assert.match(fake.prompts[0] ?? "", /команда не выполнена/);
    // The persisted checkpoint carries the step and the cleanup together.
    const persisted = loadRunState(dir, "run-conduct1");
    assert.equal(persisted.conductor?.waiting, undefined);
    assert.equal(persisted.conductor?.pendingTurn, undefined);
    const expiredStep = persisted.steps.find(
      (entry) => entry.stepId === "conductor" && /shell-ask expired/.test(entry.text),
    );
    assert.ok(expiredStep, "the expired step is persisted with the cleanup");
    assert.equal(expiredStep?.costKnown, false);
  });

  void it("prices the expired turn from its baseline when the session reports a cost", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, () => ({ cost: 0.5 }), [], { pendingPermissions: [] });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer: "разрешить" }),
    );

    const step = conductorStep(result);
    assert.equal(step?.cost, 0.5);
    assert.equal(step?.costKnown, true);
  });

  void it("keeps the waiting on a timeout or 5xx of the permission list", async () => {
    for (const error of [
      new Error("permission.list timed out after 100ms"),
      Object.assign(new Error("service unavailable"), { status: 503 }),
    ]) {
      const dir = tempDir();
      const fake = fakeRuntime(undefined, undefined, [], {
        pendingPermissions: () => Promise.reject(error),
      });
      const result = await runConductor(
        baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer: "разрешить" }),
      );
      assert.equal(result.state.status, "failed", error.message);
      assert.equal(conductExitCode(result.state), 1, error.message);
      assert.equal(result.state.conductor?.waiting?.requestId, "perm-1", error.message);
      assert.equal(result.state.conductor?.pendingTurn?.promptId, "msg-turn-1", error.message);
      assert.equal(
        (result.state.conductor?.events ?? []).some(
          (entry) => entry.kind === "shell-ask-expired",
        ),
        false,
        error.message,
      );
      assert.deepEqual(fake.replies, [], error.message);
      const persisted = loadRunState(dir, "run-conduct1");
      assert.equal(persisted.conductor?.waiting?.requestId, "perm-1", error.message);
      assert.equal(persisted.conductor?.pendingTurn?.promptId, "msg-turn-1", error.message);
    }
  });

  void it("keeps the waiting when the reply times out", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, undefined, [], {
      pendingPermissions: [request],
      replyError: () => new Error("permission.reply timed out after 100ms"),
    });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer: "разрешить" }),
    );

    assert.equal(result.state.status, "failed");
    assert.equal(conductExitCode(result.state), 1);
    assert.equal(result.state.conductor?.waiting?.requestId, "perm-1");
    assert.equal(result.state.conductor?.pendingTurn?.promptId, "msg-turn-1");
    assert.equal(
      (result.state.conductor?.events ?? []).some((entry) => entry.kind === "shell-ask-expired"),
      false,
    );
    assert.equal(fake.replies.length, 1, "one attempt, no second reply");
  });

  void it("expires without a second reply when the server says it was already answered", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, () => ({}), [], {
      pendingPermissions: [request],
      replyError: () => ({
        _tag: "PermissionNotFoundError",
        requestID: "perm-1",
        message: "Permission not found",
      }),
    });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer: "разрешить" }),
    );

    assert.deepEqual(
      fake.replies.map((reply) => reply.requestID),
      ["perm-1"],
      "exactly one reply attempt",
    );
    assert.equal(
      (result.state.conductor?.events ?? []).filter(
        (entry) => entry.kind === "shell-ask-expired",
      ).length,
      1,
    );
    assert.equal(result.state.conductor?.waiting, undefined);
    assert.equal(result.state.conductor?.pendingTurn, undefined);
    assert.ok(conductorStep(result), "the suspended turn is recorded");
  });

  void it("waits for the answered turn under a fresh deadline and signal", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const fake = fakeRuntime(undefined, () => ({ cost: 0.4 }), [], { pendingPermissions: [request] });

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: shellAskState(dir),
        answer: "разрешить",
        timeoutMs: 30_000,
        signal: controller.signal,
      }),
    );

    const waited = fake.waitInputs[0];
    assert.ok(waited);
    assert.equal(waited.promptId, "msg-turn-1");
    assert.ok(waited.deadlineAt > Date.now(), "the deadline is fresh, not the old expired one");
    assert.ok(waited.deadlineAt >= Date.now() + 30_000 - 1_000);
    assert.ok(waited.signal, "the wait gets its own turn signal");
    assert.notEqual(waited.signal, controller.signal, "linked to, not the run signal itself");
    assert.equal(result.state.status, "succeeded");
  });

  void it("interrupts the turn and records an unknown step when the post-answer wait times out", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, () => ({ cost: 0.4 }), [], {
      pendingPermissions: [request],
      waitTurns: [{ status: "timeout", costKnown: false, error: "the deadline passed" }],
    });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer: "разрешить" }),
    );

    assert.deepEqual(fake.interrupts, ["ses-conductor"]);
    assert.equal(result.state.conductor?.pendingTurn, undefined);
    const step = conductorStep(result);
    assert.equal(step?.costKnown, false);
    assert.equal(step?.cost, undefined, "unknown is not zero");
    assert.ok(fake.prompts.includes(CONDUCT_CONTINUE_PROMPT));
  });

  void it("opens a new waiting for another ask in the same turn without counting it twice", async () => {
    const dir = tempDir();
    const second = permissionRequest("perm-2", "shell", ["npm run build"]);
    const fake = fakeRuntime(undefined, () => ({ cost: 0.4 }), [], {
      pendingPermissions: [request],
      waitTurns: [{ status: "permission-ask", permission: second }],
    });

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir), answer: "разрешить" }),
    );

    assert.equal(result.state.status, "waiting");
    assert.equal(conductExitCode(result.state), 2);
    assert.equal(result.state.conductor?.turns, 1, "the turn is counted once");
    assert.equal(result.state.conductor?.waiting?.requestId, "perm-2");
    assert.equal(result.state.conductor?.pendingTurn?.promptId, "msg-turn-1");
    assert.deepEqual(
      fake.replies.map((reply) => reply.requestID),
      ["perm-1"],
      "no reply for the still-unanswered ask",
    );
  });

  void it("touches no session when resuming a shell-ask without an answer", async () => {
    const dir = tempDir();
    const fake = fakeRuntime();

    const result = await runConductor(
      baseOptions(dir, { runtime: fake.runtime, resume: shellAskState(dir) }),
    );

    assert.equal(result.state.status, "waiting");
    assert.equal(conductExitCode(result.state), 2);
    assert.deepEqual(fake.prompts, []);
    assert.deepEqual(fake.replies, []);
    assert.deepEqual(fake.waitInputs, []);
    assert.deepEqual(fake.pendingCalls, []);
    assert.equal(result.state.conductor?.waiting?.requestId, "perm-1");
    assert.equal(result.state.conductor?.pendingTurn?.promptId, "msg-turn-1");
  });

  void it("does not reply to an id restored as handled", async () => {
    const dir = tempDir();
    const fake = fakeRuntime(undefined, () => ({ cost: 0.4 }), [], { pendingPermissions: [request] });

    const result = await runConductor(
      baseOptions(dir, {
        runtime: fake.runtime,
        resume: shellAskState(dir, { handledConductorPermissionIds: ["perm-1"] }),
        answer: "разрешить",
      }),
    );

    assert.deepEqual(fake.replies, []);
    assert.deepEqual(fake.pendingCalls, []);
    assert.equal(fake.waitInputs.length, 1, "the suspended turn is settled");
    assert.equal(result.state.conductor?.waiting, undefined);
    assert.deepEqual(result.state.conductor?.handledConductorPermissionIds, ["perm-1"]);
  });
});

// ---------------------------------------------------------------------------
// resume: pendingTurn lifecycle (orphan, double-account)
// ---------------------------------------------------------------------------

void describe("resume: pendingTurn lifecycle", () => {
  const conductorSteps = (state: RunState): StepExecution[] =>
    state.steps.filter((step) => step.stepId === "conductor");

  void it("settles an orphan pendingTurn once and records no second step", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { pendingTurn: { promptId: "msg-turn-1", baseline: { cost: 0.1 } } },
      sessionInfo: (sessionID) =>
        sessionID === "ses-conductor" ? { outcome: "succeeded", cost: 0.5 } : {},
    });

    const conductor = check.state.conductor;
    assert.equal(conductor?.pendingTurn, undefined);
    assert.equal(conductor?.turnBaseline, undefined);
    assert.equal(conductor?.turnInFlight, undefined);
    const steps = conductorSteps(check.state);
    assert.equal(steps.length, 1, "the suspended turn is recorded exactly once");
    assert.equal(steps[0]?.costKnown, true);
    assert.ok(steps[0]?.cost !== undefined && Math.abs(steps[0].cost - 0.4) < 1e-9);
    assert.equal(loadRunState(dir, "run-conduct1").conductor?.pendingTurn, undefined);

    await resumeConductor(check.state, {
      runDir: path.join(dir, ".deus", "runs", "run-conduct1"),
      runtime: check.fake.runtime,
      board: check.board,
    });
    assert.equal(conductorSteps(check.state).length, 1, "a second resume adds no second step");
  });

  void it("records an unknown cost for an orphan pendingTurn instead of zero", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: { pendingTurn: { promptId: "msg-turn-1" } },
      sessionInfo: () => ({}),
    });

    const steps = conductorSteps(check.state);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.costKnown, false);
    assert.equal(steps[0]?.cost, undefined, "unknown is not zero");
    assert.equal(check.state.conductor?.pendingTurn, undefined);
  });

  void it("keeps a shell-ask pendingTurn without recording its step", async () => {
    const dir = tempDir();
    const check = await resumeCheckpoint({
      dir,
      conductor: {
        phase: "waiting",
        waiting: {
          id: "wait-1",
          question: "Shell-команда ждёт разрешения: npm test (request perm-1)",
          klass: 2,
          origin: "runner",
          reason: "shell-ask",
          requestId: "perm-1",
          command: "npm test",
          requestedAt: "2026-12-20T00:00:00.000Z",
        },
        pendingTurn: { promptId: "msg-turn-1", baseline: { cost: 0.1 } },
      },
      sessionInfo: (sessionID) =>
        sessionID === "ses-conductor" ? { outcome: "succeeded", cost: 0.5 } : {},
    });

    assert.equal(conductorSteps(check.state).length, 0, "the answer/expired path owns the step");
    assert.equal(check.state.conductor?.pendingTurn?.promptId, "msg-turn-1");
    assert.equal(check.state.conductor?.waiting?.requestId, "perm-1");
  });
});

void describe("permission wait: timeout and abort are never an allow", () => {
  function hangingClient(): {
    client: OpenCodeClient;
    replies: Array<{ requestID: string; decision: string }>;
  } {
    const replies: Array<{ requestID: string; decision: string }> = [];
    const client = {
      permission: {
        // Never settles: the wait deadline has to win.
        list: () => new Promise<never>(() => {}),
        reply: async (input: { requestID: string; decision: string }) => {
          replies.push({ requestID: input.requestID, decision: input.decision });
        },
      },
      message: { list: async () => ({ data: [] }) },
      session: { get: async () => ({ cost: 0 }) },
    } as unknown as OpenCodeClient;
    return { client, replies };
  }

  function askGate(askPolicy: "stop" | "reject"): ConductorPermissionGate {
    return {
      decide: () => ({ decision: "ask", reason: "a shell command needs a human" }),
      handled: new Set(),
      askPolicy,
    };
  }

  void it("does not answer a pending permission when the wait times out", async () => {
    const { client, replies } = hangingClient();
    const gate = askGate("stop");

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-conductor",
      promptId: "msg-1",
      deadlineAt: Date.now() + 100,
      gate,
    });

    assert.equal(result.status, "timeout");
    assert.deepEqual(replies, [], "a timeout is not an allow");
    assert.equal(gate.handled.size, 0);
  });

  void it("does not answer a pending permission when the wait is aborted", async () => {
    const { client, replies } = hangingClient();
    const gate = askGate("stop");
    const controller = new AbortController();

    const pending = waitForSessionTurn(client, {
      sessionID: "ses-conductor",
      promptId: "msg-1",
      deadlineAt: Date.now() + 10_000,
      signal: controller.signal,
      gate,
    });
    controller.abort();
    const result = await pending;

    assert.equal(result.status, "aborted");
    assert.deepEqual(replies, [], "an abort is not an allow");
    assert.equal(gate.handled.size, 0);
  });
});

// ---------------------------------------------------------------------------
// checkpoint validation: permission fields
// ---------------------------------------------------------------------------

void describe("checkpoint validation: permission fields", () => {
  const requestedAt = "2026-12-20T00:00:00.000Z";
  const shellAsk = (overrides: Partial<ConductWaiting> = {}): ConductWaiting => ({
    id: "wait-1",
    question: "Shell-команда ждёт разрешения: npm test (request perm-1)",
    klass: 2,
    origin: "runner",
    reason: "shell-ask",
    requestId: "perm-1",
    command: "npm test",
    requestedAt,
    ...overrides,
  });

  void it("rejects a shell-ask waiting without a request id", () => {
    const dir = tempDir();
    assert.throws(
      () =>
        validateConductorCheckpoint(
          runState(dir, {
            conductor: conductorState({
              phase: "waiting",
              waiting: shellAsk({ requestId: undefined }),
            }),
          }),
        ),
      /shell-ask must carry a requestId/,
    );
    assert.throws(
      () =>
        validateConductorCheckpoint(
          runState(dir, {
            conductor: conductorState({
              phase: "waiting",
              waiting: shellAsk({ requestId: "" }),
            }),
          }),
        ),
      /requestId must be a non-empty string/,
    );
  });

  void it("rejects a shell-ask waiting without a command or with a foreign origin/class", () => {
    const dir = tempDir();
    const cases: Array<[Partial<ConductWaiting>, RegExp]> = [
      [{ command: undefined }, /shell-ask must carry a command/],
      [{ command: "" }, /shell-ask must carry a command/],
      [{ origin: "conductor" }, /shell-ask must originate from the runner/],
      [{ klass: 1 }, /shell-ask must be class 2/],
    ];
    for (const [overrides, pattern] of cases) {
      assert.throws(
        () =>
          validateConductorCheckpoint(
            runState(dir, {
              conductor: conductorState({
                phase: "waiting",
                waiting: shellAsk(overrides),
              }),
            }),
          ),
        pattern,
        JSON.stringify(overrides),
      );
    }
  });

  void it("rejects pendingTurn together with turnBaseline or turnInFlight", () => {
    const dir = tempDir();
    for (const extra of [{ turnBaseline: { cost: 1 } }, { turnInFlight: true }] as const) {
      assert.throws(
        () =>
          validateConductorCheckpoint(
            runState(dir, {
              conductor: conductorState({ pendingTurn: { promptId: "msg-1" }, ...extra }),
            }),
          ),
        /pendingTurn and turn(Baseline|InFlight) cannot both be set/,
        JSON.stringify(extra),
      );
    }
  });

  void it("rejects pendingTurn under a waiting that is not a shell-ask", () => {
    const dir = tempDir();
    assert.throws(
      () =>
        validateConductorCheckpoint(
          runState(dir, {
            conductor: conductorState({
              phase: "waiting",
              waiting: {
                id: "wait-1",
                question: "contract changed?",
                klass: 1,
                origin: "runner",
                reason: "contract-changed",
                requestedAt,
              },
              pendingTurn: { promptId: "msg-1" },
            }),
          }),
        ),
      /pendingTurn requires a shell-ask waiting/,
    );
  });

  void it("rejects a malformed handled permission list", () => {
    const dir = tempDir();
    assert.throws(
      () =>
        validateConductorCheckpoint(
          runState(dir, {
            conductor: conductorState({ handledConductorPermissionIds: [""] }),
          }),
        ),
      /handledConductorPermissionIds must be an array of non-empty strings/,
    );
    assert.throws(
      () =>
        validateConductorCheckpoint(
          runState(dir, {
            conductor: conductorState({
              handledConductorPermissionIds: "perm-1" as never,
            }),
          }),
        ),
      /handledConductorPermissionIds must be an array of non-empty strings/,
    );
  });

  void it("rejects a pendingTurn without a prompt id", () => {
    const dir = tempDir();
    for (const pendingTurn of [{ promptId: "" }, {}] as never[]) {
      assert.throws(
        () =>
          validateConductorCheckpoint(
            runState(dir, { conductor: conductorState({ pendingTurn }) }),
          ),
        /pendingTurn must carry a non-empty promptId/,
        JSON.stringify(pendingTurn),
      );
    }
  });

  void it("accepts a shell-ask checkpoint with a request id and pendingTurn", () => {
    const dir = tempDir();
    assert.doesNotThrow(() =>
      validateConductorCheckpoint(
        runState(dir, {
          status: "waiting",
          conductor: conductorState({
            phase: "waiting",
            waiting: shellAsk(),
            pendingTurn: { promptId: "msg-1", baseline: { cost: 0 } },
            handledConductorPermissionIds: ["perm-0"],
          }),
        }),
      ),
    );
  });

  void it("reads an old checkpoint without the new permission fields", () => {
    const dir = tempDir();
    assert.doesNotThrow(() =>
      validateConductorCheckpoint(
        runState(dir, {
          status: "waiting",
          conductor: conductorState({
            sessionID: "ses-conductor",
            phase: "waiting",
            waiting: {
              id: "wait-1",
              question: "Which database?",
              klass: 1,
              origin: "conductor",
              requestedAt,
            },
          }),
        }),
      ),
    );
    assert.doesNotThrow(() =>
      validateConductorCheckpoint(
        runState(dir, {
          status: "waiting",
          conductor: conductorState({
            sessionID: "ses-conductor",
            phase: "waiting",
            waiting: {
              id: "wait-1",
              question: "contract changed?",
              klass: 1,
              origin: "runner",
              reason: "contract-changed",
              requestedAt,
            },
          }),
        }),
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// tool surface while a shell-ask waiting is open
// ---------------------------------------------------------------------------

function waitingToolSurface(waiting: boolean): {
  tools: Map<string, ClientMcpTool>;
  executed: string[];
} {
  const dir = tempDir();
  const executed: string[] = [];
  const deps: ConductDeps = {
    conductorSessionID: () => "ses-conductor",
    withLock: async (run) => run(),
    turnSignal: () => undefined,
    turnDeadlineAt: () => undefined,
    noteToolCall: () => {},
    recordEvent: () => {},
    checkpoint: () => {},
    toolState: () => ({
      waiting,
      children: [],
      agents: [{ id: "build", model: "test/model" }],
      workspaceFor: () => ({ kind: "inherit" }),
      workDir: dir,
      turns: 0,
      maxTurns: 60,
      maxActiveChildren: 8,
      maxChildrenTotal: 32,
      spentCost: 0,
      costKnown: true,
    }),
    execute: async (call) => {
      executed.push(call.tool);
      return { text: "ok" };
    },
  };
  return {
    tools: new Map(buildConductTools(deps).map((tool) => [tool.name, tool])),
    executed,
  };
}

void describe("tool surface while waiting", () => {
  void it("refuses every tool but observe while a shell-ask waiting is open", async () => {
    const h = waitingToolSurface(true);
    const args: Record<string, Record<string, unknown>> = {
      spawn: { title: "t", goal: "g", agent: "build" },
      send: { child: "child-1", text: "go" },
      wait: { child: "child-1" },
      result: { child: "child-1" },
      cancel: { child: "child-1", reason: "stop" },
      needs_person: { question: "q?", class: 2 },
      plan_update: { markdown: "note", reason: "why" },
    };

    for (const name of CONDUCT_TOOL_NAMES) {
      if (name === "observe") continue;
      const tool = h.tools.get(name);
      assert.ok(tool, `${name} is served`);
      const result = await tool.handler(args[name] ?? {}, { sessionID: "ses-conductor" });
      assert.equal(result.isError, true, `${name} is refused while waiting`);
      assert.match(textOf(result), /waiting for a human answer/, name);
    }

    const observe = h.tools.get("observe");
    assert.ok(observe);
    const observed = await observe.handler({}, { sessionID: "ses-conductor" });
    assert.equal(observed.isError, undefined, textOf(observed));
    assert.deepEqual(h.executed, ["observe"], "observe is the only tool that reaches the body");
  });

  void it("keeps eight tools and authorizes by the conductor session id", async () => {
    assert.equal(CONDUCT_TOOL_NAMES.length, 8);
    assert.equal(new Set(CONDUCT_TOOL_NAMES).size, 8, "no duplicate tool names");
    const h = waitingToolSurface(false);
    const observe = h.tools.get("observe");
    assert.ok(observe);

    const foreign = await observe.handler({}, { sessionID: "ses-intruder" });
    assert.equal(foreign.isError, true);
    assert.equal(textOf(foreign), "not authorized");
    assert.deepEqual(h.executed, [], "an unauthorized call reaches no operation body");
  });
});
