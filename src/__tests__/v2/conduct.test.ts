import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  childSessionPermissions,
  CONDUCT_CONTINUE_PROMPT,
  CONTRACT_DENY_RULES,
  appendConductJournal,
  conductExitCode,
  conductJournalPath,
  conductorAnswerCommand,
  conductorResumeCommand,
  createConductLock,
  decideClosing,
  decideNeedsPerson,
  finalizeConductRun,
  hashAnswer,
  interruptSessionStrict,
  isSessionGoneError,
  recordConductEvent,
  resumeConductor,
  runConductor,
  hashContract,
  validateConductorCheckpoint,
  type ConductBoard,
  type ConductChild,
  type ConductResumeOutcome,
  type ConductSessionInfo,
  type ConductorRuntime,
  type ConductorSessionInput,
  type ConductorState,
  type ConductorTurnHooks,
  type RunConductorOptions,
} from "../../v2/conduct.ts";
import { CONDUCT_TOOL_NAMES } from "../../v2/conduct-tools.ts";
import { SESSION_OVERLAY } from "../../v2/executor.ts";
import { loadRunState } from "../../v2/pipeline.ts";
import { READ_ONLY_RULES } from "../../v2/pipelines.ts";
import {
  resolveTaskSession,
  type FollowUpInput,
  type FollowUpResult,
} from "../../v2/sessions.ts";
import type { WaitTurnResult } from "../../v2/session-watch.ts";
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

interface FakeRuntime {
  runtime: ConductorRuntime;
  prompts: string[];
  ids: Array<string | undefined>;
  sessions: string[];
  interrupts: string[];
  baselines: string[];
  created: () => number;
}

function fakeRuntime(
  handler: (
    input: FollowUpInput,
    call: number,
  ) => Partial<FollowUpResult> | Promise<Partial<FollowUpResult>> = () => ({}),
  sessionInfo: (
    sessionID: string,
  ) => ConductSessionInfo | undefined | Promise<ConductSessionInfo | undefined> = () => ({}),
): FakeRuntime {
  const prompts: string[] = [];
  const ids: Array<string | undefined> = [];
  const sessions: string[] = [];
  const interrupts: string[] = [];
  const baselines: string[] = [];
  let created = 0;
  return {
    runtime: {
      createSession: async () => {
        created++;
        return { id: "ses-conductor" };
      },
      followUp: async (input) => {
        prompts.push(input.text);
        ids.push(input.id);
        sessions.push(input.sessionID);
        const extra = await handler(input, prompts.length);
        return {
          sessionID: input.sessionID,
          status: "completed",
          text: "ok",
          promptId: input.id ?? `inbox-${prompts.length}`,
          ...extra,
        };
      },
      interruptSession: async (sessionID) => {
        interrupts.push(sessionID);
      },
      sessionBaseline: async (sessionID) => {
        baselines.push(sessionID);
        return { cost: 0 };
      },
      sessionInfo: async (sessionID) => sessionInfo(sessionID),
      waitTurn: async () => ({
        status: "idle",
        text: "done",
        costKnown: true,
        costEstimated: false,
        permissionsAnswered: 0,
        permissions: [],
        progress: true,
      }),
    },
    prompts,
    ids,
    sessions,
    interrupts,
    baselines,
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
  conductor?: Partial<FollowUpResult>;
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
