import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import Database from "better-sqlite3";

import { BoardError, openBoard, type Board } from "../../v2/board.ts";
import {
  cardDirFor,
  cardFile,
  cardLockPath,
  initCard,
  readCard,
  writeCard,
  type CardUsage,
} from "../../v2/card-checkpoint.ts";
import type { StackAgents } from "../../v2/roles.ts";
import type { OpenCodeClient } from "../../v2/client.ts";
import { RunBusyError } from "../../v2/lock.ts";
import { resolveStepModel, PROFILE_MODELS } from "../../v2/model.ts";
import { preflightCostCap } from "../../v2/pricing.ts";
import { shortRunId } from "../../v2/peer-context.ts";
import {
  applyPriorLedgers,
  assertStackAvailability,
  capDecision,
  humanNotes,
  parseAppliedUsageKey,
  persistedAgentUsageKnown,
  reconcileLedger,
  recomputeCardKnown,
  runCodingTeam,
  resolveTaskAgent,
  resolveTaskModel,
  selectReadyTasks,
  stackModelFor,
  teamExitCode,
  teamSessionOptions,
  TeamError,
  usageForAgent,
  workerAssignee,
  type LedgerReconcileState,
} from "../../v2/team.ts";
import {
  agentBudgetError,
  clampBudget,
  emptyAgentUsage,
  loadRegistry,
  type AgentPolicies,
  type AgentUsage,
} from "../../v2/registry.ts";
import { finalGateLine } from "../../v2/cli.ts";
import {
  finalGateReportPath,
  headMovedDuringGate,
  nextFinalGate,
  type FinalGateVerdict,
} from "../../v2/final-gate.ts";
import {
  loadTeamRun,
  teamRecordFile,
  writeTeamRecord,
  type TeamRunRecord,
  type TeamRunSummary,
} from "../../v2/team-state.ts";
import type { LeadAdvisor, LeadDecision, LeadEvidence } from "../../v2/lead.ts";
import type { Executor, ExecutorInput, PipelineStepDef, StepExecution } from "../../v2/types.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-team-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeRepo(): string {
  const dir = tempDir();
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "deus-test");
  git(dir, "config", "user.email", "deus@example.com");
  fs.writeFileSync(path.join(dir, "readme.md"), "base\n", "utf-8");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function makeBoard(repo: string): { board: Board; teamId: string } {
  const board = openBoard(repo);
  const main = board.getTeamByName("main");
  assert.ok(main);
  return { board, teamId: main.teamId };
}

function addTask(board: Board, teamId: string, title: string): string {
  return board.createTask({ teamId, title, goal: `goal for ${title}`, actor: "lead" })
    .boardTaskId;
}

function ok(input: ExecutorInput, text = "done"): StepExecution {
  const now = new Date().toISOString();
  return {
    stepId: input.step.id,
    agent: input.step.agent,
    sessionID: `ses-${input.step.id}`,
    status: "succeeded",
    text,
    transcript: text,
    cost: 0.001,
    startedAt: now,
    endedAt: now,
    durationMs: 1,
    permissionDecisions: [],
  };
}

interface FakeOptions {
  run: (input: ExecutorInput) => Promise<void> | void;
}

function fakeExecutor(options: FakeOptions): {
  executor: Executor;
  calls: string[];
  prompts: string[];
} {
  const calls: string[] = [];
  const prompts: string[] = [];
  return {
    calls,
    prompts,
    executor: {
      async run(input: ExecutorInput): Promise<StepExecution> {
        calls.push(input.workDir);
        prompts.push(input.prompt);
        await options.run(input);
        return ok(input);
      },
    },
  };
}

function fakeAdvisor(byTask: Map<string, LeadDecision[]>) {
  const calls: LeadEvidence[] = [];
  const advisor: LeadAdvisor = async (evidence) => {
    calls.push(evidence);
    const queue = byTask.get(evidence.task.boardTaskId) ?? [];
    const decision =
      queue.shift() ??
      ({ decision: "escalate", reason: "test: no decision left" } as LeadDecision);
    return { decision, cost: 0.0001 };
  };
  return { advisor, calls };
}

const LEAD_NOTE = "remove broken.txt and create a.txt instead";

const ALWAYS_OK = [{ name: "readme", command: "test -f readme.md" }];
const NO_BROKEN = [{ name: "clean", command: "test ! -f broken.txt" }];

function agentPolicies(overrides: Partial<AgentPolicies> = {}): AgentPolicies {
  return {
    workspaceFor: () => undefined,
    budgetFor: () => undefined,
    missing: () => [],
    ...overrides,
  };
}

function teamOptions(repo: string, teamId: string, runId: string, executor: Executor) {
  return {
    projectDir: repo,
    teamId,
    runId,
    model: "opencode-go/deepseek-v4.1-flash",
    checks: ALWAYS_OK,
    timeoutMs: 5_000,
    executor,
  };
}

const EMPTY_SUMMARY: TeamRunSummary = {
  merged: 0,
  review: 0,
  blocked: 0,
  errors: 0,
  skipped: 0,
  waiting: 0,
  rounds: 1,
  cost: 0,
  costKnown: true,
  leadCost: 0,
  leadCostKnown: true,
  costCapped: false,
};

function seedTeamRun(
  repo: string,
  teamId: string,
  runId: string,
  summary: Partial<TeamRunSummary> = {},
  agentUsage?: Record<string, AgentUsage>,
): void {
  const now = new Date().toISOString();
  writeTeamRecord(repo, {
    version: 1,
    kind: "team",
    runId,
    teamId,
    model: "opencode-go/deepseek-v4.1-flash",
    checks: ALWAYS_OK,
    createdAt: now,
    updatedAt: now,
    status: "waiting",
    tasks: [],
    summary: { ...EMPTY_SUMMARY, ...summary },
    ...(agentUsage !== undefined ? { agentUsage } : {}),
  });
}

function cardUsage(
  key: string,
  overrides: Partial<CardUsage> & { state: "pending" | "complete"; costKnown: boolean },
): CardUsage {
  const base: CardUsage = {
    usageKey: key,
    role: "implementer",
    agent: "build",
    model: "m",
    attempt: 1,
    phase: "implementing",
    costKnown: overrides.costKnown,
    state: overrides.state,
    recordedAt: new Date(0).toISOString(),
  };
  if (overrides.state === "complete") base.sessionId = `ses-${key}`;
  if (overrides.costKnown) base.cost = 0;
  return { ...base, ...overrides };
}

function emptyReconcileState(
  overrides: Partial<LedgerReconcileState> = {},
): LedgerReconcileState {
  return {
    appliedKeys: new Set(),
    workCost: 0,
    workCostKnown: true,
    agentUsage: emptyAgentUsage(),
    pendingByAgent: new Map(),
    ...overrides,
  };
}

void describe("card ledger reconciliation helpers", () => {
  void it("applies a completed known entry exactly once", () => {
    const entry = cardUsage("run-r/bt-1/1", { state: "complete", costKnown: true, cost: 0.25 });
    const first = reconcileLedger(emptyReconcileState(), [entry]);

    assert.equal(first.workCost, 0.25);
    assert.equal(first.workCostKnown, true);
    assert.deepEqual([...first.appliedKeys], ["run-r/bt-1/1"]);
    assert.equal(first.agentUsage.build.cost, 0.25);
    assert.equal(first.agentUsage.build.sessions, 1);

    // The second pass sees the key already applied and must not add it again.
    const second = reconcileLedger({ ...first }, [entry]);
    assert.equal(second.workCost, 0.25);
    assert.equal(second.agentUsage.build.cost, 0.25);
    assert.equal(second.agentUsage.build.sessions, 1);
  });

  void it("does not apply or count a pending key", () => {
    const entry = cardUsage("run-r/bt-1/1", { state: "pending", costKnown: false });
    const next = reconcileLedger(emptyReconcileState(), [entry]);

    assert.equal(next.appliedKeys.size, 0);
    assert.equal(next.workCost, 0);
    assert.equal(next.agentUsage.build?.sessions ?? 0, 0, "pending is not a session");
    assert.equal(next.unresolvedPending, 1);
    assert.equal(usageForAgent(next.agentUsage, next.pendingByAgent, "build")?.costKnown, false);
  });

  void it("clears the pending marker when the same key completes known", () => {
    const pending = cardUsage("run-r/bt-1/1", { state: "pending", costKnown: false });
    const afterPending = reconcileLedger(emptyReconcileState(), [pending]);
    assert.equal(afterPending.unresolvedPending, 1);

    const complete = cardUsage("run-r/bt-1/1", { state: "complete", costKnown: true, cost: 0.1 });
    const afterComplete = reconcileLedger(afterPending, [complete]);
    assert.equal(afterComplete.appliedKeys.size, 1);
    assert.equal(afterComplete.unresolvedPending, 0);
    assert.equal(afterComplete.workCost, 0.1);
    assert.equal(usageForAgent(afterComplete.agentUsage, afterComplete.pendingByAgent, "build")?.costKnown, true);
  });

  void it("keeps a genuine unknown unknown after later known sessions", () => {
    const unknown = cardUsage("run-r/bt-1/1", { state: "complete", costKnown: false });
    const afterUnknown = reconcileLedger(emptyReconcileState(), [unknown]);
    assert.equal(afterUnknown.workCostKnown, false);
    assert.equal(afterUnknown.agentUsage.build.costKnown, false);

    const known = cardUsage("run-r/bt-1/2", { state: "complete", costKnown: true, cost: 0.2 });
    const afterKnown = reconcileLedger(afterUnknown, [known]);
    assert.equal(afterKnown.workCostKnown, false, "unknown is not healed by a later session");
    assert.equal(afterKnown.agentUsage.build.costKnown, false);
  });

  void it("rejects a pending entry that is already applied", () => {
    assert.throws(
      () =>
        reconcileLedger(
          emptyReconcileState({ appliedKeys: new Set(["run-r/bt-1/1"]) }),
          [cardUsage("run-r/bt-1/1", { state: "pending", costKnown: false })],
        ),
      (error: unknown) =>
        error instanceof TeamError ||
        (error instanceof Error && /already applied/.test(error.message)),
    );
  });

  void it("validates applied keys against the card entries", () => {
    assert.equal(
      recomputeCardKnown(
        ["run-r/bt-1/1"],
        [[cardUsage("run-r/bt-1/1", { state: "complete", costKnown: true })]],
      ),
      true,
    );
    assert.equal(
      recomputeCardKnown(
        ["run-r/bt-1/1"],
        [[cardUsage("run-r/bt-1/1", { state: "complete", costKnown: false })]],
      ),
      false,
    );
    assert.throws(
      () =>
        recomputeCardKnown(
          ["run-r/bt-1/1"],
          [[cardUsage("run-r/bt-1/2", { state: "complete", costKnown: true })]],
        ),
      /no matching complete card entry/,
    );
    assert.throws(
      () =>
        recomputeCardKnown(
          ["run-r/bt-1/1"],
          [[cardUsage("run-r/bt-1/1", { state: "pending", costKnown: false })]],
        ),
      /no matching complete card entry/,
    );
  });

  void it("treats a pending entry as unknown card knownness", () => {
    assert.equal(
      recomputeCardKnown(
        [],
        [[cardUsage("run-r/bt-1/1", { state: "pending", costKnown: false })]],
      ),
      false,
    );
  });

  void it("reads persisted agent knownness only from agentUsage", () => {
    const usage: Record<string, AgentUsage> = {
      build: { cost: 0.1, costKnown: true, sessions: 1 },
      reviewer: { cost: 0, costKnown: false, sessions: 1 },
    };
    assert.equal(persistedAgentUsageKnown({}), true);
    assert.equal(persistedAgentUsageKnown({ build: usage.build }), true);
    assert.equal(persistedAgentUsageKnown(usage), false);
  });

  void it("parses a card usage key or rejects it", () => {
    assert.deepEqual(parseAppliedUsageKey("run-abc/bt-123/4"), {
      stackRun: "run-abc",
      taskId: "bt-123",
    });
    assert.throws(() => parseAppliedUsageKey("bt-123/4"), /not a valid card usage key/);
  });

  void it("decides a cost cap from aggregate spend and knownness", () => {
    assert.deepEqual(capDecision({ spent: 0.3, costKnown: true, cap: 0.5 }), {
      allowed: true,
    });
    assert.equal(capDecision({ spent: 0.5, costKnown: true, cap: 0.5 }).allowed, false);
    assert.equal(capDecision({ spent: 0.6, costKnown: true, cap: 0.5 }).allowed, false);
    assert.match(
      capDecision({ spent: 0.6, costKnown: true, cap: 0.5 }).stopReason ?? "",
      /cost cap reached/,
    );
    const unknown = capDecision({ spent: 0.1, costKnown: false, cap: 0.5 });
    assert.equal(unknown.allowed, false);
    assert.match(unknown.stopReason ?? "", /cost is unknown/);
    assert.deepEqual(capDecision({ spent: 9, costKnown: false, cap: undefined }), {
      allowed: true,
    });
  });

  void it("imports a prior ledger once and skips an applied key", () => {
    const card = {
      taskId: "bt-1",
      stackRun: "run-prior",
      usage: [cardUsage("run-prior/bt-1/1", { state: "complete", costKnown: true, cost: 0.3 })],
    };
    const tasks = [{ taskId: "bt-1", stackRun: "run-prior" }];

    const first = applyPriorLedgers(tasks, [card], emptyReconcileState());
    assert.equal(first.workCost, 0.3);
    assert.deepEqual([...first.appliedKeys], ["run-prior/bt-1/1"]);
    assert.equal(first.agentUsage.build.cost, 0.3);

    // A resume/new pass sees the key applied and must not add it again.
    const second = applyPriorLedgers(tasks, [card], first);
    assert.equal(second.workCost, 0.3);
    assert.equal(second.agentUsage.build.cost, 0.3);
  });

  void it("sums the ledgers of two selected tasks", () => {
    const cards = [
      {
        taskId: "bt-1",
        stackRun: "run-prior",
        usage: [cardUsage("run-prior/bt-1/1", { state: "complete", costKnown: true, cost: 0.2 })],
      },
      {
        taskId: "bt-2",
        stackRun: "run-prior",
        usage: [cardUsage("run-prior/bt-2/1", { state: "complete", costKnown: true, cost: 0.4 })],
      },
    ];
    const tasks = [
      { taskId: "bt-1", stackRun: "run-prior" },
      { taskId: "bt-2", stackRun: "run-prior" },
    ];
    const next = applyPriorLedgers(tasks, cards, emptyReconcileState());
    assert.ok(Math.abs(next.workCost - 0.6) < 1e-9);
    assert.equal(next.appliedKeys.size, 2);
    assert.equal(next.agentUsage.build.sessions, 2);
  });

  void it("rejects a prior card of another task or a duplicate", () => {
    const tasks = [{ taskId: "bt-1", stackRun: "run-prior" }];
    const foreign = [
      {
        taskId: "bt-9",
        stackRun: "run-prior",
        usage: [cardUsage("run-prior/bt-9/1", { state: "complete", costKnown: true, cost: 0.1 })],
      },
    ];
    assert.throws(
      () => applyPriorLedgers(tasks, foreign, emptyReconcileState()),
      /does not belong to a selected stack task/,
    );

    const card = {
      taskId: "bt-1",
      stackRun: "run-prior",
      usage: [cardUsage("run-prior/bt-1/1", { state: "complete", costKnown: true, cost: 0.1 })],
    };
    assert.throws(
      () => applyPriorLedgers(tasks, [card, { ...card }], emptyReconcileState()),
      /listed more than once/,
    );
  });
});

void describe("C4 reconciliation", () => {
  void it("does not apply a pending key", () => {
    const entry = cardUsage("run-c4/bt-1/1", { state: "pending", costKnown: false });
    const next = reconcileLedger(emptyReconcileState(), [entry]);

    assert.equal(next.appliedKeys.size, 0, "a pending key is never applied");
    assert.equal(next.workCost, 0, "no money for a pending session");
    assert.equal(next.agentUsage.build?.sessions ?? 0, 0, "pending is not a session");
    assert.equal(next.unresolvedPending, 1);
    assert.equal(next.workCostKnown, true, "the delta is known; unresolved pending is separate");
  });

  void it("clears a per-agent pending marker when the same key completes", () => {
    const key = "run-c4/bt-1/1";
    const pending = cardUsage(key, { state: "pending", costKnown: false });
    const afterPending = reconcileLedger(emptyReconcileState(), [pending]);
    assert.equal(afterPending.pendingByAgent.get("build")?.has(key), true);
    assert.equal(afterPending.unresolvedPending, 1);

    const complete = cardUsage(key, { state: "complete", costKnown: true, cost: 0.2 });
    const afterComplete = reconcileLedger(afterPending, [complete]);
    assert.equal(afterComplete.pendingByAgent.has("build"), false, "marker is cleared");
    assert.equal(afterComplete.unresolvedPending, 0);
    assert.equal(afterComplete.appliedKeys.has(key), true);
    assert.equal(afterComplete.workCost, 0.2);
    assert.equal(usageForAgent(afterComplete.agentUsage, afterComplete.pendingByAgent, "build")?.costKnown, true);
  });

  void it("keeps a genuine unknown after later known sessions", () => {
    const unknown = cardUsage("run-c4/bt-1/1", { state: "complete", costKnown: false });
    const known = cardUsage("run-c4/bt-1/2", { state: "complete", costKnown: true, cost: 0.5 });
    const afterUnknown = reconcileLedger(emptyReconcileState(), [unknown]);
    const afterLater = reconcileLedger(afterUnknown, [known]);

    assert.equal(afterLater.workCostKnown, false, "unknown is not healed by later known sessions");
    assert.equal(afterLater.agentUsage.build.costKnown, false);
    assert.equal(afterLater.appliedKeys.size, 2, "both keys are applied exactly once");
  });

  void it("writes the delta, agentUsage and key in one atomic record", () => {
    const repo = makeRepo();
    const { teamId } = makeBoard(repo);
    const entry = cardUsage("run-c4/bt-1/1", { state: "complete", costKnown: true, cost: 0.3 });
    const next = reconcileLedger(emptyReconcileState(), [entry]);
    const now = new Date().toISOString();
    writeTeamRecord(repo, {
      version: 1,
      kind: "team",
      runId: "run-atomic",
      teamId,
      model: "m",
      checks: ALWAYS_OK,
      createdAt: now,
      updatedAt: now,
      status: "running",
      tasks: [],
      summary: {
        ...EMPTY_SUMMARY,
        cost: next.workCost,
        costKnown: next.workCostKnown,
        appliedUsageKeys: [...next.appliedKeys],
      },
      agentUsage: next.agentUsage,
    });

    const record = loadTeamRun(repo, "run-atomic");
    assert.equal(record?.summary.cost, 0.3);
    assert.deepEqual(record?.summary.appliedUsageKeys, ["run-c4/bt-1/1"]);
    assert.equal(record?.agentUsage?.build?.cost, 0.3);
    assert.equal(record?.agentUsage?.build?.sessions, 1);
  });

  void it("recomputes summary.costKnown from the card ledger on resume", () => {
    const known = cardUsage("run-c4/bt-1/1", { state: "complete", costKnown: true });
    const unknown = cardUsage("run-c4/bt-1/2", { state: "complete", costKnown: false });

    assert.equal(recomputeCardKnown([known.usageKey], [[known]]), true);
    assert.equal(recomputeCardKnown([unknown.usageKey], [[unknown]]), false);
    assert.equal(recomputeCardKnown([], [[unknown]]), true, "an unapplied unknown is not run cost");
  });

  void it("keeps a session-task unknown separate from card knownness", () => {
    const cardEntry = cardUsage("run-c4/bt-1/1", { state: "complete", costKnown: true });
    const cardKnown = recomputeCardKnown([cardEntry.usageKey], [[cardEntry]]);
    const sessionUnknown: Record<string, AgentUsage> = {
      build: { cost: 1, costKnown: false, sessions: 1 },
    };

    assert.equal(cardKnown, true);
    assert.equal(persistedAgentUsageKnown(sessionUnknown), false);
    assert.equal(cardKnown && persistedAgentUsageKnown(sessionUnknown), false);
  });

  void it("validates applied keys of unselected tasks", () => {
    const selected = cardUsage("run-c4/bt-1/1", { state: "complete", costKnown: true });
    const unselected = cardUsage("run-c4/bt-2/1", { state: "complete", costKnown: true });

    // The applied key of an unselected task is still read and validated.
    assert.equal(
      recomputeCardKnown([unselected.usageKey], [[selected], [unselected]]),
      true,
    );
    assert.throws(
      () => recomputeCardKnown([unselected.usageKey], [[selected]]),
      /no matching complete card entry/,
    );
  });

  void it("rejects a missing complete for an applied key", () => {
    const unknown = cardUsage("run-c4/bt-1/1", { state: "complete", costKnown: false });
    assert.equal(recomputeCardKnown([unknown.usageKey], [[unknown]]), false, "unknown is not missing");

    assert.throws(
      () => recomputeCardKnown(["run-c4/bt-1/9"], [[unknown]]),
      /no matching complete card entry/,
    );
    assert.throws(
      () =>
        recomputeCardKnown(
          ["run-c4/bt-1/9"],
          [[cardUsage("run-c4/bt-1/9", { state: "pending", costKnown: false })]],
        ),
      /no matching complete card entry/,
    );
  });
});

void describe("C4 card→team runs", () => {
  void it("applies a completed card entry exactly once after a crash before team.json", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "crash before team");
    const runId = "run-c4crash";

    // The card ran all six sessions, but the run died before its team record
    // was written. Fail-closed means this state now comes from a durable card,
    // not from a session opening on top of an unwritable checkpoint.
    const usage = [1, 2, 3, 4, 5, 6].map((index) =>
      completeUsageEntry(runId, taskId, index, 0.001),
    );
    writeCardUsage(repo, taskId, runId, usage);
    attachBacklogStackTask(board, taskId, runId);
    board.block(taskId, "main", "simulated crash before team.json");

    const calls: string[] = [];
    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });
    assert.equal(calls.length, 0, "the prior ledger raises without a new session");
    assert.equal(readCard(repo, runId, taskId)?.card.usage.length, 6);

    const record = loadTeamRun(repo, runId);
    assert.ok(Math.abs((record?.summary.cost ?? 0) - 0.006) < 1e-9);
    assert.equal(record?.summary.appliedUsageKeys?.length, 6);
    assert.equal(first.costKnown, true);

    // A second invocation of the same run must not add the same six keys or
    // the same delta again.
    const before = record?.summary.cost;
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => { throw new Error("no session"); } }).executor),
      resume: true,
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    const after = loadTeamRun(repo, runId);
    assert.equal(after?.summary.cost, before);
    assert.equal(after?.summary.appliedUsageKeys?.length, 6);
  });

  void it("does not re-apply a key already present in team.json", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "already applied");
    const runId = "run-c4applied";
    const key = `${runId}/${taskId}/1`;
    writeCardUsage(repo, taskId, runId, [completeUsageEntry(runId, taskId, 1, 0.25)]);
    attachBacklogStackTask(board, taskId, runId);
    seedTeamRun(
      repo,
      teamId,
      runId,
      { cost: 0.25, costKnown: true, appliedUsageKeys: [key] },
      { build: { cost: 0.25, costKnown: true, sessions: 1 } },
    );

    const { executor, calls } = fakeExecutor({ run: () => { throw new Error("no session"); } });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      resume: true,
      cardStack: { agents: STACK_AGENTS, executor, modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0);
    const record = loadTeamRun(repo, runId);
    assert.equal(record?.summary.cost, 0.25, "the applied delta is not counted twice");
    assert.deepEqual(record?.summary.appliedUsageKeys, [key]);
    assert.equal(record?.agentUsage?.build?.sessions, 1);
    assert.equal(result.costKnown, true);
  });

  void it("rejects appliedUsageKeys that have no matching complete card entry", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runId = "run-c4missing";
    seedTeamRun(repo, teamId, runId, { appliedUsageKeys: [`${runId}/bt-missing/1`] });
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      () =>
        runCodingTeam({} as OpenCodeClient, board, {
          ...teamOptions(repo, teamId, runId, executor),
          resume: true,
        }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_checkpoint" &&
        /no matching complete card entry/.test(error.message),
    );
    assert.equal(calls.length, 0);
  });

  void it("reads a legacy team.json without appliedUsageKeys", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "legacy applied");
    seedTeamRun(repo, teamId, "run-c4legacy", { cost: 0, costKnown: true });
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c4legacy", executor),
      resume: true,
    });

    assert.equal(result.merged, 1);
    assert.equal(calls.length, 1);
    const record = loadTeamRun(repo, "run-c4legacy");
    assert.deepEqual(record?.summary.appliedUsageKeys, []);
    assert.equal(board.getTask(taskId)?.status, "done");
  });

  void it("refuses a malformed appliedUsageKeys", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runId = "run-c4malformed";
    seedTeamRun(repo, teamId, runId, {
      appliedUsageKeys: 5 as unknown as string[],
    });
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      () =>
        runCodingTeam({} as OpenCodeClient, board, {
          ...teamOptions(repo, teamId, runId, executor),
          resume: true,
        }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_checkpoint" &&
        /appliedUsageKeys/.test(error.message),
    );
    assert.equal(calls.length, 0);
  });

  void it("does not double-count a stack result already reconciled", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runId = "run-c4nodouble";
    createStackTask(board, teamId, "no double");
    const calls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    const record = loadTeamRun(repo, runId);
    assert.equal(record?.summary.appliedUsageKeys?.length, 6);
    assert.ok(Math.abs((record?.summary.cost ?? 0) - 0.006) < 1e-9, "delta applied once");
    assert.ok(Math.abs(result.cost - 0.006) < 1e-9, "result.cost is not added to workCost again");
  });

  void it("does not open the next session when team.json cannot be written", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = createStackTask(board, teamId, "first card");
    const second = createStackTask(board, teamId, "second card");
    const runId = "run-c4failclosed";
    const teamFile = path.join(repo, ".deus", "runs", runId, "team.json");
    fs.mkdirSync(teamFile, { recursive: true });
    const calls: string[] = [];

    // Fail-closed: no claim and no session may start when the checkpoint that
    // carries the prior ledger cannot be written.
    await assert.rejects(
      () =>
        runCodingTeam({} as OpenCodeClient, board, {
          ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
          maxParallel: 1,
          cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
        }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_checkpoint" &&
        /before the first session/.test(error.message),
    );

    assert.equal(calls.length, 0, "no session opened on top of an unwritable checkpoint");
    assert.equal(board.getTask(first)?.status, "backlog", "the first card never started");
    assert.equal(board.getTask(second)?.status, "backlog", "the second task never started");
  });

  void it("fails closed after a session when team.json becomes unwritable", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = createStackTask(board, teamId, "first card");
    const second = createStackTask(board, teamId, "second card");
    const runId = "run-c5midfail";
    const teamFile = path.join(repo, ".deus", "runs", runId, "team.json");
    const calls: string[] = [];
    const inner = stackFullExecutor(calls);

    // Bootstrap must succeed; the checkpoint only breaks after the first
    // session started. Replacing team.json with a directory makes the atomic
    // rename fail on Linux (file permissions would be ignored by rename).
    let sabotaged = false;
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (!sabotaged && input.step.id === "discover") {
          sabotaged = true;
          assert.ok(fs.statSync(teamFile).isFile(), "team.json is a file before the session");
          fs.rmSync(teamFile, { force: true });
          fs.mkdirSync(teamFile, { recursive: true });
        }
        return inner.run(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      maxParallel: 1,
      cardStack: { agents: STACK_AGENTS, executor, modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 1, "exactly one session runs before the checkpoint fails");
    const firstResult = result.tasks.find((task) => task.boardTaskId === first);
    assert.equal(firstResult?.status, "error", "the card result is a fail-closed error");
    assert.match(
      firstResult?.reason ?? "",
      /cannot persist cost reconciliation/,
      "the reason names the unwritable reconciliation checkpoint",
    );

    const secondStatus = board.getTask(second)?.status;
    assert.notEqual(secondStatus, "done", "the second card never finished");
    assert.notEqual(secondStatus, "claimed", "the second card is never claimed");
    assert.notEqual(secondStatus, "running", "the second card never starts");
    assert.equal(
      fs.existsSync(cardFile(repo, runId, second)),
      false,
      "the second card has no checkpoint or session",
    );

    const firstCard = readCard(repo, runId, first)?.card;
    assert.ok(firstCard, "the first card checkpoint exists");
    assert.ok(
      firstCard.usage.some((entry) => entry.state === "complete"),
      "the completed session ledger survives in card.json",
    );
    assert.notEqual(firstCard.status, "done", "the first card is not marked done");

    assert.ok(fs.statSync(teamFile).isDirectory(), "team.json is not a partial record");

    const done = board.list({ teamId }).filter((task) => task.status === "done");
    assert.equal(done.length, 0, "no card is done after a fail-closed stop");
  });
});

void describe("C5 prior ledger and cap", () => {
  void it("raises the prior card ledger before a session and enforces --max-cost", () => {
    const tasks = [{ taskId: "bt-1", stackRun: "run-c5prior" }];
    const entry = (cost: number) => ({
      taskId: "bt-1",
      stackRun: "run-c5prior",
      usage: [cardUsage("run-c5prior/bt-1/1", { state: "complete", costKnown: true, cost })],
    });

    const under = applyPriorLedgers(tasks, [entry(0.3)], emptyReconcileState());
    assert.equal(
      capDecision({ spent: under.workCost, costKnown: under.workCostKnown, cap: 0.5 }).allowed,
      true,
      "prior $0.3 under a $0.5 cap still allows a session",
    );

    const over = applyPriorLedgers(tasks, [entry(0.6)], emptyReconcileState());
    assert.equal(
      capDecision({ spent: over.workCost, costKnown: over.workCostKnown, cap: 0.5 }).allowed,
      false,
      "prior $0.6 over a $0.5 cap stops before a session",
    );
  });

  void it("does not let a session task spend before a stack prior is imported (M5)", () => {
    // Zero spend would pass the cap; only importing the prior makes it stop.
    assert.equal(capDecision({ spent: 0, costKnown: true, cap: 0.5 }).allowed, true);
    const prior = applyPriorLedgers(
      [{ taskId: "bt-1", stackRun: "run-c5m5" }],
      [
        {
          taskId: "bt-1",
          stackRun: "run-c5m5",
          usage: [cardUsage("run-c5m5/bt-1/1", { state: "complete", costKnown: true, cost: 0.6 })],
        },
      ],
      emptyReconcileState(),
    );
    assert.equal(
      capDecision({ spent: prior.workCost, costKnown: prior.workCostKnown, cap: 0.5 }).allowed,
      false,
    );
  });

  void it("rejects a new run whose prior ledger is unknown under --max-cost", () => {
    const prior = applyPriorLedgers(
      [{ taskId: "bt-1", stackRun: "run-c5unknown" }],
      [
        {
          taskId: "bt-1",
          stackRun: "run-c5unknown",
          usage: [cardUsage("run-c5unknown/bt-1/1", { state: "complete", costKnown: false })],
        },
      ],
      emptyReconcileState(),
    );
    assert.equal(prior.workCostKnown, false);
    const decision = capDecision({ spent: prior.workCost, costKnown: prior.workCostKnown, cap: 0.5 });
    assert.equal(decision.allowed, false);
    assert.match(decision.stopReason ?? "", /cost is unknown/);
  });

  void it("allows unknown without --max-cost but keeps costKnown=false", () => {
    const prior = applyPriorLedgers(
      [{ taskId: "bt-1", stackRun: "run-c5unknown2" }],
      [
        {
          taskId: "bt-1",
          stackRun: "run-c5unknown2",
          usage: [cardUsage("run-c5unknown2/bt-1/1", { state: "complete", costKnown: false })],
        },
      ],
      emptyReconcileState(),
    );
    assert.equal(prior.workCostKnown, false);
    assert.equal(capDecision({ spent: prior.workCost, costKnown: prior.workCostKnown, cap: undefined }).allowed, true);
  });

  void it("starts no work at maxCost=0", () => {
    assert.throws(
      () => preflightCostCap(0, ["opencode-go/deepseek-v4.1-flash"], "team tasks"),
      /--max-cost 0 starts no work/,
    );
    assert.equal(capDecision({ spent: 0, costKnown: true, cap: 0 }).allowed, false);
  });

  void it("imports a prior known ledger once into a new run", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "prior ledger");
    const stackRun = "run-c5import";
    const usage = [1, 2, 3].map((index) => completeUsageEntry(stackRun, taskId, index, 0.001));
    writeCardUsage(repo, taskId, stackRun, usage);
    attachBacklogStackTask(board, taskId, stackRun);
    board.block(taskId, "main", "seeded prior ledger");

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c5new", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });
    assert.equal(calls.length, 0, "the prior ledger raises without a session");
    const record = loadTeamRun(repo, "run-c5new");
    assert.ok(Math.abs((record?.summary.cost ?? 0) - 0.003) < 1e-9);
    assert.equal(record?.summary.appliedUsageKeys?.length, 3);
    assert.equal(result.costKnown, true);

    // A second new run has its own empty applied-set and imports the same
    // ledger into its own file, not a doubled total.
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c5new2", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    const second = loadTeamRun(repo, "run-c5new2");
    assert.ok(Math.abs((second?.summary.cost ?? 0) - 0.003) < 1e-9);
    assert.equal(second?.summary.appliedUsageKeys?.length, 3);
  });

  void it("resume does not double an applied prior", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "resume prior");
    const stackRun = "run-c5resume";
    const usage = [1, 2].map((index) => completeUsageEntry(stackRun, taskId, index, 0.002));
    writeCardUsage(repo, taskId, stackRun, usage);
    attachBacklogStackTask(board, taskId, stackRun);
    board.block(taskId, "main", "seeded prior ledger");

    const runId = "run-c5resumenew";
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    const before = loadTeamRun(repo, runId)?.summary.cost;
    assert.ok(Math.abs((before ?? 0) - 0.004) < 1e-9);

    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      resume: true,
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    const after = loadTeamRun(repo, runId);
    assert.equal(after?.summary.cost, before, "resume reads the persisted summary, not a second import");
    assert.equal(after?.summary.appliedUsageKeys?.length, 2);
  });
});

void describe("selectReadyTasks", () => {
  void it("returns backlog tasks whose dependencies are done", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = addTask(board, teamId, "first");
    const second = board.createTask({
      teamId,
      title: "second",
      goal: "g",
      actor: "lead",
      dependsOn: [first],
    }).boardTaskId;

    assert.deepEqual(
      selectReadyTasks(board, teamId).map((task) => task.boardTaskId),
      [first],
    );

    board.claim(first, "lead");
    const claim = board.claim(first, "other");
    assert.equal(claim, null);
    // The task is claimed and its lease is live: not ready.
    assert.equal(selectReadyTasks(board, teamId).length, 0);
    assert.equal(second.length > 0, true);
  });

  void it("takes over a claim whose lease expired", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "stale claim");
    board.claim(taskId, "dead-runner");

    const db = new Database(path.join(repo, ".deus", "board.db"));
    db.prepare(`UPDATE board_tasks SET lease_until = ? WHERE board_task_id = ?`).run(
      new Date(Date.now() - 60_000).toISOString(),
      taskId,
    );
    db.close();

    assert.deepEqual(
      selectReadyTasks(board, teamId).map((task) => task.boardTaskId),
      [taskId],
    );
  });

  void it("does not run the same task twice when the list repeats it", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "once");

    assert.deepEqual(
      selectReadyTasks(board, teamId, [taskId, taskId]).map((task) => task.boardTaskId),
      [taskId],
    );
  });

  void it("does not take an awaiting_spec task even when named explicitly", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "pause");
    board.awaitSpec(taskId, "lead");

    assert.deepEqual(selectReadyTasks(board, teamId), []);
    assert.deepEqual(selectReadyTasks(board, teamId, [taskId]), []);
  });

  void it("rejects a task from another team", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const other = board.createTeam({ name: "research", goal: "g", leadAgent: "lead" });
    const foreign = addTask(board, other.teamId, "foreign");

    assert.throws(
      () => selectReadyTasks(board, teamId, [foreign]),
      (error: unknown) => error instanceof TeamError && error.code === "not_found",
    );
  });
});

void describe("runCodingTeam", () => {
  void it("keeps unknown worker cost in the task and team aggregate", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "unknown cost");
    const executor: Executor = {
      async run(input) {
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        return { ...ok(input), cost: undefined, costKnown: false };
      },
    };

    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-unknownworker", executor),
    );
    assert.equal(result.merged, 1);
    assert.equal(result.tasks[0].costKnown, false);
    assert.equal(result.costKnown, false);
    assert.equal(result.leadCostKnown, true);
    assert.equal(result.cost, 0);
  });

  void it("preserves review evidence when an unknown worker cost hits the cap", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "unknown capped cost");
    const executor: Executor = {
      async run(input) {
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        return { ...ok(input), cost: undefined, costKnown: false };
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-unknowncapped", executor),
      maxCost: 0.1,
    });
    assert.equal(result.costCapped, true);
    assert.equal(result.review, 1);
    assert.equal(result.tasks[0].costKnown, false);
    assert.ok(result.tasks[0].branch);
    assert.ok(result.tasks[0].workDir);
    assert.equal(fs.existsSync(result.tasks[0].workDir as string), true);
    assert.equal(fs.existsSync(path.join(result.tasks[0].workDir as string, "a.txt")), true);
    assert.equal(board.getTask(taskId)?.status, "review");
  });

  void it("allows exact cap equality for the current task but skips the next", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "first");
    addTask(board, teamId, "second");
    const executor: Executor = {
      async run(input) {
        fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "x\n", "utf-8");
        return { ...ok(input), cost: 0.1, costKnown: true };
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-exactcap", executor),
      maxParallel: 1,
      maxCost: 0.1,
    });
    assert.equal(result.merged, 1);
    assert.equal(result.skipped, 1);
    assert.equal(result.costCapped, true);
    assert.match(result.tasks.find((task) => task.status === "skipped")?.reason ?? "", /cost cap reached/);
  });

  void it("keeps unknown advisor cost in the team aggregate", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "unknown advisor");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8"),
    });
    const advisor: LeadAdvisor = async () => ({
      decision: { decision: "escalate", reason: "test: unknown advisor cost" },
      cost: undefined,
      costKnown: false,
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-unknownlead", executor),
      checks: NO_BROKEN,
      autoLead: true,
      maxRounds: 2,
      maxCost: 0.1,
      advisor,
    });
    assert.equal(result.review, 1);
    assert.equal(result.leadCostKnown, false);
    assert.equal(result.costKnown, false);
    assert.equal(result.costCapped, true);
  });

  void it("merges a task and marks it done", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "write alpha");
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "alpha\n", "utf-8"),
    });

    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-happy", executor),
    );

    assert.equal(result.merged, 1);
    assert.equal(result.tasks[0].status, "merged");
    assert.equal(board.getTask(taskId)?.status, "done");
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf-8"), "alpha\n");
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(calls.length, 1);
    assert.equal(fs.readdirSync(path.join(repo, ".deus", "worktrees")).length, 0);
  });

  void it("stops at a failing gate and leaves the task for review", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "break it");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-gate", executor),
      checks: NO_BROKEN,
    });

    assert.equal(result.review, 1);
    assert.equal(board.getTask(taskId)?.status, "review");
    assert.equal(board.getTask(taskId)?.verification?.status, "failed");
    assert.throws(
      () => board.accept(taskId, "lead"),
      (error: unknown) => error instanceof BoardError && error.code === "verification_required",
    );
    assert.equal(fs.existsSync(path.join(repo, "broken.txt")), false);
  });

  void it("blocks the task when the agent fails", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "no answer");
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        return { ...ok(input), status: "failed", error: "provider timeout" };
      },
    };

    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-failed", executor),
    );

    assert.equal(result.blocked, 1);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /executor failed/);
    assert.equal(git(repo, "branch", "--list", "deus/*"), "");
  });

  void it("merges one of two conflicting tasks and keeps the other for review", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = addTask(board, teamId, "first writer");
    const second = addTask(board, teamId, "second writer");

    // Both worktrees must exist before either merge, so hold both executors.
    let arrived = 0;
    let open: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => {
      open = resolve;
    });
    let index = 0;
    const { executor } = fakeExecutor({
      run: async (input) => {
        const content = index++ === 0 ? "one\n" : "two\n";
        fs.writeFileSync(path.join(input.workDir, "readme.md"), content, "utf-8");
        arrived++;
        if (arrived === 2) open?.();
        await barrier;
      },
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-conflict", executor),
      maxParallel: 2,
    });

    assert.equal(result.merged, 1);
    assert.equal(result.review, 1);
    const statuses = [board.getTask(first)?.status, board.getTask(second)?.status].sort();
    assert.deepEqual(statuses, ["done", "review"]);
    assert.equal(git(repo, "branch", "--list", "deus/*").split("\n").length, 1);
  });

  void it("rolls the merge back when the post-merge gate fails", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    addTask(board, teamId, "add b");

    let arrived = 0;
    let open: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => {
      open = resolve;
    });
    let index = 0;
    const { executor } = fakeExecutor({
      run: async (input) => {
        const name = index++ === 0 ? "a.txt" : "b.txt";
        fs.writeFileSync(path.join(input.workDir, name), `${name}\n`, "utf-8");
        arrived++;
        if (arrived === 2) open?.();
        await barrier;
      },
    });

    // Passes while one text file is present, fails once both are merged.
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-rollback", executor),
      maxParallel: 2,
      checks: [{ name: "only-one", command: 'test "$(ls *.txt 2>/dev/null | wc -l)" -lt 2' }],
    });

    assert.equal(result.merged, 1);
    assert.equal(result.blocked, 1);
    const txt = fs.readdirSync(repo).filter((name) => name.endsWith(".txt"));
    assert.equal(txt.length, 1, `project should keep one merged file, got ${txt.join(",")}`);
    assert.match(
      result.tasks.find((task) => task.status === "blocked")?.reason ?? "",
      /post-merge gate/,
    );
  });

  void it("starts a second attempt in a fresh worktree after a gate failure", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "retry me");

    let broken = true;
    const { executor } = fakeExecutor({
      run: (input) => {
        const name = broken ? "broken.txt" : "fixed.txt";
        fs.writeFileSync(path.join(input.workDir, name), "x\n", "utf-8");
      },
    });

    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-attempt1", executor),
      checks: NO_BROKEN,
    });
    assert.equal(first.review, 1);

    board.rework(taskId, "lead", "remove the broken file");
    assert.equal(board.getTask(taskId)?.attempt, 2);
    broken = false;

    const second = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-attempt2", executor),
      checks: NO_BROKEN,
    });

    assert.equal(second.merged, 1, second.tasks[0]?.reason ?? "");
    assert.equal(board.getTask(taskId)?.status, "done");
    assert.equal(git(repo, "log", "--oneline", "--all").split("\n").length >= 3, true);
  });

  void it("carries the rework note and the previous diff into the next attempt", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "fix the note");

    let first = true;
    const { executor, prompts } = fakeExecutor({
      run: (input) => {
        if (first) {
          fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8");
        } else {
          fs.writeFileSync(path.join(input.workDir, "fixed.txt"), "y\n", "utf-8");
        }
      },
    });

    const attempt1 = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-loop1", executor),
      checks: NO_BROKEN,
    });
    assert.equal(attempt1.review, 1);
    const returned = board.getTask(taskId);
    assert.equal(returned?.artifacts.some((artifact) => artifact.startsWith("deus/")), true);

    board.rework(taskId, "lead", "remove the broken file and write fixed.txt");
    first = false;

    const attempt2 = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-loop2", executor),
      checks: NO_BROKEN,
    });

    assert.equal(attempt2.merged, 1, attempt2.tasks[0]?.reason ?? "");
    assert.equal(board.getTask(taskId)?.status, "done");
    assert.equal(prompts.length, 2, "the second attempt must run an agent");
    assert.match(prompts[1], /remove the broken file and write fixed\.txt/);
    assert.match(prompts[1], /Предыдущая попытка отклонена/);
    // The previous branch carried broken.txt; its diff is shown, not re-run blindly.
    assert.match(prompts[1], /broken\.txt/);
    assert.match(prompts[1], /```diff/);
  });

  void it("clips human notes in the prompt but keeps the full event", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "long note");
    const long = "x".repeat(600);
    board.addHumanMessage(taskId, "me", long);

    const notes = humanNotes(board, taskId);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].length, 500);
    assert.ok(notes[0].endsWith("…"));
    assert.deepEqual(board.humanMessages(taskId)[0].payload, { text: long });
    board.close();
  });

  void it("puts a human note after block and retry before the goal", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "retry with a human note");

    const claim = board.claim(taskId, "lead");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-block/${taskId}`);
    board.block(taskId, "lead", "gate failed: tests are red", claim.claimToken);
    board.addMessage(taskId, "runner", "gate failed: tests are red");
    board.addHumanMessage(taskId, "me", "fix the failing test first");
    board.retry(taskId, "lead");

    const { executor, prompts } = fakeExecutor({
      run: (input) => {
        fs.writeFileSync(path.join(input.workDir, "fixed.txt"), "x\n", "utf-8");
      },
    });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-humannote", executor),
    });

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /fix the failing test first/);
    assert.doesNotMatch(prompts[0], /gate failed:/);
    assert.ok(
      prompts[0].indexOf("fix the failing test first") < prompts[0].indexOf("Цель:"),
      "the human note must come before the goal",
    );
    assert.equal(
      board.events({ taskId }).filter((event) => event.type === "task/human-message").length,
      1,
    );
    assert.equal(
      board.events({ taskId }).filter((event) => event.type === "task/message").length,
      1,
    );
    board.close();
  });

  void it("keeps rework notes ahead of human notes and skips resultSummary", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "mixed notes");

    const claim = board.claim(taskId, "lead");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-mixed/${taskId}`);
    board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "runner verdict" });
    board.rework(taskId, "lead", "lead note");
    board.addHumanMessage(taskId, "me", "human note");

    const { executor, prompts } = fakeExecutor({
      run: (input) => {
        fs.writeFileSync(path.join(input.workDir, "mixed.txt"), "x\n", "utf-8");
      },
    });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-mixednotes", executor),
    });

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    const prompt = prompts[0];
    const lead = prompt.indexOf("lead note");
    const human = prompt.indexOf("human note");
    assert.ok(lead >= 0 && human > lead, "rework notes come before human notes");
    assert.ok(human < prompt.indexOf("Цель:"));
    assert.doesNotMatch(prompt, /runner verdict/);
    board.close();
  });

  void it("blocks a task that exhausted its attempts instead of looping", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "never good enough");

    for (let round = 0; round < 3; round++) {
      const claim = board.claim(taskId, "lead");
      assert.ok(claim);
      board.start(taskId, claim.claimToken, `run-loop/${taskId}`);
      board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "again" });
      board.rework(taskId, "lead", `round ${round + 1}`);
    }
    assert.equal(board.getTask(taskId)?.attempt, 4);

    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-limit", executor),
      maxAttempts: 3,
    });

    assert.equal(result.blocked, 1);
    assert.equal(calls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /rework limit/);
  });

  void it("does not spend the rework budget on a manual retry", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "retried by hand");

    for (let round = 0; round < 2; round++) {
      const claim = board.claim(taskId, "lead");
      assert.ok(claim);
      board.start(taskId, claim.claimToken, `run-manual/${taskId}`);
      board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "again" });
      board.rework(taskId, "lead", `note ${round + 1}`);
    }
    // A manual stop and retry bumps `attempt` but is not a rework: it must not
    // push the task over the ceiling.
    board.block(taskId, "lead", "stopped by hand");
    board.retry(taskId, "lead");
    assert.equal(board.getTask(taskId)?.attempt, 4);

    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "done.txt"), "x\n", "utf-8"),
    });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-manual", executor),
      maxAttempts: 3,
    });

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    assert.equal(board.getTask(taskId)?.status, "done");
  });

  void it("reports work it could not start instead of claiming success", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = addTask(board, teamId, "first");
    const second = board.createTask({
      teamId,
      title: "second",
      goal: "g",
      actor: "lead",
      dependsOn: [first],
    }).boardTaskId;

    const { executor } = fakeExecutor({ run: () => undefined });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-waiting", executor),
      taskIds: [second],
    });

    assert.equal(result.tasks.length, 0);
    assert.equal(result.waiting, 2, "both the dependency and the waiting task remain");
    assert.equal(teamExitCode(result), 2);
  });

  void it("parks an awaiting_spec task without a session and reports exit 2", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "needs a spec");
    board.awaitSpec(taskId, "lead");

    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-awaiting", executor),
    );

    assert.equal(calls.length, 0, "a human pause must not open a session");
    assert.equal(result.awaitingSpec, 1);
    assert.equal(result.waiting, 0, "awaiting_spec is not the team queue");
    assert.equal(teamExitCode(result), 2);
    const record = loadTeamRun(repo, "run-awaiting");
    assert.equal(record?.status, "waiting");
    assert.equal(record?.summary.awaitingSpec, 1);
  });

  void it("runs ready work while an awaiting_spec task stays parked", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const paused = addTask(board, teamId, "needs a spec");
    board.awaitSpec(paused, "lead");
    const ready = addTask(board, teamId, "ready");

    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-mixed", executor),
    );

    assert.equal(calls.length, 1);
    assert.equal(result.merged, 1);
    assert.equal(result.awaitingSpec, 1);
    assert.equal(result.waiting, 0);
    assert.equal(board.getTask(paused)?.status, "awaiting_spec");
    assert.equal(board.getTask(ready)?.status, "done");
    assert.equal(teamExitCode(result), 2);
  });

  void it("warns instead of failing when --team-tasks names an awaiting_spec task", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "needs a spec");
    board.awaitSpec(taskId, "lead");

    const progress: string[] = [];
    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-taskspause", executor),
      taskIds: [taskId],
      onProgress: (line) => progress.push(line),
    });

    assert.equal(calls.length, 0);
    assert.equal(result.tasks.length, 0);
    assert.equal(result.awaitingSpec, 1);
    assert.match(progress.join("\n"), /is awaiting spec; it will not run/);
    assert.equal(teamExitCode(result), 2);
  });

  void it("keeps a resume off awaiting_spec and continues the other tasks", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const paused = addTask(board, teamId, "needs a spec");
    board.awaitSpec(paused, "lead");
    const first = fakeExecutor({ run: () => undefined });
    await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-pauseresume", first.executor),
    );

    const ready = addTask(board, teamId, "ready after resume");
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-pauseresume", executor),
      resume: true,
    });

    assert.equal(calls.length, 1);
    assert.equal(resumed.merged, 1);
    assert.equal(resumed.awaitingSpec, 1);
    assert.equal(board.getTask(paused)?.status, "awaiting_spec");
    assert.equal(board.getTask(ready)?.status, "done");
    assert.equal(loadTeamRun(repo, "run-pauseresume")?.status, "waiting");
  });

  void it("counts awaiting_spec past 1000 tasks without losing ready work", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const blocker = addTask(board, teamId, "blocker");
    board.cancel(blocker, "lead");
    for (let i = 0; i < 998; i += 1) {
      board.createTask({
        teamId,
        title: `filler ${i}`,
        goal: "g",
        actor: "lead",
        dependsOn: [blocker],
      });
    }
    const ready = addTask(board, teamId, "ready past the cap");
    const paused = addTask(board, teamId, "pause past the cap");
    board.awaitSpec(paused, "lead");

    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-awaitcap", executor),
    );

    assert.equal(calls.length, 1);
    assert.equal(result.merged, 1);
    assert.equal(result.awaitingSpec, 1);
    assert.equal(board.getTask(ready)?.status, "done");
    assert.equal(board.getTask(paused)?.status, "awaiting_spec");
  });

  void it("lets a cost cap win over an awaiting_spec pause", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const paused = addTask(board, teamId, "needs a spec");
    board.awaitSpec(paused, "lead");
    addTask(board, teamId, "runs into the cap");
    addTask(board, teamId, "skipped after the cap");
    const executor: Executor = {
      async run(input) {
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        return { ...ok(input), cost: 0.1, costKnown: true };
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-awaitcap2", executor),
      maxParallel: 1,
      maxCost: 0.1,
    });

    assert.equal(result.costCapped, true);
    assert.equal(result.awaitingSpec, 1);
    assert.equal(teamExitCode(result), 1, "a pause must not hide the cost cap");
    const record = loadTeamRun(repo, "run-awaitcap2");
    assert.equal(record?.status, "failed");
    assert.equal(record?.summary.awaitingSpec, 1);
  });

  void it("refuses closeTeam while a task awaits a spec", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "needs a spec");
    board.awaitSpec(taskId, "lead");

    assert.throws(
      () => board.closeTeam(teamId, "lead"),
      (error: unknown) =>
        error instanceof BoardError &&
        error.code === "invalid_transition" &&
        /non-terminal task/.test(error.message),
    );
  });

  void it("never runs more agents than the parallel limit", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    for (const title of ["a", "b", "c", "d"]) addTask(board, teamId, title);

    let active = 0;
    let peak = 0;
    let written = 0;
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        fs.writeFileSync(path.join(input.workDir, `f${written++}.txt`), "x\n", "utf-8");
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active--;
        return ok(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-parallel", executor),
      maxParallel: 2,
    });

    assert.equal(result.merged, 4);
    assert.equal(peak, 2);
  });

  void it("stops taking work once the run is interrupted", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = addTask(board, teamId, "first");
    const second = addTask(board, teamId, "second");
    const controller = new AbortController();
    controller.abort();
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-aborted", executor),
      signal: controller.signal,
    });

    assert.equal(result.skipped, 2);
    assert.equal(calls.length, 0);
    assert.equal(board.getTask(first)?.status, "backlog");
    assert.equal(board.getTask(second)?.status, "backlog");
  });

  void it("does not merge when aborted during the task gate", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "slow gate");
    const { executor, calls } = fakeExecutor({
      run: (input) => {
        fs.writeFileSync(path.join(input.workDir, "slow"), "1\n", "utf-8");
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
      },
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      const result = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-abortgate", executor),
        checks: [{ name: "slow", command: "if test -f slow; then sleep 5; else exit 0; fi" }],
        signal: controller.signal,
      });
      assert.equal(calls.length, 1);
      assert.equal(result.tasks[0].status, "skipped");
      assert.match(result.tasks[0].reason ?? "", /interrupted/);
      assert.equal(board.getTask(taskId)?.status, "blocked");
      assert.equal(fs.existsSync(path.join(repo, "a.txt")), false);
      assert.equal(fs.existsSync(path.join(repo, ".deus", "run.lock")), false);
    } finally {
      clearTimeout(timer);
    }
  });

  void it("does not jam on a leftover worktree after a failed start", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "detached project");
    // A detached project cannot name a base branch, so the run fails before the
    // agent starts. Without attempt+run in the worktree name the next run would
    // hit "worktree already exists" forever.
    git(repo, "checkout", "-q", "--detach");
    const { executor } = fakeExecutor({ run: () => undefined });

    const first = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-detached1", executor),
    );
    assert.equal(first.errors, 1);
    assert.equal(board.getTask(taskId)?.status, "backlog");

    const second = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-detached2", executor),
    );
    assert.equal(second.errors, 1);
    assert.match(second.tasks[0]?.reason ?? "", /git repository/);
    assert.equal(fs.readdirSync(path.join(repo, ".deus", "worktrees")).length, 0);
  });

  void it("closes a failing task through the lead and counts it once", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const fixed = addTask(board, teamId, "fixable");
    const hopeless = addTask(board, teamId, "hopeless");
    const attempts = new Map<string, number>();
    const { executor } = fakeExecutor({
      run: (input) => {
        const attempt = (attempts.get(input.step.id) ?? 0) + 1;
        attempts.set(input.step.id, attempt);
        if (input.step.id === fixed && attempt > 1) {
          fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        } else {
          fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8");
        }
      },
    });
    const { advisor, calls } = fakeAdvisor(
      new Map([
        [
          fixed,
          [{ decision: "rework", note: LEAD_NOTE, reason: "the check forbids broken.txt" }],
        ],
      ]),
    );

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-leadcycle", executor),
      checks: NO_BROKEN,
      autoLead: true,
      maxRounds: 3,
      advisor,
    });

    // One record per task, not one per attempt.
    assert.equal(result.tasks.length, 2);
    assert.equal(result.merged, 1);
    assert.equal(result.review, 1);
    assert.equal(result.waiting, 0);
    assert.equal(result.rounds, 2);
    assert.equal(teamExitCode(result), 2);
    // 3 worker sessions at 0.001 plus 2 advisor calls at 0.0001.
    assert.ok(Math.abs(result.cost - 0.0032) < 1e-9, `cost ${result.cost}`);
    assert.ok(Math.abs(result.leadCost - 0.0002) < 1e-9, `leadCost ${result.leadCost}`);
    assert.equal(result.costKnown, true);
    assert.equal(result.leadCostKnown, true);
    assert.ok(result.tasks.every((task) => task.costKnown === true));
    assert.equal(board.getTask(fixed)?.status, "done");
    assert.equal(board.getTask(hopeless)?.status, "review");
    // The failing task was tried twice; the escalated one only once.
    assert.equal(attempts.get(fixed), 2);
    assert.equal(attempts.get(hopeless), 1);
    // Each task is adjudicated once per run, even across rounds.
    assert.equal(calls.length, 2);
    assert.equal(result.tasks.find((task) => task.boardTaskId === fixed)?.lead?.decision, "rework");
    assert.equal(
      result.tasks.find((task) => task.boardTaskId === hopeless)?.lead?.decision,
      "escalate",
    );
    assert.match(
      board
        .events({ taskId: hopeless, limit: 50 })
        .map((event) => (event.payload as { text?: string }).text ?? "")
        .join("\n"),
      /auto-lead: escalated/,
    );
  });

  void it("does not call the lead when the run has a single round", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "one shot");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8"),
    });
    let advised = 0;

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-singleround", executor),
      checks: NO_BROKEN,
      autoLead: true,
      maxRounds: 1,
      advisor: async () => {
        advised += 1;
        return { decision: { decision: "escalate", reason: "should not be asked" } };
      },
    });

    assert.equal(advised, 0, "a single round has nothing to correct");
    assert.equal(result.rounds, 1);
    assert.equal(result.review, 1);
  });

  void it("starts no team work for maxCost 0", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "expensive");
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8"),
    });
    const { advisor, calls: advisorCalls } = fakeAdvisor(new Map());

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-cost", executor),
        checks: NO_BROKEN,
        autoLead: true,
        maxRounds: 3,
        maxCost: 0,
        advisor,
      }),
      (error: unknown) => {
        assert.ok(error instanceof TeamError);
        assert.match(error.message, /--max-cost 0 starts no work/);
        return true;
      },
    );
    assert.deepEqual(calls, []);
    assert.equal(advisorCalls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "backlog");
  });

  void it("hands the task to a human when the rework budget is spent", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "always red");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8"),
    });
    const { advisor, calls } = fakeAdvisor(
      new Map([[taskId, [
        { decision: "rework", note: LEAD_NOTE, reason: "first" },
        { decision: "rework", note: "another concrete instruction for the agent", reason: "second" },
      ]]]),
    );

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-budget", executor),
      checks: NO_BROKEN,
      autoLead: true,
      maxAttempts: 2,
      maxRounds: 3,
      advisor,
    });

    // The second decision can only be an escalate, so it is taken without a
    // paid advisor call.
    assert.equal(calls.length, 1);
    assert.equal(result.tasks[0].lead?.decision, "escalate");
    assert.match(result.tasks[0].lead?.reason ?? "", /budget is spent/);
    // The runner's own block never fires: the lead stops one step earlier.
    assert.equal(board.getTask(taskId)?.status, "review");
    assert.doesNotMatch(board.getTask(taskId)?.blockedReason ?? "", /rework limit/);
  });

  void it("does not return a task with a note the lead already tried", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "stuck");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8"),
    });
    const same = { decision: "rework", note: LEAD_NOTE, reason: "same advice" } as LeadDecision;
    const { advisor, calls } = fakeAdvisor(new Map());

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-stuck", executor),
      checks: NO_BROKEN,
      autoLead: true,
      maxAttempts: 5,
      maxRounds: 4,
      advisor: async (evidence, runId, index) => {
        calls.push(evidence);
        return { decision: { ...same }, cost: 0.0001 };
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(result.tasks[0].lead?.decision, "escalate");
    assert.match(result.tasks[0].lead?.reason ?? "", /repeated an earlier note/);
  });

  void it("heals a merge conflict by starting the next attempt from the merged HEAD", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = addTask(board, teamId, "first");
    const second = addTask(board, teamId, "second");

    // Both agents finish before either merge, otherwise the second worktree is
    // simply cut after the first merge and the conflict never happens.
    let arrived = 0;
    let open: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { executor } = fakeExecutor({
      run: async (input) => {
        fs.writeFileSync(
          path.join(input.workDir, "readme.md"),
          input.step.id === first ? "one\n" : "two\n",
          "utf-8",
        );
        arrived += 1;
        if (arrived === 2) open?.();
        if (arrived <= 2) await barrier;
      },
    });
    const { advisor, calls } = fakeAdvisor(
      new Map([
        [first, [{ decision: "rework", note: LEAD_NOTE, reason: "try again" }]],
        [second, [{ decision: "rework", note: LEAD_NOTE, reason: "try again" }]],
      ]),
    );

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-conflictlead", executor),
      autoLead: true,
      maxRounds: 3,
      maxParallel: 2,
      advisor,
    });

    // Round 1: both run, the second merge conflicts. Round 2: the returned task
    // is cut from the HEAD that already holds the first one, so it merges.
    assert.equal(result.merged, 2);
    assert.equal(result.review, 0);
    assert.equal(result.rounds, 2);
    assert.equal(calls.length, 1, "only the conflicting task is adjudicated");
    assert.equal(calls[0].merge, "conflict");
    assert.equal(result.tasks.filter((task) => task.lead?.decision === "rework").length, 1);
  });

  void it("runs a dependent task in the same run once its dependency merges", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = addTask(board, teamId, "first");
    const second = board.createTask({
      teamId,
      title: "second",
      goal: "g",
      actor: "lead",
      dependsOn: [first],
    }).boardTaskId;
    const { executor } = fakeExecutor({
      run: (input) =>
        fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "x\n", "utf-8"),
    });
    const { advisor, calls } = fakeAdvisor(new Map());

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-chain", executor),
      autoLead: true,
      maxRounds: 3,
      advisor,
    });

    assert.equal(result.merged, 2);
    assert.equal(result.rounds, 2);
    assert.equal(result.waiting, 0);
    assert.equal(calls.length, 0, "no failure, so the lead is never asked");
    assert.equal(board.getTask(second)?.status, "done");
  });

  void it("escalates instead of looping when an advisor returns no note", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "no note");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "broken.txt"), "x\n", "utf-8"),
    });
    let asked = 0;

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-nonote", executor),
      checks: NO_BROKEN,
      autoLead: true,
      maxRounds: 4,
      advisor: async () => {
        asked += 1;
        return { decision: { decision: "rework" } as LeadDecision, cost: 0 };
      },
    });

    assert.equal(asked, 1);
    assert.equal(result.tasks[0].lead?.decision, "escalate");
    assert.match(result.tasks[0].lead?.reason ?? "", /without a usable note/);
    assert.equal(board.getTask(taskId)?.status, "review");
  });

  void it("does not retry an infrastructure failure round after round", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "detached");
    git(repo, "checkout", "-q", "--detach");
    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const { advisor, calls: advised } = fakeAdvisor(new Map());

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-norespin", executor),
      autoLead: true,
      maxRounds: 5,
      advisor,
    });

    // Nothing merged, nothing was returned: another round would repeat the
    // same broken start.
    assert.equal(result.rounds, 1);
    assert.equal(calls.length, 0);
    assert.equal(advised.length, 0);
    assert.equal(result.errors, 1);
  });

  void it("leaves worktrees of other runs alone", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "own tree");
    const foreign = path.join(repo, ".deus", "worktrees", "run-other");
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, "notes.txt"), "someone else\n", "utf-8");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "mine.txt"), "x\n", "utf-8"),
    });

    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-own", executor),
    );

    assert.equal(result.merged, 1);
    assert.ok(fs.existsSync(foreign), "a foreign worktree must survive the sweep");
  });

  void it("keeps a tree across runs when asked", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "keep me");
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "kept.txt"), "x\n", "utf-8"),
    });

    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-keep1", executor),
      keepWorktrees: true,
    });
    const kept = first.tasks[0].workDir;
    assert.ok(kept && fs.existsSync(kept));

    addTask(board, teamId, "second");
    await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-keep2", executor));

    assert.ok(fs.existsSync(kept), "the kept tree must survive the next run");
    assert.equal(calls.length, 2);
  });

  void it("does not roll the merge back when HEAD moved after it", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "moves head");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    // Passes before the merge, then fails after it and moves the project HEAD,
    // so the rollback would throw away a commit that is not ours.
    const command =
      `if git -C "${repo}" log -1 --format=%s | grep -q '^Merge deus'; then ` +
      `git -C "${repo}" commit --allow-empty -qm moved-by-check; exit 1; fi; exit 0`;

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-moved", executor),
      checks: [{ name: "moved", command }],
    });

    assert.equal(result.blocked, 1, result.tasks[0]?.reason ?? "");
    assert.match(result.tasks[0].reason ?? "", /HEAD moved after the merge/);
    assert.equal(git(repo, "log", "-1", "--format=%s"), "moved-by-check");
    assert.equal(board.getTask(taskId)?.status, "blocked");
  });

  void it("recovers a task left running by a dead run", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "orphan");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-dead/${taskId}`);
    // A lock whose owner is dead is the evidence that a run died here.
    const child = spawnSync(process.execPath, ["-e", ""]);
    fs.writeFileSync(
      path.join(repo, ".deus", "run.lock"),
      `${JSON.stringify({ pid: child.pid, runId: "run-dead", kind: "team" })}\n`,
      "utf-8",
    );
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-recover", executor),
    );

    assert.equal(calls.length, 0, "a dead run must not be continued blindly");
    assert.equal(board.getTask(taskId)?.status, "blocked");
    const reason = board.getTask(taskId)?.blockedReason ?? "";
    assert.match(reason, /previous run run-dead did not finish/);
    assert.match(reason, /git log --grep run-dead/);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "crashed-run.json")), false);
    assert.equal(result.blocked, 1);
    assert.equal(result.tasks.length, 1);
    assert.equal(teamExitCode(result), 2);
  });

  void it("does not touch a task a human started by hand", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "manual");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, "run-manual/step");
    // No lock: no run died, so `running` belongs to someone alive.
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-manual", executor));

    assert.equal(calls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "running");
  });

  void it("is blocked by a live pipeline lock", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const { executor } = fakeExecutor({ run: () => undefined });
    fs.writeFileSync(
      path.join(repo, ".deus", "run.lock"),
      `${JSON.stringify({ pid: process.pid, runId: "run-pipe", kind: "pipeline" })}\n`,
      "utf-8",
    );

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-team", executor)),
      (error: unknown) => error instanceof RunBusyError && /pipeline/.test(error.message),
    );
  });

  void it("releases the lock after success and after an interrupt", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "one");
    const { executor } = fakeExecutor({ run: () => undefined });
    await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-rel1", executor));
    assert.equal(fs.existsSync(path.join(repo, ".deus", "run.lock")), false);

    addTask(board, teamId, "two");
    const controller = new AbortController();
    controller.abort();
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-rel2", executor),
      signal: controller.signal,
    });
    assert.equal(fs.existsSync(path.join(repo, ".deus", "run.lock")), false);
  });

  void it("rolls the merge back without touching an unrelated local edit", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "dirty during post-gate");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    // Fails the post-merge gate and edits a tracked file the merge did not
    // touch: `reset --keep` rolls back and keeps the edit.
    const command =
      `if git -C "${repo}" log -1 --format=%s | grep -q '^Merge deus'; then ` +
      `echo human-edit >> "${repo}/readme.md"; exit 1; fi; exit 0`;

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-dirtyguard", executor),
      checks: [{ name: "guard", command }],
    });

    assert.equal(result.blocked, 1, result.tasks[0]?.reason ?? "");
    assert.match(result.tasks[0].reason ?? "", /merge rolled back/);
    assert.match(fs.readFileSync(path.join(repo, "readme.md"), "utf-8"), /human-edit/);
    assert.equal(fs.existsSync(path.join(repo, "a.txt")), false);
    assert.equal(board.getTask(taskId)?.status, "blocked");
  });

  void it("refuses the rollback when a local edit would be destroyed", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "edited merge result");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    // The human edits the very file the merge added; removing it would lose
    // that edit, so --keep aborts and the task reports it.
    const command =
      `if git -C "${repo}" log -1 --format=%s | grep -q '^Merge deus'; then ` +
      `echo human-edit >> "${repo}/a.txt"; exit 1; fi; exit 0`;

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-keepguard", executor),
      checks: [{ name: "guard", command }],
    });

    assert.equal(result.blocked, 1, result.tasks[0]?.reason ?? "");
    assert.match(result.tasks[0].reason ?? "", /rollback failed/);
    assert.match(fs.readFileSync(path.join(repo, "a.txt"), "utf-8"), /human-edit/);
  });

  void it("does not accept when HEAD no longer contains the merge", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "reset during post-gate");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    // Post-gate passes, but the project is rolled back before `accept`.
    const command =
      `if git -C "${repo}" log -1 --format=%s | grep -q '^Merge deus'; then ` +
      `git -C "${repo}" reset --hard HEAD~1 >/dev/null; fi; exit 0`;

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-acceptguard", executor),
      checks: [{ name: "guard", command }],
    });

    assert.equal(result.blocked, 1, result.tasks[0]?.reason ?? "");
    assert.match(result.tasks[0].reason ?? "", /no longer contains the merge/);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.equal(fs.existsSync(path.join(repo, "a.txt")), false);
  });

  void it("warns about runner debris when the lock was removed by hand", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "left behind");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-dead/${taskId}`);
    const progress: string[] = [];
    const { executor } = fakeExecutor({ run: () => undefined });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-warn", executor),
      onProgress: (line) => progress.push(line),
    });

    // No stale lock: a run may not have died, so nothing is blocked.
    assert.equal(board.getTask(taskId)?.status, "running");
    assert.equal(result.tasks.length, 0);
    assert.match(progress.join("\n"), /is still running from run-dead/);
    assert.match(progress.join("\n"), /--board-task block --board-id/);
  });

  void it("leaves a hand-started task alone even after a stale lock", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "manual ref");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, "run-manual/step");
    const child = spawnSync(process.execPath, ["-e", ""]);
    fs.writeFileSync(
      path.join(repo, ".deus", "run.lock"),
      `${JSON.stringify({ pid: child.pid, runId: "run-dead", kind: "team" })}\n`,
      "utf-8",
    );
    const { executor } = fakeExecutor({ run: () => undefined });

    await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-manual2", executor));

    assert.equal(board.getTask(taskId)?.status, "running");
  });

  void it("recovers a task using a crash note left by another run", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "noted crash");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-old/${taskId}`);
    // No lock here: another run took the lock, found the crash and left a note.
    fs.writeFileSync(
      path.join(repo, ".deus", "crashed-run.json"),
      `${JSON.stringify({ pid: 1, runId: "run-old", kind: "team" })}\n`,
      "utf-8",
    );
    const { executor } = fakeExecutor({ run: () => undefined });

    await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-noted", executor));

    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /previous run run-old/);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "crashed-run.json")), false);
  });

  void it("recovers a stuck task of another team", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const other = board.createTeam({ name: "other", goal: "g", leadAgent: "otherlead" });
    const taskId = board.createTask({
      teamId: other.teamId,
      title: "stuck elsewhere",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    const claim = board.claim(taskId, "otherlead");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-other/${taskId}`);
    fs.writeFileSync(
      path.join(repo, ".deus", "crashed-run.json"),
      `${JSON.stringify({ pid: 1, runId: "run-other", kind: "team" })}\n`,
      "utf-8",
    );
    const { executor } = fakeExecutor({ run: () => undefined });

    // A run of a different team notices it first: the note is project-wide.
    await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-cross", executor));

    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /previous run run-other/);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "crashed-run.json")), false);
  });

  void it("refuses to start on a dirty project", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    fs.writeFileSync(path.join(repo, "readme.md"), "dirty\n", "utf-8");
    const { executor } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-dirty", executor)),
      (error: unknown) => error instanceof TeamError && error.code === "dirty_worktree",
    );
  });

  void it("refuses to run without checks", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const { executor } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-nochecks", executor),
        checks: [],
      }),
      (error: unknown) => error instanceof TeamError && error.code === "no_checks",
    );
  });

  void it("rejects a run id that would not name a run directory", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const { executor } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "team-1", executor),
      }),
      (error: unknown) => error instanceof TeamError && error.code === "invalid_input",
    );
  });

  void it("refuses a second run while the lock is held", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const { executor } = fakeExecutor({ run: () => undefined });
    fs.writeFileSync(
      path.join(repo, ".deus", "run.lock"),
      `${JSON.stringify({ pid: process.pid, runId: "run-other", kind: "team" })}\n`,
      "utf-8",
    );

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-locked", executor)),
      (error: unknown) => error instanceof RunBusyError && error.code === "run_busy",
    );
  });
});

void describe("team task agent and model", () => {
  const RUN_MODEL = "opencode-go/deepseek-v4.1-flash";
  const AGENT_MODEL = "opencode-go/deepseek-v4.1-flash#max";
  const TASK_MODEL = "opencode-go/hy4-flash-free#high";

  void it("orders task model below an explicit run model and above the agent model", () => {
    const agents = [{ id: "fixer", model: AGENT_MODEL }];
    const task = { model: TASK_MODEL };
    const base = { task, agent: "fixer", runModel: RUN_MODEL, agents };

    assert.equal(resolveTaskModel({ ...base, modelExplicit: true }), RUN_MODEL);
    assert.equal(resolveTaskModel(base), TASK_MODEL);
    assert.equal(resolveTaskModel({ ...base, task: {} }), AGENT_MODEL);
    assert.equal(resolveTaskModel({ ...base, task: {}, agents: [] }), RUN_MODEL);
  });

  void it("treats a claim holder in assignee as bookkeeping, not as a role", () => {
    const known = new Set(["build", "fixer"]);

    assert.equal(
      resolveTaskAgent({ task: { boardTaskId: "bt-1", assignee: "fixer" }, fallback: "build", actor: "main", known }),
      "fixer",
    );
    assert.equal(
      resolveTaskAgent({ task: { boardTaskId: "bt-2", assignee: "main" }, fallback: "build", actor: "main", known }),
      "build",
    );
    assert.throws(
      () =>
        resolveTaskAgent({
          task: { boardTaskId: "bt-3", assignee: "ghost" },
          fallback: "build",
          actor: "main",
          known,
        }),
      (error: unknown) => error instanceof TeamError && error.code === "unknown_agent",
    );
  });

  void it("runs the session with the task assignee, task model and team policy", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = board.createTask({
      teamId,
      title: "assigned work",
      goal: "write one file",
      actor: "lead",
      assignee: "fixer",
      model: TASK_MODEL,
    }).boardTaskId;
    fs.mkdirSync(path.join(repo, "services", "api"), { recursive: true });
    fs.writeFileSync(path.join(repo, "services", "api", ".keep"), "", "utf-8");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "api workspace");

    const creates: Array<{
      agent: string;
      model: unknown;
      permissions: unknown[];
      directory: string;
    }> = [];
    const replies: Array<{ decision: string }> = [];
    let gets = 0;
    const client = {
      session: {
        create: async (input: {
          agent: string;
          model: unknown;
          location: { directory: string };
          permissions: unknown[];
        }) => {
          creates.push({
            agent: input.agent,
            model: input.model,
            permissions: input.permissions,
            directory: input.location.directory,
          });
          fs.writeFileSync(path.join(input.location.directory, "feature.txt"), "x\n", "utf-8");
          return { id: "ses-team" };
        },
        prompt: async () => undefined,
        get: async () => {
          gets += 1;
          return gets === 1
            ? { id: "ses-team" }
            : { id: "ses-team", outcome: "stop", cost: 0 };
        },
        interrupt: async () => ({ interrupted: true }),
        remove: async () => undefined,
      },
      permission: {
        list: async () => [
          { id: "per-1", action: "shell", resources: ["git push origin main"] },
        ],
        reply: async (input: { decision: string }) => {
          replies.push(input);
        },
      },
      message: {
        list: async () => ({
          data: [
            {
              id: "msg-1",
              type: "assistant",
              finish: "stop",
              content: [{ type: "text", text: "done" }],
            },
          ],
        }),
      },
    } as unknown as OpenCodeClient;

    const policy = { defaultDecision: "deny" as const, rules: [] };
    const result = await runCodingTeam(client, board, {
      projectDir: repo,
      teamId,
      runId: "run-assigned",
      model: RUN_MODEL,
      checks: ALWAYS_OK,
      timeoutMs: 5_000,
      agents: [{ id: "fixer" }],
      policy,
      policies: agentPolicies({
        workspaceFor: (agent) =>
          agent === "fixer" ? { kind: "path", path: "services/api" } : undefined,
      }),
    });

    assert.equal(result.merged, 1);
    assert.equal(result.tasks[0].agent, "fixer");
    assert.equal(result.tasks[0].model, TASK_MODEL);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].agent, "fixer");
    // The session runs inside the agent's workspace, not at the worktree root.
    assert.ok(
      creates[0].directory.endsWith(path.join("services", "api")),
      `unexpected session directory: ${creates[0].directory}`,
    );
    assert.deepEqual(creates[0].model, {
      providerID: "opencode-go",
      id: "hy4-flash-free",
      variant: "high",
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].decision, "reject", "the custom policy must answer the permission");
    assert.equal(board.getTask(taskId)?.status, "done");
  });

  void it("keeps the --agent and run model fallback for an unassigned task", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "unassigned");
    const calls: Array<{ agent: string; model?: string }> = [];
    const executor: Executor = {
      async run(input) {
        calls.push({ agent: input.step.agent, model: input.step.model });
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        return ok(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-fallback", executor),
      agents: [{ id: "build" }],
    });

    assert.equal(result.merged, 1);
    assert.deepEqual(calls, [{ agent: "build", model: RUN_MODEL }]);
  });

  void it("uses the agent's live model when the task has no override", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    board.createTask({
      teamId,
      title: "agent model",
      goal: "g",
      actor: "lead",
      assignee: "fixer",
    });
    const calls: string[] = [];
    const executor: Executor = {
      async run(input) {
        calls.push(input.step.model ?? "missing");
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        return ok(input);
      },
    };

    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentmodel", executor),
      agents: [{ id: "fixer", model: AGENT_MODEL }],
    });

    assert.deepEqual(calls, [AGENT_MODEL]);
  });

  void it("rejects an unknown assignee before any claim or session", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = board.createTask({
      teamId,
      title: "ghost work",
      goal: "g",
      actor: "lead",
      assignee: "ghost",
    }).boardTaskId;
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-ghost", executor),
        agents: [{ id: "build" }],
      }),
      (error: unknown) => error instanceof TeamError && error.code === "unknown_agent",
    );
    assert.equal(calls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "backlog");
  });

  void it("rejects a stored model reference that is not valid", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "broken model");
    const db = new Database(path.join(repo, ".deus", "board.db"));
    db.prepare(`UPDATE board_tasks SET model = ? WHERE board_task_id = ?`).run(
      "not a model",
      taskId,
    );
    db.close();
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-badmodel", executor),
        agents: [{ id: "build" }],
      }),
      (error: unknown) => error instanceof TeamError && error.code === "invalid_input",
    );
    assert.equal(calls.length, 0);
  });

  void it("checks the effective task model against the cost cap before work", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    board.createTask({
      teamId,
      title: "unknown price",
      goal: "g",
      actor: "lead",
      model: "acme/secret-model#high",
    });
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-modelcap", executor),
        agents: [{ id: "build" }],
        maxCost: 0.1,
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /cost is unknown for model acme\/secret-model#high/.test(error.message),
    );
    assert.equal(calls.length, 0);
  });
});

function emptyRecord(runId: string, teamId: string): TeamRunRecord {
  const now = new Date().toISOString();
  return {
    version: 1,
    kind: "team",
    runId,
    teamId,
    model: "opencode-go/deepseek-v4.1-flash",
    checks: ALWAYS_OK,
    createdAt: now,
    updatedAt: now,
    status: "running",
    tasks: [],
    summary: {
      merged: 0,
      review: 0,
      blocked: 0,
      errors: 0,
      skipped: 0,
      waiting: 0,
      rounds: 0,
      cost: 0,
      costKnown: true,
      leadCost: 0,
      leadCostKnown: true,
      costCapped: false,
    },
  };
}

void describe("team agent workspace", () => {
  void it("blocks a task whose agent is read-only before any session", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = board.createTask({
      teamId,
      title: "read only",
      goal: "this agent must not write",
      actor: "lead",
      assignee: "reader",
    }).boardTaskId;

    // No executor: the runner's own SessionExecutor must refuse the session
    // before it touches the client, so an empty client is enough.
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      projectDir: repo,
      teamId,
      runId: "run-readonly",
      model: "opencode-go/deepseek-v4.1-flash",
      checks: ALWAYS_OK,
      timeoutMs: 5_000,
      policies: agentPolicies({
        workspaceFor: (agent) => (agent === "reader" ? { kind: "read-only" } : undefined),
      }),
    });

    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].status, "blocked");
    assert.match(
      result.tasks[0].reason ?? "",
      /reader: workspace is read-only, but step bt-.* requires write access/,
    );
    assert.equal(result.tasks[0].sessionID, undefined);
    assert.equal(result.cost, 0, "a pre-session failure must cost nothing");
    assert.equal(result.costKnown, true);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.deepEqual(
      loadTeamRun(repo, "run-readonly")?.agentUsage,
      {},
      "a refused session must not count toward maxSteps",
    );
  });
});

void describe("team agent budgets", () => {
  function assignedTask(board: Board, teamId: string, title: string, assignee = "capped"): string {
    return board.createTask({
      teamId,
      title,
      goal: `goal for ${title}`,
      actor: "lead",
      assignee,
    }).boardTaskId;
  }

  void it("blocks the next task when its agent budget is spent", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = assignedTask(board, teamId, "first");
    const second = assignedTask(board, teamId, "second");
    const executor: Executor = {
      async run(input) {
        fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "x\n", "utf-8");
        return { ...ok(input), cost: 0.2, costKnown: true };
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentcap", executor),
      maxParallel: 1,
      policies: agentPolicies({
        budgetFor: (agent) => (agent === "capped" ? { maxCost: 0.1 } : undefined),
      }),
    });

    assert.equal(result.merged, 1);
    assert.equal(result.blocked, 1);
    const blocked = result.tasks.find((task) => task.status === "blocked");
    assert.match(blocked?.reason ?? "", /agent budget reached before bt-.* capped ~\$0\.2000 >= \$0\.1000/);
    assert.equal(board.getTask(second)?.status, "blocked");
    assert.equal(board.getTask(first)?.status, "done");
    assert.deepEqual(loadTeamRun(repo, "run-agentcap")?.agentUsage?.capped, {
      cost: 0.2,
      costKnown: true,
      sessions: 1,
    });
  });

  void it("counts agent sessions toward maxSteps", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    assignedTask(board, teamId, "first");
    assignedTask(board, teamId, "second");
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "x\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentsteps", executor),
      maxParallel: 1,
      policies: agentPolicies({
        budgetFor: (agent) => (agent === "capped" ? { maxSteps: 1 } : undefined),
      }),
    });

    assert.equal(calls.length, 1);
    assert.equal(result.blocked, 1);
    assert.match(
      result.tasks.find((task) => task.status === "blocked")?.reason ?? "",
      /agent step limit reached before bt-.* capped 1 >= 1/,
    );
  });

  void it("blocks when the agent spend is unknown", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    assignedTask(board, teamId, "first");
    assignedTask(board, teamId, "second");
    const executor: Executor = {
      async run(input) {
        fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "x\n", "utf-8");
        return { ...ok(input), cost: undefined, costKnown: false };
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentunknown", executor),
      maxParallel: 1,
      policies: agentPolicies({
        budgetFor: (agent) => (agent === "capped" ? { maxCost: 1 } : undefined),
      }),
    });

    assert.equal(result.blocked, 1);
    assert.match(
      result.tasks.find((task) => task.status === "blocked")?.reason ?? "",
      /agent cost is unknown for capped before bt-/,
    );
    assert.equal(loadTeamRun(repo, "run-agentunknown")?.agentUsage?.capped?.costKnown, false);
  });

  void it("continues agent usage across a resume", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = assignedTask(board, teamId, "first");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "x\n", "utf-8"),
    });
    const policies = agentPolicies({
      budgetFor: (agent) => (agent === "capped" ? { maxSteps: 1 } : undefined),
    });

    const initial = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentresume", executor),
      policies,
    });
    assert.equal(initial.merged, 1);
    assert.equal(board.getTask(first)?.status, "done");

    const second = assignedTask(board, teamId, "second");
    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentresume", executor),
      resume: true,
      policies,
    });

    assert.equal(resumed.blocked, 1);
    assert.equal(board.getTask(second)?.status, "blocked");
    assert.match(
      resumed.tasks.find((task) => task.status === "blocked")?.reason ?? "",
      /agent step limit reached before bt-.* capped 1 >= 1/,
    );
  });

  void it("warns when a legacy checkpoint cannot report agent usage", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = assignedTask(board, teamId, "legacy");
    const { executor } = fakeExecutor({ run: () => undefined });
    writeTeamRecord(repo, {
      version: 1,
      kind: "team",
      runId: "run-agentlegacy",
      teamId,
      model: "opencode-go/deepseek-v4.1-flash",
      checks: ALWAYS_OK,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "succeeded",
      tasks: [
        {
          boardTaskId: taskId,
          title: "legacy",
          status: "merged",
          agent: "capped",
        },
      ],
      summary: {
        merged: 1,
        review: 0,
        blocked: 0,
        errors: 0,
        skipped: 0,
        waiting: 0,
        rounds: 1,
        cost: 0.5,
        costKnown: true,
        leadCost: 0,
        leadCostKnown: true,
        costCapped: false,
      },
    });
    const progress: string[] = [];

    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentlegacy", executor),
      resume: true,
      policies: agentPolicies({
        budgetFor: (agent) => (agent === "capped" ? { maxSteps: 5 } : undefined),
      }),
      onProgress: (line) => progress.push(line),
    });

    assert.match(progress.join("\n"), /no agent usage; agent budgets start from zero/);
  });
});

void describe("team resume", () => {
  void it("keeps the accumulated cost cap across a resume", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "after cap");
    seedTeamRun(repo, teamId, "run-costresume", { cost: 0.2 });
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-costresume", executor),
      resume: true,
      maxCost: 0.2,
    });

    assert.equal(calls.length, 0, "cap already reached; no session may start");
    assert.equal(result.cost, 0.2);
    assert.equal(result.costCapped, true);
    assert.match(
      result.tasks.find((task) => task.boardTaskId === taskId)?.reason ?? "",
      /cost cap reached/,
    );
    assert.equal(loadTeamRun(repo, "run-costresume")?.summary.cost, 0.2);
  });

  void it("refuses new work when the resumed cost is unknown", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "unknown prior");
    // A session unknown is carried by `agentUsage`, not the legacy summary bit:
    // C4 recomputes the card part and ANDs non-card knownness separately.
    seedTeamRun(
      repo,
      teamId,
      "run-costunknownresume",
      { cost: 0.1, costKnown: false },
      { build: { cost: 0.1, costKnown: false, sessions: 1 } },
    );
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-costunknownresume", executor),
      resume: true,
      maxCost: 0.2,
    });

    assert.equal(calls.length, 0);
    assert.equal(result.costKnown, false);
    assert.equal(result.costCapped, true);
    assert.match(result.tasks[0]?.reason ?? "", /cost is unknown/);
  });

  void it("does not double count the resumed cost", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "first");
    seedTeamRun(repo, teamId, "run-costsum", { cost: 0.1 });
    const { executor } = fakeExecutor({
      run: (input) =>
        fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "a\n", "utf-8"),
    });

    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-costsum", executor),
      resume: true,
    });
    assert.ok(Math.abs(first.cost - 0.101) < 1e-9);
    assert.ok(Math.abs((loadTeamRun(repo, "run-costsum")?.summary.cost ?? 0) - 0.101) < 1e-9);

    addTask(board, teamId, "second");
    const second = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-costsum", executor),
      resume: true,
    });
    assert.ok(Math.abs(second.cost - 0.102) < 1e-9);
    assert.ok(Math.abs((loadTeamRun(repo, "run-costsum")?.summary.cost ?? 0) - 0.102) < 1e-9);
  });

  void it("rejects a checkpoint with malformed cost totals", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "bad summary");
    seedTeamRun(repo, teamId, "run-badcost", {
      cost: Number.NaN,
    });
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      () =>
        runCodingTeam({} as OpenCodeClient, board, {
          ...teamOptions(repo, teamId, "run-badcost", executor),
          resume: true,
          maxCost: 0.2,
        }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_checkpoint" &&
        /summary\.cost/.test(error.message),
    );
    assert.equal(calls.length, 0);
  });

  void it("reads an old checkpoint without awaitingSpec as zero", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "old checkpoint");
    seedTeamRun(repo, teamId, "run-oldawait");

    const record = loadTeamRun(repo, "run-oldawait");
    assert.ok(record);
    assert.equal(record?.summary.awaitingSpec ?? 0, 0);
  });

  void it("reads a legacy checkpoint without appliedUsageKeys as an empty set", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "legacy applied");
    seedTeamRun(repo, teamId, "run-legacyapplied");

    const record = loadTeamRun(repo, "run-legacyapplied");
    assert.ok(record);
    assert.equal(record?.summary.appliedUsageKeys, undefined);
  });

  void it("accepts a legacy checkpoint without a finalGate marker", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "legacy final gate");
    seedTeamRun(repo, teamId, "run-legacyfg");

    const record = loadTeamRun(repo, "run-legacyfg");
    assert.ok(record);
    assert.equal(record?.finalGate, undefined);
  });

  void it("refuses a checkpoint with a malformed finalGate marker", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "bad final gate");

    const withMarker = (runId: string, finalGate: unknown): void => {
      seedTeamRun(repo, teamId, runId);
      const file = teamRecordFile(repo, runId);
      const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
      raw.finalGate = finalGate;
      fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");
    };

    withMarker("run-fgbadstatus", { status: "ok" });
    assert.throws(() => loadTeamRun(repo, "run-fgbadstatus"), /finalGate\.status/);

    withMarker("run-fgpassed", { status: "passed" });
    assert.throws(() => loadTeamRun(repo, "run-fgpassed"), /finalGate\.baselineHead/);
  });

  void it("keeps the failed marker across a skipped verdict and replaces it on pass or fail", () => {
    const failed: FinalGateVerdict = {
      status: "failed",
      baselineHead: "abc123",
      head: "def456",
      error: "boom",
      failedChecks: ["test"],
    };
    const passed: FinalGateVerdict = { status: "passed", baselineHead: "abc123", head: "def456" };
    const skipped: FinalGateVerdict = { status: "skipped", reason: "head unchanged" };

    assert.equal(nextFinalGate(failed, skipped), failed);
    assert.equal(nextFinalGate(failed, undefined), failed);
    assert.equal(nextFinalGate(failed, passed), passed);
    assert.equal(nextFinalGate(failed, { ...failed, head: "aaa111" })?.status, "failed");
    assert.equal(nextFinalGate(undefined, skipped), skipped);
    assert.equal(nextFinalGate(undefined, undefined), undefined);
  });

  void it("detects a HEAD moved during the final gate", () => {
    assert.equal(headMovedDuringGate("abc123", undefined), false);
    assert.equal(headMovedDuringGate("abc123", "abc123"), false);
    assert.equal(headMovedDuringGate("abc123", "def456"), true);
  });

  // Runs `fn` once, when the first task reports merged: progress after a
  // merge is the seam where the outside world (or an abort) can intervene
  // before the run's exit gate.
  const onMergedOnce = (fn: () => void): ((line: string) => void) => {
    let done = false;
    return (line: string) => {
      if (!done && line.endsWith(": merged")) {
        done = true;
        fn();
      }
    };
  };

  const breakReadme = (repo: string): string => {
    git(repo, "rm", "-q", "readme.md");
    git(repo, "commit", "-qm", "external break");
    return git(repo, "rev-parse", "HEAD");
  };

  void it("runs the final gate on a changed HEAD", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "final one");
    addTask(board, teamId, "final two");
    const before = git(repo, "rev-parse", "HEAD");
    let index = 0;
    const { executor } = fakeExecutor({
      run: (input) => {
        const name = index++ === 0 ? "a.txt" : "b.txt";
        fs.writeFileSync(path.join(input.workDir, name), `${name}\n`, "utf-8");
      },
    });

    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-finalpass", executor),
    );

    assert.equal(result.merged, 2);
    assert.equal(result.finalGate?.status, "passed");
    if (result.finalGate?.status !== "passed") return;
    assert.equal(result.finalGate.baselineHead, before);
    assert.equal(result.finalGate.head, git(repo, "rev-parse", "HEAD"));
    assert.notEqual(result.finalGate.head, before);
    assert.equal("failedChecks" in result.finalGate, false);
    assert.equal("error" in result.finalGate, false);
    assert.equal(teamExitCode(result), 0);
  });

  void it("fails the final gate without moving HEAD", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const before = git(repo, "rev-parse", "HEAD");
    let externalHead = "";
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-finalfail", executor),
      onProgress: onMergedOnce(() => {
        externalHead = breakReadme(repo);
      }),
    });

    assert.equal(result.merged, 1);
    assert.equal(result.finalGate?.status, "failed");
    if (result.finalGate?.status !== "failed") return;
    assert.equal(result.finalGate.baselineHead, before);
    assert.equal(result.finalGate.head, externalHead);
    assert.match(result.finalGate.error, /readme/);
    assert.deepEqual(result.finalGate.failedChecks, ["readme"]);
    assert.equal(git(repo, "rev-parse", "HEAD"), externalHead, "the final gate must not roll back");
    assert.equal(teamExitCode(result), 1);
  });

  void it("skips the final gate when HEAD did not move", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const log = `${repo}.gate.log`;
    process.env.DEUS_GATE_LOG = log;
    let result;
    try {
      const { executor } = fakeExecutor({ run: () => undefined });
      result = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-finalskip", executor),
        checks: [{ name: "count", command: 'printf "x\\n" >> "$DEUS_GATE_LOG"' }],
      });
    } finally {
      delete process.env.DEUS_GATE_LOG;
    }

    assert.equal(result.finalGate?.status, "skipped");
    if (result.finalGate?.status !== "skipped") return;
    assert.equal(result.finalGate.reason, "head unchanged");
    const lines = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean);
    assert.equal(lines.length, 1, "only the baseline gate may run");
    assert.equal(teamExitCode(result), 0);
  });

  void it("masks a final gate failure the baseline already had", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-finalmasked", executor),
      checks: [{ name: "okfile", command: "test -f ok.txt" }],
    });

    assert.equal(result.merged, 1);
    assert.equal(result.finalGate?.status, "passed");
    assert.equal(teamExitCode(result), 0);
  });

  void it("reruns the final gate on resume against the original baseline", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const before = git(repo, "rev-parse", "HEAD");
    const first = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const initial = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-finalresume", first.executor),
    );
    assert.equal(initial.merged, 1);

    // The breakage lands before resume: a baseline recomputed at resume
    // start would already be red and would mask it as pre-existing (pass).
    const externalHead = breakReadme(repo);

    const second = fakeExecutor({ run: () => undefined });
    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-finalresume", second.executor),
      resume: true,
    });

    assert.equal(resumed.finalGate?.status, "failed");
    if (resumed.finalGate?.status !== "failed") return;
    assert.equal(resumed.finalGate.baselineHead, before);
    assert.equal(resumed.finalGate.head, externalHead);
    assert.equal(teamExitCode(resumed), 1);
  });

  void it("skips the final gate on a resume without a run baseline", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    seedTeamRun(repo, teamId, "run-finalnobase");
    breakReadme(repo);

    const { executor } = fakeExecutor({ run: () => undefined });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-finalnobase", executor),
      resume: true,
    });

    assert.equal(result.finalGate?.status, "skipped");
    if (result.finalGate?.status !== "skipped") return;
    assert.equal(result.finalGate.reason, "no run baseline");
    assert.equal(teamExitCode(result), 2);
  });

  void it("skips the final gate on a resumed run with unchanged HEAD", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const first = fakeExecutor({ run: () => undefined });
    await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, "run-finalresumeunchanged", first.executor),
    );

    const log = `${repo}.gate.log`;
    process.env.DEUS_GATE_LOG = log;
    let resumed;
    try {
      const second = fakeExecutor({ run: () => undefined });
      resumed = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-finalresumeunchanged", second.executor),
        resume: true,
        checks: [{ name: "count", command: 'printf "x\\n" >> "$DEUS_GATE_LOG"' }],
      });
    } finally {
      delete process.env.DEUS_GATE_LOG;
    }

    assert.equal(resumed.finalGate?.status, "skipped");
    if (resumed.finalGate?.status !== "skipped") return;
    assert.equal(resumed.finalGate.reason, "head unchanged");
    const lines = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean);
    assert.equal(lines.length, 1, "only this invocation's baseline gate may run");
  });

  void it("skips the final gate when the run is interrupted", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const controller = new AbortController();
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-finalabort", executor),
      signal: controller.signal,
      onProgress: onMergedOnce(() => controller.abort()),
    });

    assert.equal(result.merged, 1);
    assert.equal(result.finalGate?.status, "skipped");
    if (result.finalGate?.status !== "skipped") return;
    assert.equal(result.finalGate.reason, "run interrupted");
    assert.equal(teamExitCode(result), 2);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "runs", "run-finalabort", "final-gate.json")), false);
  });

  void it("treats a HEAD moved during the final gate as unverified", async () => {
    assert.equal(headMovedDuringGate("abc123", undefined), false);
    assert.equal(headMovedDuringGate("abc123", "abc123"), false);
    assert.equal(headMovedDuringGate("abc123", "def456"), true);

    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const arm = path.join(repo, "arm-head-move");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-finalmoved", executor),
      // Armed only after the merge, so only the final gate moves HEAD (in
      // the project repo, from inside its scratch worktree check).
      checks: [
        {
          name: "readme",
          command: `sh -c 'if test -f "${arm}"; then git -C "${repo}" commit --allow-empty -qm moved-during-gate; fi; test -f readme.md'`,
        },
      ],
      onProgress: onMergedOnce(() => fs.writeFileSync(arm, "armed\n", "utf-8")),
    });

    assert.equal(result.merged, 1);
    assert.equal(git(repo, "log", "-1", "--format=%s"), "moved-during-gate");
    assert.equal(result.finalGate?.status, "skipped");
    if (result.finalGate?.status !== "skipped") return;
    assert.equal(result.finalGate.reason, "head moved during gate");
    assert.equal(teamExitCode(result), 2);
  });

  void it("skips the final gate when HEAD cannot be read", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const log = `${repo}.gate.log`;
    process.env.DEUS_GATE_LOG = log;
    let result;
    try {
      const { executor } = fakeExecutor({
        run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
      });
      result = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-finalnogit", executor),
        checks: [
          { name: "readme", command: "test -f readme.md" },
          { name: "count", command: 'printf "x\\n" >> "$DEUS_GATE_LOG"' },
        ],
        onProgress: onMergedOnce(() => fs.rmSync(path.join(repo, ".git"), { recursive: true, force: true })),
      });
    } finally {
      delete process.env.DEUS_GATE_LOG;
    }

    assert.equal(result.merged, 1);
    assert.equal(result.finalGate?.status, "skipped");
    if (result.finalGate?.status !== "skipped") return;
    assert.equal(result.finalGate.reason, "head unreadable");
    assert.equal(teamExitCode(result), 2);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "runs", "run-finalnogit", "final-gate.json")), false);
    const lines = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean);
    assert.equal(
      lines.length,
      3,
      "baseline, session and post-merge gates only; the final gate must not run",
    );
  });

  void it("fails the final gate when the gate crashes", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const runId = "run-finalcrash";
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      onProgress: onMergedOnce(() => {
        // The shared count gave the session execution index 0 and the
        // post-merge gate scratch index 1; the final gate takes scratch
        // index 2. Occupy that name so prepareWorkdir throws.
        const short = crypto.createHash("sha1").update(runId).digest("hex").slice(0, 10);
        fs.mkdirSync(path.join(repo, ".deus", "worktrees", `scratch-${short}-2`), { recursive: true });
      }),
    });

    assert.equal(result.merged, 1);
    assert.equal(result.finalGate?.status, "failed");
    if (result.finalGate?.status !== "failed") return;
    assert.match(result.finalGate.error, /final gate crashed/);
    assert.deepEqual(result.finalGate.failedChecks, []);
    assert.equal(result.finalGate.head, git(repo, "rev-parse", "HEAD"));
    assert.equal(teamExitCode(result), 1);
  });

  void it("writes the final gate report", async () => {
    // Fail scenario: the report carries the verdict, the full gate output,
    // the merged cards and the baseline..HEAD range.
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "report a");
    const before = git(repo, "rev-parse", "HEAD");
    let externalHead = "";
    const failing = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const failed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-reportfail", failing.executor),
      onProgress: onMergedOnce(() => {
        externalHead = breakReadme(repo);
      }),
    });

    assert.equal(failed.finalGate?.status, "failed");
    if (failed.finalGate?.status !== "failed") return;
    assert.equal(failed.finalGate.report, ".deus/runs/run-reportfail/final-gate.json");
    const failedReportPath = failed.finalGate.report;
    assert.ok(failedReportPath);
    const failedFile = path.join(repo, failedReportPath);
    assert.equal(fs.statSync(failedFile).isFile(), true);
    const failedReport = JSON.parse(fs.readFileSync(failedFile, "utf-8")) as {
      status: string;
      baselineHead: string;
      head: string;
      error?: string;
      createdAt: string;
      gate: {
        status: string;
        checks: { name: string; status: string; output: string }[];
      };
      mergedCards: { id: string; title: string; commit?: string; branch?: string }[];
      range: { from: string; to: string; commits: string[]; files: string[] };
      rangeWarning?: string;
    };
    assert.equal(failedReport.status, "failed");
    assert.equal(failedReport.baselineHead, before);
    assert.equal(failedReport.head, externalHead);
    assert.match(failedReport.error ?? "", /readme/);
    assert.equal(typeof failedReport.createdAt, "string");
    assert.equal(failedReport.mergedCards.length, 1);
    assert.equal(failedReport.mergedCards[0]?.id, taskId);
    assert.equal(failedReport.mergedCards[0]?.title, "report a");
    assert.ok(failedReport.mergedCards[0]?.commit, "merged card carries its commit");
    assert.equal(failedReport.range.from, before);
    assert.equal(failedReport.range.to, externalHead);
    assert.ok(
      failedReport.range.commits.some((line) => line.includes("external break")),
      "range commits include the external commit",
    );
    assert.ok(failedReport.range.files.includes("readme.md"));
    assert.ok(failedReport.range.files.includes("a.txt"));
    const failedCheck = failedReport.gate.checks.find((check) => check.name === "readme");
    assert.equal(failedReport.gate.status, "failed");
    assert.equal(failedCheck?.status, "failed");
    assert.equal(typeof failedCheck?.output, "string");
    assert.equal(failedReport.rangeWarning, undefined);

    // Pass scenario: the same artifact, with the verdict passed.
    const passRepo = makeRepo();
    const passBoard = makeBoard(passRepo);
    const passTaskId = addTask(passBoard.board, passBoard.teamId, "report pass");
    const passBefore = git(passRepo, "rev-parse", "HEAD");
    const passing = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const passed = await runCodingTeam(
      {} as OpenCodeClient,
      passBoard.board,
      teamOptions(passRepo, passBoard.teamId, "run-reportpass", passing.executor),
    );

    assert.equal(passed.finalGate?.status, "passed");
    if (passed.finalGate?.status !== "passed") return;
    assert.equal(passed.finalGate.report, ".deus/runs/run-reportpass/final-gate.json");
    const passedReportPath = passed.finalGate.report;
    assert.ok(passedReportPath);
    const passedReport = JSON.parse(
      fs.readFileSync(path.join(passRepo, passedReportPath), "utf-8"),
    ) as {
      status: string;
      gate: { status: string };
      mergedCards: { id: string; title: string }[];
      range: { from: string; to: string; commits: string[]; files: string[] };
    };
    assert.equal(passedReport.status, "passed");
    assert.equal(passedReport.gate.status, "passed");
    assert.deepEqual(
      passedReport.mergedCards.map((card) => card.id),
      [passTaskId],
    );
    assert.equal(passedReport.range.from, passBefore);
    assert.equal(passedReport.range.to, git(passRepo, "rev-parse", "HEAD"));
    assert.ok(passedReport.range.commits.length > 0);
    assert.ok(passedReport.range.files.includes("a.txt"));
  });

  void it("writes a final gate range warning when the range cannot be read", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const arm = path.join(repo, "arm");
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-reportrange", executor),
      // Armed only after the merge: the final gate deletes `.git` and fails,
      // so the baseline..HEAD range can no longer be read.
      checks: [
        {
          name: "readme",
          command: `sh -c 'if test -f "${arm}"; then rm -rf "${repo}/.git"; exit 1; fi; test -f readme.md'`,
        },
      ],
      onProgress: onMergedOnce(() => fs.writeFileSync(arm, "armed\n", "utf-8")),
    });

    assert.equal(result.finalGate?.status, "failed");
    if (result.finalGate?.status !== "failed" || result.finalGate.report === undefined) return;
    const report = JSON.parse(
      fs.readFileSync(path.join(repo, result.finalGate.report), "utf-8"),
    ) as {
      gate: { status: string; checks: { name: string; status: string }[] };
      rangeWarning?: string;
      range: { commits: string[]; files: string[] };
    };
    assert.equal(report.gate.status, "failed");
    assert.ok(
      report.gate.checks.some((check) => check.name === "readme" && check.status === "failed"),
      "the armed check is in the report gate",
    );
    assert.ok(report.rangeWarning, "an unreadable range warns instead of looking empty");
    assert.deepEqual(report.range.commits, []);
    assert.deepEqual(report.range.files, []);
  });

  void it("writes the final gate report when the gate crashes", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const runId = "run-reportcrash";
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      onProgress: onMergedOnce(() => {
        const short = crypto.createHash("sha1").update(runId).digest("hex").slice(0, 10);
        fs.mkdirSync(path.join(repo, ".deus", "worktrees", `scratch-${short}-2`), {
          recursive: true,
        });
      }),
    });

    assert.equal(result.finalGate?.status, "failed");
    if (result.finalGate?.status !== "failed" || result.finalGate.report === undefined) return;
    assert.equal(result.finalGate.report, ".deus/runs/run-reportcrash/final-gate.json");
    const report = JSON.parse(
      fs.readFileSync(path.join(repo, result.finalGate.report), "utf-8"),
    ) as {
      status: string;
      gate: { status: string; checks: unknown[]; error?: string };
      rangeWarning?: string;
      mergedCards: { title: string }[];
    };
    assert.equal(report.status, "failed");
    assert.equal(report.gate.status, "failed");
    assert.deepEqual(report.gate.checks, []);
    assert.match(report.gate.error ?? "", /final gate crashed/);
    assert.equal(report.rangeWarning, undefined);
    assert.equal(report.mergedCards.length, 1);
  });

  void it("omits the final gate report link when the report cannot be written", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "add a");
    const runId = "run-reportblocked";
    // A directory where the report file belongs: rename onto it must fail.
    fs.mkdirSync(path.join(repo, ".deus", "runs", runId, "final-gate.json"), {
      recursive: true,
    });
    const progress: string[] = [];
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      onProgress: (line) => progress.push(line),
    });

    assert.equal(result.finalGate?.status, "passed");
    assert.equal(
      result.finalGate?.status === "passed" ? result.finalGate.report : "not passed",
      undefined,
    );
    assert.ok(
      progress.some((line) => line.startsWith("warn: cannot write the final-gate report")),
      "the write failure is warned about",
    );
    assert.equal(finalGateLine(result.finalGate).includes("report="), false);
    const reportPath = path.join(repo, ".deus", "runs", runId, "final-gate.json");
    assert.equal(fs.statSync(reportPath).isFile(), false, "no report file was written");
  });

  void it("prints no final gate line for a skipped gate", () => {
    assert.equal(finalGateLine({ status: "skipped", reason: "head unchanged" }), "");
    assert.equal(finalGateLine({ status: "skipped", reason: "no run baseline" }), "");
    assert.equal(finalGateLine(undefined), "");
  });

  void it("marks the run and notes merged cards when the final gate fails", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const mergedId = addTask(board, teamId, "note merged");
    const failedId = addTask(board, teamId, "note blocked");
    const runId = "run-notefail";
    let externalHead = "";
    let index = 0;
    const { executor } = fakeExecutor({
      run: (input) => {
        if (index++ === 0) {
          fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
          return;
        }
        throw new Error("task two boom");
      },
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      maxParallel: 1,
      onProgress: onMergedOnce(() => {
        externalHead = breakReadme(repo);
      }),
    });

    assert.equal(result.merged, 1);
    assert.equal(result.finalGate?.status, "failed");
    if (result.finalGate?.status !== "failed") return;
    assert.equal(result.finalGate.report, `.deus/runs/${runId}/final-gate.json`);

    const record = loadTeamRun(repo, runId);
    assert.equal(record?.finalGate?.status, "failed");
    assert.equal(
      record?.finalGate?.status === "failed" ? record.finalGate.report : undefined,
      `.deus/runs/${runId}/final-gate.json`,
    );

    const events = board.humanMessages(mergedId, 3);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.actor, "team");
    const text = (events[0]?.payload as { text?: unknown } | undefined)?.text;
    assert.equal(typeof text, "string");
    if (typeof text !== "string") return;
    assert.ok(text.includes("final gate failed"));
    assert.ok(text.includes(`on ${externalHead.slice(0, 7)}`));
    assert.ok(text.includes("report="));
    assert.ok(text.length <= 500);
    assert.deepEqual(humanNotes(board, mergedId), [text]);
    assert.ok(
      text.slice(0, 120).includes("report="),
      "the report path stands where the board's 120-char view still shows it",
    );
    assert.equal(board.humanMessages(failedId, 3).length, 0);
    assert.notEqual(
      result.tasks.find((task) => task.boardTaskId === failedId)?.status,
      "merged",
    );
  });

  void it("keeps the final gate report path identical in the verdict, stdout and the note", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const mergedId = addTask(board, teamId, "same path");
    const runId = "run-notepath";
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      onProgress: onMergedOnce(() => {
        breakReadme(repo);
      }),
    });

    assert.equal(result.finalGate?.status, "failed");
    if (result.finalGate?.status !== "failed") return;
    const expected = finalGateReportPath(runId);
    assert.equal(expected, `.deus/runs/${runId}/final-gate.json`);
    assert.equal(result.finalGate.report, expected);
    assert.ok(finalGateLine(result.finalGate).includes(expected));
    const text = (board.humanMessages(mergedId, 3)[0]?.payload as { text?: unknown })
      ?.text;
    assert.equal(typeof text, "string");
    assert.ok(typeof text === "string" && text.includes(expected));
  });

  void it("keeps the failed marker across a resume without a final gate", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "marker kept");
    const before = git(repo, "rev-parse", "HEAD");
    const runId = "run-markkept";
    const first = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const failed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, first.executor),
      onProgress: onMergedOnce(() => {
        breakReadme(repo);
      }),
    });
    assert.equal(failed.finalGate?.status, "failed");
    assert.equal(loadTeamRun(repo, runId)?.finalGate?.status, "failed");

    // HEAD back at the run baseline: the resumed exit skips the gate, and
    // the skip must not hide the failure the previous exit recorded.
    git(repo, "reset", "--hard", "-q", before);
    const second = fakeExecutor({ run: () => undefined });
    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, second.executor),
      resume: true,
    });

    assert.equal(resumed.finalGate?.status, "skipped");
    if (resumed.finalGate?.status !== "skipped") return;
    assert.equal(resumed.finalGate.reason, "head unchanged");
    const record = loadTeamRun(repo, runId);
    assert.equal(record?.finalGate?.status, "failed");
  });

  void it("omits the note report link when the final gate report is missing", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const mergedId = addTask(board, teamId, "no report link");
    const runId = "run-notenoreport";
    // A directory where the report file belongs: rename onto it must fail.
    fs.mkdirSync(path.join(repo, ".deus", "runs", runId, "final-gate.json"), {
      recursive: true,
    });
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      onProgress: onMergedOnce(() => {
        breakReadme(repo);
      }),
    });

    assert.equal(result.finalGate?.status, "failed");
    if (result.finalGate?.status !== "failed") return;
    assert.equal(result.finalGate.report, undefined);
    assert.equal(loadTeamRun(repo, runId)?.finalGate?.status, "failed");
    const events = board.humanMessages(mergedId, 3);
    assert.equal(events.length, 1);
    const text = (events[0]?.payload as { text?: unknown } | undefined)?.text;
    assert.equal(typeof text, "string");
    if (typeof text !== "string") return;
    assert.ok(text.includes("final gate failed"));
    assert.equal(text.includes("report="), false);
    assert.equal(text.includes("Report:"), false);
  });

  void it("warns about the failed final gate on resume", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "warn on resume");
    const runId = "run-resumewarn";
    let externalHead = "";
    const first = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const failed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, first.executor),
      onProgress: onMergedOnce(() => {
        externalHead = breakReadme(repo);
      }),
    });
    assert.equal(failed.finalGate?.status, "failed");

    const progress: string[] = [];
    const second = fakeExecutor({ run: () => undefined });
    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, second.executor),
      resume: true,
      onProgress: (line) => progress.push(line),
    });

    assert.equal(resumed.finalGate?.status, "failed");
    const warning = progress.find((line) => line.includes("failed its final gate"));
    assert.ok(warning, "the resumed run warns about the recorded failure");
    assert.ok(warning?.includes(externalHead.slice(0, 7)));
    assert.ok(warning?.includes("the next exit checks the tree again"));
  });

  void it("checks again with the final gate on a second resume with a changed HEAD", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const mergedId = addTask(board, teamId, "check again");
    const runId = "run-checkagain";
    let externalHead = "";
    const first = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const failed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, first.executor),
      onProgress: onMergedOnce(() => {
        externalHead = breakReadme(repo);
      }),
    });
    assert.equal(failed.finalGate?.status, "failed");
    assert.equal(board.humanMessages(mergedId, 10).length, 1);

    const second = fakeExecutor({ run: () => undefined });
    const resumedOnce = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, second.executor),
      resume: true,
    });
    assert.equal(resumedOnce.finalGate?.status, "failed");
    assert.equal(board.humanMessages(mergedId, 10).length, 2);

    const third = fakeExecutor({ run: () => undefined });
    const resumedTwice = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, third.executor),
      resume: true,
    });
    assert.equal(resumedTwice.finalGate?.status, "failed");
    assert.equal(teamExitCode(resumedTwice), 1);
    const events = board.humanMessages(mergedId, 10);
    assert.equal(events.length, 3, "every failed exit notes again; no already-reported state");
    for (const event of events) {
      const text = (event.payload as { text?: unknown }).text;
      assert.ok(typeof text === "string" && text.includes("final gate failed"));
      assert.ok(typeof text === "string" && text.includes(externalHead.slice(0, 7)));
    }
  });

  void it("leaves no final gate note on a passing run", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const mergedId = addTask(board, teamId, "passing note");
    const runId = "run-notepass";
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam(
      {} as OpenCodeClient,
      board,
      teamOptions(repo, teamId, runId, executor),
    );

    assert.equal(result.finalGate?.status, "passed");
    assert.equal(loadTeamRun(repo, runId)?.finalGate?.status, "passed");
    assert.equal(board.humanMessages(mergedId, 3).length, 0);
  });

  void it("keeps the final gate marker skipped without a previous failure", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const mergedId = addTask(board, teamId, "skipped note");
    const runId = "run-noteskip";
    const controller = new AbortController();
    const { executor } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, executor),
      signal: controller.signal,
      onProgress: onMergedOnce(() => controller.abort()),
    });

    assert.equal(result.merged, 1);
    assert.equal(result.finalGate?.status, "skipped");
    assert.equal(loadTeamRun(repo, runId)?.finalGate?.status, "skipped");
    assert.equal(board.humanMessages(mergedId, 3).length, 0);
  });

  void it("refuses a checkpoint whose appliedUsageKeys is not an array of strings", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "bad applied type");
    seedTeamRun(repo, teamId, "run-badappliedtype", {
      appliedUsageKeys: "run-x/bt-1/1" as unknown as string[],
    });

    assert.throws(
      () => loadTeamRun(repo, "run-badappliedtype"),
      (error: unknown) =>
        error instanceof Error &&
        /summary\.appliedUsageKeys must be an array of strings/.test(error.message),
    );
  });

  void it("refuses a checkpoint with duplicate appliedUsageKeys", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "duplicate applied");
    seedTeamRun(repo, teamId, "run-dupeapplied", {
      appliedUsageKeys: ["run-x/bt-1/1", "run-x/bt-1/1"],
    });

    assert.throws(
      () => loadTeamRun(repo, "run-dupeapplied"),
      /summary\.appliedUsageKeys must not contain duplicates/,
    );
  });

  void it("refuses a checkpoint with a malformed awaitingSpec count", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    addTask(board, teamId, "bad awaiting spec");
    seedTeamRun(repo, teamId, "run-badauntil", {
      awaitingSpec: "x" as unknown as number,
    });
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      () =>
        runCodingTeam({} as OpenCodeClient, board, {
          ...teamOptions(repo, teamId, "run-badauntil", executor),
          resume: true,
        }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_checkpoint" &&
        /summary\.awaitingSpec/.test(error.message),
    );
    assert.equal(calls.length, 0);
  });

  void it("reuses the run id and never replays a finished task", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "once");
    const { executor, calls } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });

    const first = await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-resume", executor));
    assert.equal(first.merged, 1);
    const head = git(repo, "rev-parse", "HEAD");
    const commits = git(repo, "rev-list", "--count", "HEAD");

    const second = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-resume", executor),
      resume: true,
    });

    assert.equal(calls.length, 1, "a done task must not open a session again");
    assert.equal(second.runId, "run-resume");
    assert.equal(second.tasks.length, 0);
    assert.equal(git(repo, "rev-parse", "HEAD"), head, "nothing may be merged again");
    assert.equal(git(repo, "rev-list", "--count", "HEAD"), commits);

    const record = loadTeamRun(repo, "run-resume");
    assert.equal(record?.status, "succeeded");
    assert.equal(record?.teamId, teamId);
    assert.deepEqual(record?.tasks.map((task) => task.boardTaskId), [taskId]);
    assert.equal(record?.tasks[0].status, "merged");
    assert.deepEqual(record?.checks.map((check) => check.name), ["readme"]);
  });

  void it("recovers its own lost running task even without a crash note", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "orphan");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-own/${taskId}`);
    const progress: string[] = [];
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-own", executor),
      resume: true,
      onProgress: (line) => progress.push(line),
    });

    assert.equal(calls.length, 0, "a dead run must not be continued blindly");
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /previous run run-own did not finish/);
    assert.equal(result.blocked, 1);
    assert.match(progress.join("\n"), /no team checkpoint/);
    assert.match(progress.join("\n"), /recovered .*previous run run-own/);

    const record = loadTeamRun(repo, "run-own");
    assert.equal(record?.status, "waiting");
    assert.equal(record?.tasks[0].status, "blocked");
  });

  void it("leaves another run's lost task to its own resume", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "other run");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-other/${taskId}`);
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-mine", executor),
      resume: true,
    });

    assert.equal(calls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "running");
  });

  void it("refuses a checkpoint of another team", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const other = board.createTeam({ name: "other", goal: "g", leadAgent: "otherlead" });
    writeTeamRecord(repo, emptyRecord("run-owned", other.teamId));
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-owned", executor),
        resume: true,
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /belongs to team/.test(error.message),
    );
    assert.equal(calls.length, 0);
  });

  void it("keeps the worktrees a crashed attempt left behind", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "leftover tree");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-keep/${taskId}`);
    const short = crypto.createHash("sha1").update("run-keep").digest("hex").slice(0, 10);
    const tree = path.join(repo, ".deus", "worktrees", `t-${taskId}-a1-${short}`);
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(path.join(tree, "uncommitted.txt"), "keep\n", "utf-8");
    const progress: string[] = [];
    const { executor } = fakeExecutor({ run: () => undefined });

    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-keep", executor),
      resume: true,
      onProgress: (line) => progress.push(line),
    });

    assert.equal(fs.existsSync(path.join(tree, "uncommitted.txt")), true);
    assert.match(progress.join("\n"), /kept worktrees of the previous attempt/);
  });

  void it("retries a blocked task from a new attempt and reads the old branch", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "retried");
    const baseBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    const previous = `deus/t-${taskId}-a1-old`;
    git(repo, "checkout", "-qb", previous);
    fs.writeFileSync(path.join(repo, "old.txt"), "old\n", "utf-8");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "attempt one");
    git(repo, "checkout", "-q", baseBranch);

    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-old/${taskId}`);
    board.block(taskId, "main", "crashed before the retry");
    // `block` clears the artifacts: only git still knows about the attempt.
    assert.deepEqual(board.getTask(taskId)?.artifacts, []);
    board.retry(taskId, "main");

    const { executor, prompts } = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "new.txt"), "new\n", "utf-8"),
    });
    const result = await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-retry", executor));

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    assert.equal(board.getTask(taskId)?.attempt, 2);
    assert.match(result.tasks[0].branch ?? "", new RegExp(`^deus/t-${taskId}-a2-`));
    assert.match(prompts[0], /Что уже сделано в предыдущей попытке/);
    assert.match(prompts[0], /old\.txt/);
    assert.equal(fs.existsSync(path.join(repo, "new.txt")), true);
    assert.equal(fs.existsSync(path.join(repo, "old.txt")), false);
  });

  void it("does not merge an already-merged branch again after a retry", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "merged before accept");
    const baseBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    const landed = `deus/t-${taskId}-a1-landed`;
    git(repo, "checkout", "-qb", landed);
    fs.writeFileSync(path.join(repo, "landed.txt"), "landed\n", "utf-8");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "attempt zero");
    git(repo, "checkout", "-q", baseBranch);
    git(repo, "merge", "--no-ff", "-q", landed, "-m", "Merge deus: landed");
    const head = git(repo, "rev-parse", "HEAD");
    const commits = git(repo, "rev-list", "--count", "HEAD");

    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-merge/${taskId}`);
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    // The merge landed but the run died before accept: resume blocks, never accepts.
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-merge", executor),
      resume: true,
    });
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.equal(calls.length, 0);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);

    // An explicit retry starts a fresh attempt; the merged branch is only input.
    board.retry(taskId, "main");
    const second = await runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-merge2", executor));

    assert.equal(second.review, 1);
    assert.equal(second.tasks[0].reason, "no changes");
    assert.equal(git(repo, "rev-parse", "HEAD"), head, "no second merge commit");
    assert.equal(git(repo, "rev-list", "--count", "HEAD"), commits);
  });
});

const STACK_AGENTS: StackAgents = {
  architect: "architect",
  planner: "planner",
  reviewer: "reviewer",
  implementer: "implementer",
  verifier: "verifier",
  implementerLocal: "implementer-local",
  implementerLocalModel: "test/local-model",
};

/** Matches the run-model fallback `stackModelFor` used before C2 made it explicit. */
function defaultStackModelFor(step: PipelineStepDef): string {
  return step.model ?? "opencode-go/deepseek-v4.1-flash";
}

function stackDraft(questions: string[] = ["Which target should the change touch?"]): string {
  return JSON.stringify({
    spec_markdown: "# SPEC: stack card\n\nShip the smallest safe change.",
    questions,
  });
}

function createStackTask(
  board: Board,
  teamId: string,
  title: string,
  assignee?: string,
): string {
  return board.createTask({
    teamId,
    title,
    goal: `goal for ${title}`,
    actor: "lead",
    flow: "stack",
    ...(assignee !== undefined ? { assignee } : {}),
  }).boardTaskId;
}

/** Claim, start and attach, the durable order §8.1 requires. */
function startStackRun(board: Board, taskId: string, stackRun: string): void {
  const claim = board.claim(taskId, "main");
  assert.ok(claim);
  board.start(taskId, claim.claimToken, `${stackRun}/${taskId}`);
  board.attachStackRun(taskId, stackRun, claim.claimToken);
}

function writeStackCard(
  repo: string,
  taskId: string,
  stackRun: string,
  overrides: {
    phase?: string;
    status?: string;
    questions?: string[];
    extra?: Record<string, unknown>;
  } = {},
): void {
  const snapshot = initCard(repo, {
    taskId,
    stackRun,
    flow: "stack",
    attempt: 1,
  });
  if (overrides.phase === undefined && overrides.status === undefined) return;
  writeCard(
    repo,
    {
      ...snapshot.card,
      phase: (overrides.phase ?? snapshot.card.phase) as never,
      status: (overrides.status ?? snapshot.card.status) as never,
      questions: overrides.questions ?? snapshot.card.questions,
      ...(overrides.extra ?? {}),
    },
    { expectFileHash: snapshot.fileHash },
  );
}

function completeUsageEntry(
  stackRun: string,
  taskId: string,
  index: number,
  cost: number,
  costKnown = true,
): CardUsage {
  return cardUsage(`${stackRun}/${taskId}/${index}`, {
    state: "complete",
    costKnown,
    ...(costKnown ? { cost } : {}),
  });
}

/** Seed a card (default awaiting_spec) with an explicit durable ledger. */
function writeCardUsage(
  repo: string,
  taskId: string,
  stackRun: string,
  usage: CardUsage[],
  overrides: { phase?: string; status?: string; extra?: Record<string, unknown> } = {},
): void {
  const snapshot = initCard(repo, { taskId, stackRun, flow: "stack", attempt: 1 });
  writeCard(
    repo,
    {
      ...snapshot.card,
      phase: (overrides.phase ?? "awaiting_spec") as never,
      status: (overrides.status ?? "waiting") as never,
      usage,
      ...(overrides.extra ?? {}),
    },
    { expectFileHash: snapshot.fileHash },
  );
}

/** Put a stack task in backlog while keeping its stack_run and card. */
function attachBacklogStackTask(board: Board, taskId: string, runId: string): void {
  const claim = board.claim(taskId, "main");
  assert.ok(claim);
  board.start(taskId, claim.claimToken, `${runId}/${taskId}`);
  board.attachStackRun(taskId, runId, claim.claimToken);
  board.block(taskId, "main", "seeded for resume");
  board.retry(taskId, "main");
}

/** Minimal durable refs the card validator requires for phase=implementing. */
function implementingCardExtra(): Record<string, unknown> {
  return {
    spec: { path: "SPEC.md", hash: "hash-1" },
    approval: { hash: "hash-1", approvedAt: new Date(0).toISOString(), mode: "human" },
    plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: "hash-1" },
  };
}

function stackExecutorFor(text: string, calls: string[] = []): Executor {
  return {
    async run(input: ExecutorInput): Promise<StepExecution> {
      calls.push(input.step.id);
      return ok(input, text);
    },
  };
}

function stackPlanText(count = 1): string {
  const cards = Array.from({ length: count }, (_, index) => ({
    id: `card-${index + 1}`,
    title: index === 0 ? "Do the safe change" : `Continue with card ${index + 1}`,
    why: "Part of the approved SPEC",
    what: "Make the smallest safe change",
    how: ["Edit the target file"],
    dependsOn: index === 0 ? [] : [`card-${index}`],
    degradation: "Blocked without a safe change",
    checks: ["node --test"],
    rollback: "Revert the commit",
    kind: "mechanical",
    files: ["card-artifacts"],
  }));
  return JSON.stringify({ goal: "Ship the stack card safely", cards });
}

function stackPassVerdict(): string {
  return JSON.stringify({ verdict: "pass", defect: "none", findings: [], evidence: ["ok"] });
}

/** Full 2a/2b fake path: discover → approval → planning → review → cards. */
function stackFullExecutor(calls: string[] = []): Executor {
  return {
    async run(input: ExecutorInput): Promise<StepExecution> {
      calls.push(input.step.id);
      if (input.step.id === "plan") return ok(input, stackPlanText());
      if (input.step.id === "plan-review") return ok(input, stackPassVerdict());
      if (input.step.id.startsWith("implement-") || input.step.id === "close") {
        const dir = path.join(input.workDir, "card-artifacts");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${input.step.id}.txt`), input.step.id, "utf-8");
        return ok(input, input.step.id === "close" ? "Closed." : "Implemented.");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, stackPassVerdict());
      return ok(input, stackDraft([]));
    },
  };
}

/**
 * C8 fake path with a configurable PLAN size. `failCard2Once` fails the first
 * implementer session of card 2 so the run stops with a live worktree and
 * `currentCard=1`, the state both resume paths start from.
 */
function stackResumeExecutor(
  count: number,
  calls: string[],
  options: { failCard2Once?: boolean } = {},
): Executor {
  let card2Failures = 0;
  return {
    async run(input: ExecutorInput): Promise<StepExecution> {
      calls.push(input.step.id);
      if (input.step.id === "plan") return ok(input, stackPlanText(count));
      if (input.step.id === "plan-review") return ok(input, stackPassVerdict());
      if (input.step.id === "implement-card-2" && options.failCard2Once && card2Failures++ === 0) {
        return { ...ok(input), status: "failed", error: "simulated implementer failure" };
      }
      if (input.step.id.startsWith("implement-") || input.step.id === "close") {
        const dir = path.join(input.workDir, "card-artifacts");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${input.step.id}.txt`), input.step.id, "utf-8");
        return ok(input, input.step.id === "close" ? "Closed." : "Implemented.");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, stackPassVerdict());
      return ok(input, stackDraft([]));
    },
  };
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(Buffer.from(text, "utf-8")).digest("hex");
}

/**
 * C8 fixture: a 2-card PLAN whose second implementer fails once, leaving the
 * card at `currentCard=1` with a live worktree — the state every resume test
 * starts from.
 */
async function failedCard2Run(
  repo: string,
  board: Board,
  teamId: string,
  runId: string,
): Promise<{ taskId: string; calls: string[]; snapshot: NonNullable<ReturnType<typeof readCard>> }> {
  const taskId = createStackTask(board, teamId, "two card resume");
  const calls: string[] = [];
  const first = await runCodingTeam({} as OpenCodeClient, board, {
    ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
    cardStack: { agents: STACK_AGENTS, executor: stackResumeExecutor(2, calls, { failCard2Once: true }), modelFor: defaultStackModelFor },
  });
  assert.equal(first.blocked, 1);
  const snapshot = readCard(repo, runId, taskId);
  assert.ok(snapshot);
  assert.equal(snapshot.card.phase, "implementing");
  assert.equal(snapshot.card.status, "failed");
  assert.equal(snapshot.card.currentCard, 1);
  const worktree = snapshot.card.worktree;
  assert.equal(typeof worktree, "string");
  assert.ok(fs.existsSync(worktree as string), "the failed run keeps its worktree");
  return { taskId, calls, snapshot };
}

function stackAttachEvents(board: Board, taskId: string): number {
  return board.events({ taskId }).filter((event) => event.type === "task/stack-attached").length;
}

function stackBlockEvents(board: Board, taskId: string): number {
  return board.events({ taskId }).filter((event) => event.type === "task/blocked").length;
}

void describe("team stack phase 2a — routing, guards, recovery", () => {
  void it("keeps the session path untouched when card-stack is wired", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "session card");
    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const stackCalls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-sessionwired", executor),
      cardStack: {
        agents: STACK_AGENTS,
        executor: stackExecutorFor(stackDraft(), stackCalls),
        modelFor: defaultStackModelFor,
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(stackCalls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "review");
    assert.equal(board.getTask(taskId)?.stackRun, undefined);
    assert.equal(result.review, 1);
  });

  void it("refuses a stack card without a runtime before any mutation", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "disabled stack");
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, teamOptions(repo, teamId, "run-nostack", executor)),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /flow=stack disabled in this build/.test(error.message),
    );

    assert.equal(board.getTask(taskId)?.status, "backlog");
    assert.equal(board.getTask(taskId)?.stackRun, undefined);
    assert.equal(calls.length, 0);
    assert.equal(board.events({ taskId }).length, 1, "only task/created");
    assert.equal(fs.existsSync(path.join(repo, ".deus", "runs")), false);
  });

  void it("keeps the flow guard but does not refuse --max-cost for a stack card", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "guard order");
    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const stackCalls: string[] = [];

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-guarda", executor),
        maxCost: 0.01,
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /flow=stack disabled in this build/.test(error.message),
    );
    assert.equal(board.getTask(taskId)?.status, "backlog");
    assert.equal(calls.length, 0);

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-guardb", executor),
      maxCost: 0.5,
      cardStack: {
        agents: { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" },
        executor: stackFullExecutor(stackCalls),
        modelFor: defaultStackModelFor,
      },
    });
    assert.ok(stackCalls.length > 0, "the capped stack run opens sessions");
    assert.equal(result.errors, 0);
    assert.equal(board.getTask(taskId)?.status, "done");
  });

  void it("runs a session card even when a stack card has an unknown assignee", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const sessionTask = addTask(board, teamId, "session sibling");
    const stackTask = createStackTask(board, teamId, "stack ghost", "ghost-agent");
    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const stackCalls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-mixed", executor),
      cardStack: {
        agents: STACK_AGENTS,
        executor: stackExecutorFor(stackDraft(), stackCalls),
        modelFor: defaultStackModelFor,
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(stackCalls.length, 1, "the stack card keeps its own guard");
    assert.equal(board.getTask(sessionTask)?.status, "review");
    assert.equal(board.getTask(stackTask)?.status, "awaiting_spec");
    assert.equal(result.errors, 0);
  });

  void it("attaches after start and writes the initial card before the executor", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "order");
    const runId = "run-order";
    let observed: { status?: string; stackRun?: string; card?: boolean; phase?: string } = {};
    const stackCalls: string[] = [];

    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        stackCalls.push(input.step.id);
        const snapshot = readCard(repo, runId, taskId);
        observed = {
          status: board.getTask(taskId)?.status,
          stackRun: board.getTask(taskId)?.stackRun,
          card: fs.existsSync(cardFile(repo, runId, taskId)),
          phase: snapshot?.card.phase,
        };
        return ok(input, stackDraft());
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor, modelFor: defaultStackModelFor },
    });

    assert.equal(stackCalls.length, 1);
    assert.equal(observed.status, "running");
    assert.equal(observed.stackRun, runId);
    assert.equal(observed.card, true);
    assert.equal(observed.phase, "discover");
    assert.equal(board.getTask(taskId)?.status, "awaiting_spec");
    assert.equal(board.getTask(taskId)?.stackRun, runId);
    assert.equal(result.awaitingSpec, 1);
    assert.equal(teamExitCode(result), 2);
  });

  void it("cross-run B continues stack run A without a second attach or card", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "cross run");
    const runA = "run-crossa";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, { phase: "awaiting_spec", status: "waiting" });

    board.block(taskId, "main", "left for the next run");
    board.retry(taskId, "main");
    assert.equal(board.getTask(taskId)?.stackRun, runA);

    const stackCalls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-crossb", fakeExecutor({ run: () => undefined }).executor),
      cardStack: {
        agents: STACK_AGENTS,
        executor: stackExecutorFor(stackDraft(), stackCalls),
        modelFor: defaultStackModelFor,
      },
    });

    assert.equal(stackCalls.length, 0, "the parked card needs no session");
    assert.equal(board.getTask(taskId)?.status, "awaiting_spec");
    assert.equal(board.getTask(taskId)?.stackRun, runA);
    assert.equal(stackAttachEvents(board, taskId), 1);
    assert.equal(fs.existsSync(cardDirFor(repo, runA, taskId)), true);
    assert.equal(fs.existsSync(cardDirFor(repo, "run-crossb", taskId)), false);
    assert.equal(result.awaitingSpec, 1);
  });

  void it("R1(a): recovers a missing card run to backlog, then recreates it", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "crash before card");
    const runA = "run-r1a";
    startStackRun(board, taskId, runA);
    assert.equal(fs.existsSync(cardDirFor(repo, runA, taskId)), false);

    // A dead run's lock is the crash evidence; the sweep is idempotent anyway.
    const child = spawnSync(process.execPath, ["-e", ""]);
    fs.writeFileSync(
      path.join(repo, ".deus", "run.lock"),
      `${JSON.stringify({ pid: child.pid, runId: runA, kind: "team" })}\n`,
      "utf-8",
    );

    const progress: string[] = [];
    const stackCalls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-r1anext", fakeExecutor({ run: () => undefined }).executor),
      onProgress: (line) => progress.push(line),
      cardStack: {
        agents: STACK_AGENTS,
        executor: stackExecutorFor(stackDraft(), stackCalls),
        modelFor: defaultStackModelFor,
      },
    });

    assert.match(progress.join("\n"), /stack returned to the backlog/);
    assert.equal(stackCalls.length, 1, "one discover session, no recovery session");
    assert.equal(stackBlockEvents(board, taskId), 0, "recovery never parks a blocked detour");
    assert.equal(board.getTask(taskId)?.stackRun, runA);
    assert.equal(board.getTask(taskId)?.status, "awaiting_spec");
    assert.equal(stackAttachEvents(board, taskId), 1);
    const snapshot = readCard(repo, runA, taskId);
    assert.equal(snapshot?.card.phase, "awaiting_spec");
    assert.equal(result.awaitingSpec, 1);
    assert.equal(teamExitCode(result), 2);
  });

  void it("R2(b): a blocked stack task with no card returns to the backlog", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "blocked without card");
    const runA = "run-r2b";
    startStackRun(board, taskId, runA);
    board.block(taskId, "main", "left blocked by an earlier version");

    const stackCalls: string[] = [];
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-r2bnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: {
        agents: STACK_AGENTS,
        executor: stackExecutorFor(stackDraft(), stackCalls),
        modelFor: defaultStackModelFor,
      },
    });

    const events = board.events({ taskId }).map((event) => event.type);
    assert.ok(events.includes("task/stack-recovered"));
    assert.equal(board.getTask(taskId)?.stackRun, runA);
    assert.equal(board.getTask(taskId)?.status, "awaiting_spec");
    assert.equal(stackCalls.length, 1);
  });

  void it("R2(c): repeated recoverStack on the backlog is a no-op", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "idempotent recovery");
    const runA = "run-r2c";
    startStackRun(board, taskId, runA);
    const attempt = board.getTask(taskId)?.attempt;
    board.block(taskId, "main", "stale");

    board.recoverStack(taskId, "main", "first");
    assert.equal(board.getTask(taskId)?.status, "backlog");
    const afterFirst = board.events({ taskId }).filter(
      (event) => event.type === "task/stack-recovered",
    ).length;
    board.recoverStack(taskId, "main", "second");

    assert.equal(
      board.events({ taskId }).filter((event) => event.type === "task/stack-recovered").length,
      afterFirst,
    );
    assert.equal(board.getTask(taskId)?.stackRun, runA);
    assert.equal(board.getTask(taskId)?.attempt, attempt);
  });

  void it("R2(d): a backlog with stack_run continues the existing checkpoint", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "continue checkpoint");
    const runA = "run-r2d";
    startStackRun(board, taskId, runA);
    board.block(taskId, "main", "recover me");
    board.retry(taskId, "main");
    writeStackCard(repo, taskId, runA);
    fs.writeFileSync(
      path.join(cardDirFor(repo, runA, taskId), "discover-attempt-1.md"),
      stackDraft(),
      "utf-8",
    );

    const stackCalls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-r2dnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: {
        agents: STACK_AGENTS,
        executor: stackExecutorFor(stackDraft(), stackCalls),
        modelFor: defaultStackModelFor,
      },
    });

    assert.equal(stackCalls.length, 0, "discover is adopted, not repeated");
    assert.equal(board.getTask(taskId)?.stackRun, runA);
    assert.equal(board.getTask(taskId)?.status, "awaiting_spec");
    assert.equal(stackAttachEvents(board, taskId), 1);
    assert.equal(result.awaitingSpec, 1);
  });

  void it("R1(d): recovery parks an awaiting-spec card without a session", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "parked recovery");
    const runA = "run-r1d";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, { phase: "awaiting_spec", status: "waiting" });

    const stackCalls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-r1dnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: {
        agents: STACK_AGENTS,
        executor: stackExecutorFor(stackDraft(), stackCalls),
        modelFor: defaultStackModelFor,
      },
    });

    assert.equal(stackCalls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "awaiting_spec");
    assert.equal(stackBlockEvents(board, taskId), 0);
    assert.equal(readCard(repo, runA, taskId)?.card.status, "waiting");
    assert.equal(result.awaitingSpec, 1);
    assert.equal(teamExitCode(result), 2);
  });

  void it("blocks artifacts without a card and a broken card, with no session", async () => {
    const artifactRepo = makeRepo();
    const first = makeBoard(artifactRepo);
    const artifactTask = createStackTask(first.board, first.teamId, "artifacts");
    const artifactRun = "run-artifacts";
    startStackRun(first.board, artifactTask, artifactRun);
    fs.mkdirSync(cardDirFor(artifactRepo, artifactRun, artifactTask), { recursive: true });
    fs.writeFileSync(path.join(cardDirFor(artifactRepo, artifactRun, artifactTask), "SPEC.md"), "x\n");
    const artifactCalls: string[] = [];
    await runCodingTeam({} as OpenCodeClient, first.board, {
      ...teamOptions(artifactRepo, first.teamId, "run-artifactsnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackExecutorFor(stackDraft(), artifactCalls), modelFor: defaultStackModelFor },
    });
    assert.equal(artifactCalls.length, 0);
    assert.equal(first.board.getTask(artifactTask)?.status, "blocked");
    assert.match(first.board.getTask(artifactTask)?.blockedReason ?? "", /invalid_checkpoint/);

    const brokenRepo = makeRepo();
    const second = makeBoard(brokenRepo);
    const brokenTask = createStackTask(second.board, second.teamId, "broken card");
    const brokenRun = "run-broken";
    startStackRun(second.board, brokenTask, brokenRun);
    fs.mkdirSync(cardDirFor(brokenRepo, brokenRun, brokenTask), { recursive: true });
    fs.writeFileSync(cardFile(brokenRepo, brokenRun, brokenTask), "{ not json\n");
    const brokenCalls: string[] = [];
    await runCodingTeam({} as OpenCodeClient, second.board, {
      ...teamOptions(brokenRepo, second.teamId, "run-brokennext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackExecutorFor(stackDraft(), brokenCalls), modelFor: defaultStackModelFor },
    });
    assert.equal(brokenCalls.length, 0);
    assert.equal(second.board.getTask(brokenTask)?.status, "blocked");
    assert.match(second.board.getTask(brokenTask)?.blockedReason ?? "", /invalid_checkpoint/);
  });

  void it("recovers a missing card when only stale lock files are left behind", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "stale lock only");
    const runA = "run-stalelock";
    startStackRun(board, taskId, runA);
    const cardDir = cardDirFor(repo, runA, taskId);
    // A child that has already exited: its pid is a real, dead pid.
    const child = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(typeof child.pid, "number");
    const staleOwner = `${JSON.stringify({
      pid: child.pid,
      runId: runA,
      kind: "card",
      taskId,
      stackRun: runA,
      acquiredAt: new Date(0).toISOString(),
    })}\n`;
    fs.mkdirSync(cardDir, { recursive: true });
    fs.writeFileSync(cardLockPath(repo, runA, taskId), staleOwner);
    fs.writeFileSync(path.join(cardDir, `card.lock.${process.pid}.1.tmp`), staleOwner);
    fs.writeFileSync(path.join(cardDir, `card.lock.stale.${process.pid}.1`), staleOwner);

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-stalelocknext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.notEqual(
      board.getTask(taskId)?.blockedReason,
      "card.json is missing but the card directory has artifacts",
      "a stale lock is not a durable artifact",
    );
    assert.ok(readCard(repo, runA, taskId), "the checkpoint is recreated");
    assert.equal(readCard(repo, runA, taskId)?.card.phase, "closing");
    assert.equal(fs.existsSync(cardLockPath(repo, runA, taskId)), false, "the stale lock is released");
    assert.ok(calls.includes("discover"), "the stack continues instead of stopping");
    assert.equal(result.merged, 1, "C10 lands a full stack run on the project branch");
    assert.equal(board.getTask(taskId)?.status, "done");
  });

  void it("still blocks when a stale lock sits next to a real artifact", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "stale lock with artifact");
    const runA = "run-stalelockartifact";
    startStackRun(board, taskId, runA);
    const cardDir = cardDirFor(repo, runA, taskId);
    const child = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(typeof child.pid, "number");
    fs.mkdirSync(cardDir, { recursive: true });
    fs.writeFileSync(
      cardLockPath(repo, runA, taskId),
      `${JSON.stringify({ pid: child.pid, runId: "run-dead", kind: "card" })}\n`,
    );
    fs.writeFileSync(path.join(cardDir, "SPEC.md"), "x\n");

    const calls: string[] = [];
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-stalelockartifactnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /invalid_checkpoint/);
    assert.equal(readCard(repo, runA, taskId), undefined, "no checkpoint is created over a real artifact");
  });

  void it("normalizes a running implementing card to a blocked retry", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "implementing recovery");
    const runA = "run-implementingrecovery";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, {
      phase: "implementing",
      status: "running",
      extra: {
        spec: { path: "SPEC.md", hash: "hash-1" },
        approval: {
          hash: "hash-1",
          approvedAt: new Date(0).toISOString(),
          mode: "human",
        },
        plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: "hash-1" },
      },
    });

    const stackCalls: string[] = [];
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-implementingrecoverynext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackExecutorFor(stackDraft(), stackCalls), modelFor: defaultStackModelFor },
    });

    assert.equal(stackCalls.length, 0);
    assert.equal(readCard(repo, runA, taskId)?.card.status, "blocked");
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /did not finish the stack card/);
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /retry the task to resume/);
  });

  void it("leaves an already-blocked card alone instead of blocking it again", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "blocked card");
    const runA = "run-blockedstage";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, {
      phase: "implementing",
      status: "blocked",
      extra: {
        spec: { path: "SPEC.md", hash: "hash-1" },
        approval: {
          hash: "hash-1",
          approvedAt: new Date(0).toISOString(),
          mode: "human",
        },
        plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: "hash-1" },
      },
    });
    board.block(taskId, "main", "already stopped");
    const before = readCard(repo, runA, taskId);
    const eventsBefore = stackBlockEvents(board, taskId);

    const stackCalls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-blockedstagenext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackExecutorFor(stackDraft(), stackCalls), modelFor: defaultStackModelFor },
    });

    assert.equal(stackCalls.length, 0);
    assert.equal(result.errors, 0, result.tasks.map((task) => task.reason).join("\n"));
    assert.equal(result.blocked, 0);
    assert.equal(teamExitCode(result), 0);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.equal(stackBlockEvents(board, taskId), eventsBefore, "no second block");
    assert.equal(readCard(repo, runA, taskId)?.fileHash, before?.fileHash, "card is untouched");
  });

  void it("blocks the card with the board when a guard stops after retry", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "spec drift");
    const runA = "run-specdrift";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, {
      phase: "planning",
      status: "running",
      extra: {
        spec: { path: "SPEC.md", hash: "hash-1" },
        approval: {
          hash: "hash-1",
          approvedAt: new Date(0).toISOString(),
          mode: "human",
        },
      },
    });
    // The approval now names bytes that are not on disk.
    fs.writeFileSync(path.join(cardDirFor(repo, runA, taskId), "SPEC.md"), "# changed\n");
    board.block(taskId, "main", "retry after crash");
    board.retry(taskId, "main");

    const stackCalls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-specdriftnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackExecutorFor(stackDraft(), stackCalls), modelFor: defaultStackModelFor },
    });

    assert.equal(stackCalls.length, 0, "the guard stops before any session");
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /SPEC\.md changed after approval/);
    assert.equal(readCard(repo, runA, taskId)?.card.status, "blocked");
    assert.notEqual(
      readCard(repo, runA, taskId)?.card.status,
      "running",
      "no durable board=blocked + card=running pair",
    );
    assert.equal(result.blocked, 1);
    assert.equal(teamExitCode(result), 2);
    assert.equal(result.cost, 0);
    // The guard opened no session: the ledger is empty, which is known $0 now
    // that card usage is reconciled (C4). No unknown entry exists to poison it.
    assert.equal(result.costKnown, true);

    const record = loadTeamRun(repo, "run-specdriftnext");
    assert.equal(record?.summary.cost, 0);
    assert.equal(record?.summary.costKnown, true);
    assert.deepEqual(record?.summary.appliedUsageKeys, []);
  });

  void it("retry and cancel keep stack_run; reset-stack clears it", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runA = "run-lifecycle";

    const retried = createStackTask(board, teamId, "retry");
    startStackRun(board, retried, runA);
    board.block(retried, "main", "failed");
    board.retry(retried, "main");
    assert.equal(board.getTask(retried)?.status, "backlog");
    assert.equal(board.getTask(retried)?.stackRun, runA);
    board.cancel(retried, "main");
    assert.equal(board.getTask(retried)?.status, "cancelled");
    assert.equal(board.getTask(retried)?.stackRun, runA);

    const reset = createStackTask(board, teamId, "reset");
    startStackRun(board, reset, runA);
    board.block(reset, "main", "failed");
    board.resetStack(reset, "main", "lost checkpoint");
    assert.equal(board.getTask(reset)?.status, "backlog");
    assert.equal(board.getTask(reset)?.stackRun, undefined);
  });

  void it("C10: a full stack run is committed, merged and accepted", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "full path");
    const runId = "run-c9full";
    const calls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.deepEqual(calls.slice(0, 3), ["discover", "plan", "plan-review"]);
    assert.ok(calls.includes("implement-card-1"));
    assert.ok(calls.includes("verify-card-1"));
    assert.ok(calls.includes("close"));
    assert.equal(board.getTask(taskId)?.status, "done");
    assert.equal(
      board.getTask(taskId)?.verification?.status,
      "passed",
      "accept only happens with passed verification",
    );
    const snapshot = readCard(repo, runId, taskId);
    assert.equal(snapshot?.card.phase, "closing");
    assert.equal(snapshot?.card.status, "succeeded");
    assert.equal(snapshot?.card.usage.length, 6, "discover/plan/review/implement/verify/close");
    assert.ok(snapshot?.card.plan, "the accepted plan is durable");
    const worktree = snapshot?.card.worktree as string;
    assert.ok(worktree);
    assert.equal(fs.existsSync(worktree), false, "the worktree is removed after accept");
    assert.equal(
      git(repo, "branch", "--list", snapshot?.card.worktreeBranch as string),
      "",
      "the branch is removed after accept",
    );
    const cardDir = cardDirFor(repo, runId, taskId);
    assert.equal(fs.existsSync(path.join(cardDir, "plan-review-attempt-1.md")), true);
    assert.equal(fs.existsSync(path.join(cardDir, "plan-review-attempt-2.md")), false);
    assert.equal(fs.existsSync(path.join(cardDir, "card-01-card-1-diff.md")), true);
    assert.equal(fs.existsSync(path.join(cardDir, "card-01-card-1-verification.md")), true);
    assert.equal(fs.existsSync(path.join(cardDir, "close-report.md")), true);
    assert.equal(stackAttachEvents(board, taskId), 1);
    assert.equal(stackBlockEvents(board, taskId), 0, "the external path does not block");
    assert.equal(result.merged, 1);
    assert.equal(result.blocked, 0);
    // Six known sessions at $0.001 each are reconciled from the card ledger.
    assert.ok(Math.abs((result.cost ?? 0) - 0.006) < 1e-9);
    assert.equal(result.costKnown, true);
    assert.equal(teamExitCode(result), 0);
    assert.ok(Number(git(repo, "rev-list", "--count", "HEAD")) >= 2, "the merge landed");

    const record = loadTeamRun(repo, runId);
    assert.ok(Math.abs((record?.summary.cost ?? 0) - 0.006) < 1e-9);
    assert.equal(record?.summary.costKnown, true);
    assert.equal(record?.summary.appliedUsageKeys?.length, 6);
    assert.equal(record?.tasks.length, 1);
    assert.equal("cost" in (record?.tasks[0] ?? {}), false, "card cost is not copied to team.json");

    // A second run cannot start a succeeded card and must not rewrite it.
    const before = snapshot?.fileHash;
    const againCalls: string[] = [];
    const again = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c9fullagain", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(againCalls), modelFor: defaultStackModelFor },
    });
    assert.equal(againCalls.length, 0);
    assert.equal(again.blocked, 0, "a blocked card is not selected again");
    assert.equal(readCard(repo, runId, taskId)?.fileHash, before);
  });

  void it("C7: plan review pass continues implementing in the same run, board stays running", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "no board stop");
    const runId = "run-c7continue";
    const calls: string[] = [];
    const full = stackFullExecutor(calls);
    let stateDuringImplement:
      | { phase: string; status: string; board: string | undefined; blocked: number }
      | undefined;
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (input.step.id === "implement-card-1") {
          const card = readCard(repo, runId, taskId)?.card;
          stateDuringImplement = {
            phase: card?.phase ?? "missing",
            status: card?.status ?? "missing",
            board: board.getTask(taskId)?.status,
            blocked: stackBlockEvents(board, taskId),
          };
        }
        return full.run(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor, modelFor: defaultStackModelFor },
    });

    // Auto-approval (`questions=[]`) and plan-review pass both continue in this
    // one run: the implementer is reached without a board stop.
    assert.deepEqual(calls.slice(0, 4), ["discover", "plan", "plan-review", "implement-card-1"]);
    assert.ok(stateDuringImplement, "the implementer ran in the same run");
    assert.equal(stateDuringImplement?.phase, "implementing");
    assert.equal(stateDuringImplement?.status, "running");
    assert.equal(stateDuringImplement?.board, "running");
    assert.equal(stateDuringImplement?.blocked, 0, "no block event before the implementer");
    assert.equal(stackBlockEvents(board, taskId), 0, "C10 lands the card without a block");
    assert.equal(board.getTask(taskId)?.status, "done");
    assert.equal(result.merged, 1);
  });

  void it("C6/C10: a SPEC edited before the external finalizer blocks the card", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "drift before merge");
    const runId = "run-c6drift";
    const headBefore = git(repo, "rev-parse", "HEAD");
    const calls: string[] = [];
    const inner = stackFullExecutor(calls);
    const drifting: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        const result = await inner.run(input);
        if (input.step.id === "close") {
          // The approved contract drifts after the internal gate but before
          // the external finalizer commits or merges.
          fs.writeFileSync(path.join(cardDirFor(repo, runId, taskId), "SPEC.md"), "# changed\n");
        }
        return result;
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: drifting, modelFor: defaultStackModelFor },
    });

    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(
      board.getTask(taskId)?.blockedReason ?? "",
      /SPEC\.md changed after approval/,
    );
    assert.equal(readCard(repo, runId, taskId)?.card.status, "blocked");
    assert.equal(result.blocked, 1);
    assert.equal(teamExitCode(result), 2);
    assert.equal(git(repo, "rev-parse", "HEAD"), headBefore, "no commit and no merge ran");
    assert.equal(
      git(repo, "branch", "--list", `deus/t-${taskId}-*`),
      "",
      "the guard stops before the branch is created",
    );
  });

  void it("C9: recovery closes the C7-pass↔board.block window, retry early-skips", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "crash after pass");
    const runA = "run-c9crash";
    startStackRun(board, taskId, runA);
    // C7 already wrote the implementing card; the board is still running.
    writeStackCard(repo, taskId, runA, {
      phase: "implementing",
      status: "blocked",
      extra: implementingCardExtra(),
    });
    const snapshot = readCard(repo, runA, taskId);

    const calls: string[] = [];
    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c9crashnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /did not finish the stack card/);
    assert.equal(readCard(repo, runA, taskId)?.fileHash, snapshot?.fileHash);
    assert.equal(first.blocked, 1);

    board.retry(taskId, "main");
    assert.equal(board.getTask(taskId)?.status, "backlog");
    const replay: string[] = [];
    const second = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c9crashreplay", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(replay), modelFor: defaultStackModelFor },
    });

    assert.equal(replay.length, 0, "no session runs without a readable SPEC");
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /approved SPEC\.md is missing/);
    assert.equal(readCard(repo, runA, taskId)?.card.status, "blocked");
    assert.equal(second.blocked, 1);
    assert.equal(teamExitCode(second), 2);
  });

  void it("C9: retry normalizes a blocked discover card and runs discover once", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "retry discover");
    const runA = "run-c9rediscover";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, { phase: "discover", status: "blocked" });
    board.block(taskId, "main", "crash during discover");
    board.retry(taskId, "main");

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c9rediscovernext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.deepEqual(calls.slice(0, 3), ["discover", "plan", "plan-review"]);
    assert.equal(board.getTask(taskId)?.status, "done");
    assert.equal(readCard(repo, runA, taskId)?.card.phase, "closing");
    assert.equal(result.merged, 1);
  });

  void it("C9: retry normalizes a blocked planning card and does not redo discover", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "retry planning");
    const runA = "run-c9replan";
    startStackRun(board, taskId, runA);
    const specText = "# SPEC: approved\n\nDo the smallest safe change.\n";
    const specHash = sha256(specText);
    writeStackCard(repo, taskId, runA, {
      phase: "planning",
      status: "blocked",
      extra: {
        spec: { path: "SPEC.md", hash: specHash },
        approval: { hash: specHash, approvedAt: new Date(0).toISOString(), mode: "human" },
      },
    });
    fs.writeFileSync(path.join(cardDirFor(repo, runA, taskId), "SPEC.md"), specText, "utf-8");
    board.block(taskId, "main", "crash during planning");
    board.retry(taskId, "main");

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c9replannext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.deepEqual(calls.slice(0, 2), ["plan", "plan-review"], "discover is not replayed");
    assert.equal(board.getTask(taskId)?.status, "done");
    const snapshot = readCard(repo, runA, taskId);
    assert.equal(snapshot?.card.phase, "closing");
    assert.equal(snapshot?.card.usage.length, 5, "planner, reviewer and one full card cycle");
    assert.equal(result.merged, 1);
  });

  void it("C9: --resume with the same runId replays no completed phase", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "resume after pass");
    const runA = "run-c9resume";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, {
      phase: "implementing",
      status: "blocked",
      extra: implementingCardExtra(),
    });
    board.block(taskId, "main", "crash after pass");
    const snapshot = readCard(repo, runA, taskId);
    seedTeamRun(repo, teamId, runA, { cost: 0, costKnown: false });
    board.retry(taskId, "main");
    assert.equal(board.getTask(taskId)?.stackRun, runA);

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runA, fakeExecutor({ run: () => undefined }).executor),
      resume: true,
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0, "no session runs without a readable SPEC");
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /approved SPEC\.md is missing/);
    assert.equal(readCard(repo, runA, taskId)?.card.status, "blocked");
    assert.equal(result.blocked, 1);
  });

  void it("C9: reset-stack returns to backlog and the next run creates a new stack_run", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "reset sequence");
    const runA = "run-c9resetA";
    // An internal failure keeps the card blocked instead of accepting it, so
    // reset-stack has a checkpoint to throw away.
    const failing: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (input.step.id === "implement-card-1") {
          return { ...ok(input), status: "failed", error: "reset probe" };
        }
        return stackFullExecutor().run(input);
      },
    };

    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runA, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: failing, modelFor: defaultStackModelFor },
    });
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.equal(board.getTask(taskId)?.stackRun, runA);
    const oldSnapshot = readCard(repo, runA, taskId);
    assert.ok(oldSnapshot);
    assert.equal(oldSnapshot?.card.status, "failed");

    board.resetStack(taskId, "main", "lost the checkpoint");
    assert.equal(board.getTask(taskId)?.status, "backlog");
    assert.equal(board.getTask(taskId)?.stackRun, undefined);

    const runB = "run-c9resetB";
    await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runB, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: failing, modelFor: defaultStackModelFor },
    });

    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.equal(board.getTask(taskId)?.stackRun, runB);
    assert.equal(readCard(repo, runB, taskId)?.card.status, "failed");
    assert.equal(
      readCard(repo, runA, taskId)?.fileHash,
      oldSnapshot?.fileHash,
      "the old run directory stays as evidence",
    );
    assert.notEqual(cardDirFor(repo, runA, taskId), cardDirFor(repo, runB, taskId));
  });

  void it("C9: a cancelled stack card stays cancelled and opens no session", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "cancelled card");
    const runA = "run-c9cancel";
    startStackRun(board, taskId, runA);
    writeStackCard(repo, taskId, runA, {
      phase: "implementing",
      status: "cancelled",
      extra: implementingCardExtra(),
    });
    board.cancel(taskId, "main");

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c9cancelnext", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0);
    assert.equal(board.getTask(taskId)?.status, "cancelled");
    assert.equal(readCard(repo, runA, taskId)?.card.status, "cancelled");
    assert.equal(result.blocked, 0);
  });

  void it("C9: cancelling during an implementer session keeps usage and skips verify", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "cancel mid session");
    const runId = "run-c9midsession";
    const calls: string[] = [];
    const inner = stackFullExecutor(calls);
    const cancelling: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        const result = await inner.run(input);
        if (input.step.id === "implement-card-1") {
          const snapshot = readCard(repo, runId, taskId);
          assert.ok(snapshot);
          board.cancel(taskId, "main");
          writeCard(
            repo,
            { ...snapshot.card, status: "cancelled" },
            { expectFileHash: snapshot.fileHash },
          );
        }
        return result;
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: cancelling, modelFor: defaultStackModelFor },
    });

    assert.ok(calls.includes("implement-card-1"));
    assert.equal(calls.filter((id) => id.startsWith("verify-")).length, 0);
    assert.equal(calls.includes("close"), false);
    const card = readCard(repo, runId, taskId)?.card;
    assert.equal(card?.status, "cancelled");
    assert.equal(
      card?.usage.filter((entry) => entry.role === "implementer").length,
      1,
      "the paid implementer session is recorded on the cancelled card",
    );
    assert.equal(card?.usage.at(-1)?.role, "implementer");
    assert.equal(board.getTask(taskId)?.status, "cancelled");
    assert.equal(result.blocked, 0);
    assert.equal(result.skipped, 1);
  });

  void it("C9: a board cancel before the next session opens no session", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "cancel before session");
    const runId = "run-c9presession";
    const calls: string[] = [];
    const inner = stackFullExecutor(calls);
    const cancelling: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        const result = await inner.run(input);
        if (input.step.id === "plan-review") {
          // Board-only cancel: the CLI tombstone may not have landed yet, so
          // the runner must read `board.getTask` at the session boundary.
          board.cancel(taskId, "main");
        }
        return result;
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: cancelling, modelFor: defaultStackModelFor },
    });

    assert.ok(calls.includes("plan-review"));
    assert.equal(calls.filter((id) => id.startsWith("implement-")).length, 0);
    assert.equal(calls.filter((id) => id.startsWith("verify-")).length, 0);
    assert.equal(calls.includes("close"), false);
    assert.equal(board.getTask(taskId)?.status, "cancelled");
    assert.equal(result.blocked, 0);
    assert.equal(result.skipped, 1);
  });

  void it("C9: a board cancel before the external finalizer stops before submit", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "cancel before finalizer");
    const runId = "run-c9finalizer";
    const calls: string[] = [];
    const inner = stackFullExecutor(calls);
    const cancelling: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        const result = await inner.run(input);
        if (input.step.id === "close") {
          // Board-only cancel after the closing session: the reusable C10
          // boundary must read the board and skip any external commit/merge.
          board.cancel(taskId, "main");
        }
        return result;
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: cancelling, modelFor: defaultStackModelFor },
    });

    assert.ok(calls.includes("close"));
    assert.equal(board.getTask(taskId)?.status, "cancelled");
    assert.equal(result.blocked, 0);
    assert.equal(result.skipped, 1);
  });

  void it("C5: an unknown stack assignee fails before claim without mutations", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "unknown assignee", "ghost-agent");
    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const agents = STACK_AGENTS;
    const agentRefs = [
      agents.architect,
      agents.planner,
      agents.reviewer,
      agents.implementer,
      agents.verifier,
      agents.implementerLocal as string,
    ].map((id) => ({ id, model: "test/model#high" }));
    const eventsBefore = board.events({ taskId }).length;

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-unknownagent", executor),
        agents: agentRefs,
        cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(), modelFor: defaultStackModelFor },
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /unknown agent "ghost-agent"/.test(error.message),
    );

    assert.equal(board.getTask(taskId)?.status, "backlog");
    assert.equal(board.getTask(taskId)?.stackRun, undefined);
    assert.equal(board.events({ taskId }).length, eventsBefore);
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(cardDirFor(repo, "run-unknownagent", taskId)), false);
  });

  void it("C5: implementer and closing use the known stack agent model", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "agent model");
    const agents = STACK_AGENTS;
    const agentRefs = [
      agents.architect,
      agents.planner,
      agents.reviewer,
      agents.verifier,
      agents.implementerLocal as string,
      agents.implementer,
    ].map((id) => ({
      id,
      model:
        id === agents.implementer
          ? "impl/model#high"
          : id === agents.implementerLocal
            ? "test/local-model"
            : "test/model#high",
    }));
    const exploratoryPlan = JSON.stringify({
      ...(JSON.parse(stackPlanText()) as Record<string, unknown>),
      cards: [
        {
          ...(JSON.parse(stackPlanText()) as { cards: Array<Record<string, unknown>> })
            .cards[0],
          kind: "exploratory",
        },
      ],
    });
    const seen: Array<{ id: string; model?: string }> = [];
    const base = stackFullExecutor();
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (input.step.id === "plan") return ok(input, exploratoryPlan);
        const result = await base.run(input);
        if (input.step.id.startsWith("implement-") || input.step.id === "close") {
          seen.push({ id: input.step.id, model: input.step.model });
        }
        return result;
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-agentmodel", fakeExecutor({ run: () => undefined }).executor),
      agents: agentRefs,
      cardStack: { agents: STACK_AGENTS, executor, modelFor: defaultStackModelFor },
    });

    assert.equal(result.merged, 1);
    assert.equal(seen.find((step) => step.id.startsWith("implement-"))?.model, "impl/model#high");
    assert.equal(seen.find((step) => step.id === "close")?.model, "impl/model#high");
    assert.equal(readCard(repo, "run-agentmodel", taskId)?.card.phase, "closing");
  });

  void it("C8: same-run resume with a live worktree continues from currentCard", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runId = "run-c8resume";
    const { taskId, snapshot } = await failedCard2Run(repo, board, teamId, runId);
    const worktree = snapshot.card.worktree as string;

    board.retry(taskId, "main");
    assert.equal(board.getTask(taskId)?.attempt, 1, "stack retry keeps the attempt");

    const calls: string[] = [];
    const second = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      resume: true,
      cardStack: { agents: STACK_AGENTS, executor: stackResumeExecutor(2, calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls[0], "implement-card-2", "resume continues from currentCard");
    assert.equal(calls.includes("implement-card-1"), false, "card 1 is not replayed");
    assert.equal(second.merged, 1);
    const after = readCard(repo, runId, taskId)?.card;
    assert.equal(after?.phase, "closing");
    assert.equal(after?.status, "succeeded");
    assert.equal(after?.worktree, worktree, "the live worktree is reused");
    assert.equal(fs.existsSync(worktree), false, "C10 deletes the worktree after accept");
  });

  void it("C8: a lost worktree restarts implementing from card 1 and keeps approval/PLAN/usage", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runId = "run-c8losttree";
    const { taskId, snapshot } = await failedCard2Run(repo, board, teamId, runId);
    const before = snapshot.card;
    const worktree = before.worktree as string;
    assert.ok(fs.existsSync(worktree));

    fs.rmSync(worktree, { recursive: true, force: true });
    board.retry(taskId, "main");

    const calls: string[] = [];
    const second = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      resume: true,
      cardStack: { agents: STACK_AGENTS, executor: stackResumeExecutor(2, calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls[0], "implement-card-1", "a lost worktree starts at card 1");
    assert.equal(second.merged, 1);
    const after = readCard(repo, runId, taskId)?.card;
    assert.ok(after);
    assert.deepEqual(after?.approval, before.approval);
    assert.deepEqual(after?.plan, before.plan);
    assert.deepEqual(
      after?.usage.slice(0, before.usage.length),
      before.usage,
      "the ledger is append-only across a restart",
    );
    assert.equal(after?.worktree, worktree, "the fresh worktree uses the card path");
    assert.equal(fs.existsSync(worktree), false, "C10 deletes it only after accept");
  });

  void it("C8: another attempt starts implementing from card 1 instead of reusing the tree", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runId = "run-c8attempt1";
    const { taskId, snapshot } = await failedCard2Run(repo, board, teamId, runId);
    const oldWorktree = snapshot.card.worktree as string;
    assert.equal(snapshot.card.attempt, 1);

    board.retry(taskId, "main");
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `${runId}/${taskId}`);
    board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "new attempt" });
    board.rework(taskId, "main", "a real new attempt");
    assert.equal(board.getTask(taskId)?.attempt, 2);

    const calls: string[] = [];
    const second = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c8attempt2", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackResumeExecutor(2, calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls[0], "implement-card-1", "another attempt restarts at card 1");
    assert.equal(second.merged, 1);
    const after = readCard(repo, runId, taskId)?.card;
    assert.equal(after?.attempt, 2);
    assert.match(path.basename(after?.worktree as string), /-a2-/);
    assert.notEqual(after?.worktree, oldWorktree);
  });

  void it("C8: cross-run reuse keeps stack_run, one card and the card's branch/base ledger", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runIdA = "run-c8succ";
    const taskId = createStackTask(board, teamId, "succeeded resume");
    // Passes in the card worktree (one commit) and fails once the merge adds a
    // second commit, so the external path is the only thing that sees it.
    const postGateFails = [
      { name: "post-merge-only", command: 'test "$(git rev-list --count HEAD)" -le 1' },
    ];
    const firstCalls: string[] = [];
    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runIdA, fakeExecutor({ run: () => undefined }).executor),
      checks: postGateFails,
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(firstCalls), modelFor: defaultStackModelFor },
    });
    assert.equal(first.blocked, 1);
    assert.match(
      board.getTask(taskId)?.blockedReason ?? "",
      /post-merge gate failed.*merge rolled back/,
    );
    assert.equal(
      Number(git(repo, "rev-list", "--count", "HEAD")),
      1,
      "the post-merge gate rolled this run's merge back",
    );
    const succeeded = readCard(repo, runIdA, taskId)?.card;
    assert.equal(succeeded?.status, "succeeded", "the card is kept as success evidence");
    const worktree = succeeded?.worktree as string;
    const branch = succeeded?.worktreeBranch as string;
    const baseCommit = succeeded?.worktreeBaseCommit as string;
    assert.ok(worktree && branch && baseCommit);
    assert.ok(fs.existsSync(worktree), "the worktree survives a post-merge failure");
    assert.notEqual(git(repo, "branch", "--list", branch), "", "the branch survives");
    const usageLength = succeeded?.usage.length as number;

    // Cross-run: a new runId reuses the old stack_run/card, commits the live
    // worktree and accepts it once the gate is clean.
    board.retry(taskId, "main");
    const crossCalls: string[] = [];
    const runIdB = "run-c8succnext";
    const cross = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runIdB, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(crossCalls), modelFor: defaultStackModelFor },
    });
    assert.equal(crossCalls.length, 0, "a succeeded card opens no session");
    assert.equal(cross.merged, 1);
    assert.equal(board.getTask(taskId)?.status, "done");
    assert.equal(board.getTask(taskId)?.stackRun, runIdA, "the old stack run is kept");
    assert.equal(readCard(repo, runIdB, taskId), undefined, "no second card.json is created");
    const after = readCard(repo, runIdA, taskId)?.card;
    assert.equal(after?.worktreeBranch, branch, "branch is read from the durable card");
    assert.equal(after?.worktreeBaseCommit, baseCommit, "base is read from the durable card");
    assert.equal(after?.usage.length, usageLength, "the ledger is not duplicated");
    assert.equal(fs.existsSync(worktree), false, "accept removes the reused worktree");
    assert.equal(after?.status, "succeeded");
  });

  void it("C8: lifecycle keeps the worktree on blocked and interrupted runs", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const blockedTask = createStackTask(board, teamId, "blocked card");
    const blockedCalls: string[] = [];
    const base = stackResumeExecutor(1, blockedCalls);
    const blocking: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (input.step.id === "implement-card-1") {
          blockedCalls.push(input.step.id);
          return ok(
            input,
            JSON.stringify({
              status: "blocked",
              defect: "spec",
              card: "card-1",
              evidence: ["test — blocked"],
              conflict: "test",
              minimal_fix: "test",
            }),
          );
        }
        return base.run(input);
      },
    };
    const blockedRun = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c8blocked", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: blocking, modelFor: defaultStackModelFor },
    });
    assert.equal(blockedRun.blocked, 1);
    const blockedCard = readCard(repo, "run-c8blocked", blockedTask)?.card;
    assert.equal(blockedCard?.status, "blocked");
    assert.ok(fs.existsSync(blockedCard?.worktree as string), "blocked keeps the worktree");

    const interruptedTask = createStackTask(board, teamId, "interrupted card");
    const controller = new AbortController();
    const interruptedCalls: string[] = [];
    const inner = stackResumeExecutor(1, interruptedCalls);
    const aborting: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        const result = await inner.run(input);
        if (input.step.id === "implement-card-1") controller.abort();
        return result;
      },
    };
    const interruptedRun = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c8interrupted", fakeExecutor({ run: () => undefined }).executor),
      signal: controller.signal,
      cardStack: { agents: STACK_AGENTS, executor: aborting, modelFor: defaultStackModelFor },
    });
    assert.equal(interruptedRun.blocked, 1);
    const interruptedCard = readCard(repo, "run-c8interrupted", interruptedTask)?.card;
    assert.equal(interruptedCard?.status, "interrupted");
    assert.ok(fs.existsSync(interruptedCard?.worktree as string), "interrupted keeps the worktree");
  });

  void it("C8: a cancelled card does not resume and keeps its worktree", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const runId = "run-c8cancelled";
    const { taskId, snapshot } = await failedCard2Run(repo, board, teamId, runId);
    const worktree = snapshot.card.worktree as string;

    board.retry(taskId, "main");
    writeCard(
      repo,
      { ...snapshot.card, status: "cancelled" },
      { expectFileHash: snapshot.fileHash },
    );

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      resume: true,
      cardStack: { agents: STACK_AGENTS, executor: stackResumeExecutor(2, calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0, "a cancelled card opens no session");
    assert.equal(result.blocked, 0);
    assert.equal(readCard(repo, runId, taskId)?.card.status, "cancelled");
    assert.ok(fs.existsSync(worktree), "cancelled keeps the worktree");
    assert.equal(board.getTask(taskId)?.status, "backlog");
  });

  void it("C5: an unknown stack model fails before claim without mutations", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = board.createTask({
      teamId,
      title: "unknown model",
      goal: "goal for unknown model",
      actor: "lead",
      flow: "stack",
      model: "provider/unknown-model",
    }).boardTaskId;
    const { executor, calls } = fakeExecutor({ run: () => undefined });
    const agents = STACK_AGENTS;
    const agentRefs = [
      agents.architect,
      agents.planner,
      agents.reviewer,
      agents.implementer,
      agents.verifier,
      agents.implementerLocal as string,
    ].map((id) => ({ id, model: "test/model#high" }));
    const eventsBefore = board.events({ taskId }).length;

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-unknownmodel", executor),
        agents: agentRefs,
        cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(), modelFor: defaultStackModelFor },
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /effective implementer model "provider\/unknown-model" is not known/.test(error.message),
    );

    assert.equal(board.getTask(taskId)?.status, "backlog");
    assert.equal(board.getTask(taskId)?.stackRun, undefined);
    assert.equal(board.events({ taskId }).length, eventsBefore);
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(cardDirFor(repo, "run-unknownmodel", taskId)), false);
  });

  void it("C10: a merge conflict leaves the card succeeded and keeps branch/worktree", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "conflicting merge");
    const runId = "run-c10conflict";
    const inner = stackFullExecutor();
    const conflicting: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (input.step.id === "plan") {
          // This scenario writes readme.md in the worktree, so the plan's
          // card scope must declare it (K4 scope check).
          const plan = JSON.parse(stackPlanText()) as { cards: Array<Record<string, unknown>> };
          plan.cards[0].files = ["card-artifacts", "readme.md"];
          return ok(input, JSON.stringify(plan));
        }
        if (input.step.id === "implement-card-1") {
          // The worktree changes readme.md; the project gains its own commit on
          // the same file, so the external merge must conflict.
          fs.writeFileSync(path.join(input.workDir, "readme.md"), "worktree\n", "utf-8");
          fs.writeFileSync(path.join(repo, "readme.md"), "project\n", "utf-8");
          git(repo, "add", "readme.md");
          git(repo, "commit", "-qm", "project side");
        }
        return inner.run(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: conflicting, modelFor: defaultStackModelFor },
    });

    assert.equal(board.getTask(taskId)?.status, "review");
    assert.equal(board.getTask(taskId)?.verification?.status, "failed");
    assert.equal(result.merged, 0);
    assert.equal(result.review, 1);
    const card = readCard(repo, runId, taskId)?.card;
    assert.equal(card?.status, "succeeded", "the card stays as success evidence");
    const worktree = card?.worktree as string;
    const branch = card?.worktreeBranch as string;
    assert.ok(fs.existsSync(worktree), "the worktree is preserved on merge failure");
    assert.notEqual(git(repo, "branch", "--list", branch), "", "the branch is preserved");
    assert.equal(board.getTask(taskId)?.status === "done", false);
  });

  void it("C10: a pre-existing failing check is baseline, a newly failing one blocks", async () => {
    const alwaysRed = [{ name: "pre-existing", command: "test -f never-existed.txt" }];
    const newRed = { name: "post-merge-only", command: 'test "$(git rev-list --count HEAD)" -le 1' };

    const clean = makeRepo();
    const cleanBoard = makeBoard(clean);
    const cleanTask = createStackTask(cleanBoard.board, cleanBoard.teamId, "baseline green");
    const cleanResult = await runCodingTeam({} as OpenCodeClient, cleanBoard.board, {
      ...teamOptions(clean, cleanBoard.teamId, "run-c10baseline", fakeExecutor({ run: () => undefined }).executor),
      checks: alwaysRed,
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(), modelFor: defaultStackModelFor },
    });
    assert.equal(cleanResult.merged, 1, cleanResult.tasks[0]?.reason ?? "");
    assert.equal(cleanBoard.board.getTask(cleanTask)?.status, "done");
    assert.equal(
      cleanBoard.board.getTask(cleanTask)?.verification?.status,
      "passed",
      "the pre-existing failure is not charged to this run",
    );

    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "baseline new red");
    const blocked = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c10baseline2", fakeExecutor({ run: () => undefined }).executor),
      // The new check runs first: the post-merge gate stops on the first
      // failure, so it must be the one that fails after the merge.
      checks: [newRed, ...alwaysRed],
      cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(), modelFor: defaultStackModelFor },
    });
    assert.equal(blocked.merged, 0);
    assert.equal(blocked.blocked, 1);
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /post-merge gate failed/);
    assert.match(board.getTask(taskId)?.blockedReason ?? "", /post-merge-only/);
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.equal(readCard(repo, "run-c10baseline2", taskId)?.card.status, "succeeded");
  });

  for (const document of ["SPEC.md", "PLAN.md", "plan.json"]) {
    void it(`C10: editing ${document} before the external path blocks without commit or merge`, async () => {
      const repo = makeRepo();
      const { board, teamId } = makeBoard(repo);
      const taskId = createStackTask(board, teamId, `drift ${document}`);
      const runId = `run-c10drift${document.replace(/[^a-zA-Z0-9]/g, "")}`;
      const headBefore = git(repo, "rev-parse", "HEAD");
      const inner = stackFullExecutor();
      const drifting: Executor = {
        async run(input: ExecutorInput): Promise<StepExecution> {
          const result = await inner.run(input);
          if (input.step.id === "close") {
            fs.writeFileSync(
              path.join(cardDirFor(repo, runId, taskId), document),
              "# edited after approval\n",
              "utf-8",
            );
          }
          return result;
        },
      };

      const result = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
        cardStack: { agents: STACK_AGENTS, executor: drifting, modelFor: defaultStackModelFor },
      });

      assert.equal(board.getTask(taskId)?.status, "blocked");
      assert.match(board.getTask(taskId)?.blockedReason ?? "", /invalid_checkpoint/);
      assert.equal(readCard(repo, runId, taskId)?.card.status, "blocked");
      assert.equal(result.blocked, 1);
      assert.equal(git(repo, "rev-parse", "HEAD"), headBefore, "no commit and no merge ran");
      assert.equal(git(repo, "branch", "--list", `deus/t-${taskId}-*`), "");
    });
  }

  void it("C10: a stack card with no changes is blocked for a human, not accepted", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "no changes");
    const runId = "run-c10nochanges";
    const cleanExecutor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (input.step.id === "plan") return ok(input, stackPlanText());
        if (input.step.id === "plan-review") return ok(input, stackPassVerdict());
        if (input.step.id.startsWith("verify-")) return ok(input, stackPassVerdict());
        if (input.step.id === "implement-card-1") {
          // The card needs a change to pass its own step check; close then
          // reverts it, so the external commit sees a clean worktree.
          const dir = path.join(input.workDir, "card-artifacts");
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, "temporary.txt"), "temporary\n", "utf-8");
          return ok(input, "Implemented.");
        }
        if (input.step.id === "close") {
          fs.rmSync(path.join(input.workDir, "card-artifacts"), { recursive: true, force: true });
          return ok(input, "Closed without net changes.");
        }
        return ok(input, stackDraft([]));
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: cleanExecutor, modelFor: defaultStackModelFor },
    });

    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.match(
      board.getTask(taskId)?.blockedReason ?? "",
      /stack produced no changes; a human must retry or reset/,
    );
    assert.equal(readCard(repo, runId, taskId)?.card.status, "succeeded");
    assert.equal(result.merged, 0);
    assert.equal(result.blocked, 1);
    const types = board.events({ taskId }).map((event) => event.type);
    assert.equal(types.includes("task/submitted"), false, "no submit(skipped) for a stack card");
    assert.equal(types.includes("task/accepted"), false, "no accept without a merge");
  });

  void it("C10: one failing stack card is isolated from a succeeding one", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const firstTask = createStackTask(board, teamId, "isolation pass");
    const failingTask = createStackTask(board, teamId, "isolation fail");
    const runId = "run-c10isolation";
    const inner = stackFullExecutor();
    const split: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        if (
          input.step.id === "implement-card-1" &&
          path.basename(input.workDir).includes(failingTask)
        ) {
          return { ...ok(input), status: "failed", error: "simulated internal failure" };
        }
        return inner.run(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor: split, modelFor: defaultStackModelFor },
    });

    assert.equal(board.getTask(failingTask)?.status, "blocked");
    assert.equal(board.getTask(firstTask)?.status, "done");
    assert.equal(result.merged, 1);
    assert.equal(result.blocked, 1);
    assert.equal(teamExitCode(result), 2);
    const record = loadTeamRun(repo, runId);
    assert.equal(record?.tasks.length, 2, "team.json records both cards");
    const byId = new Map(record?.tasks.map((task) => [task.boardTaskId, task.status]));
    assert.equal(byId.get(firstTask), "merged");
    assert.equal(byId.get(failingTask), "blocked");
  });

  void it("preflights a role model from the profile or stepModels", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "role preflight");
    const task = board.getTask(taskId);
    assert.ok(task);
    const runModel = "opencode-go/deepseek-v4.1-flash";
    const roleModel = "opencode-go/hy4-flash#high";
    const agents = { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" };
    const agentRefs = [
      agents.architect,
      agents.planner,
      agents.reviewer,
      agents.implementer,
      agents.verifier,
      agents.implementerLocal as string,
    ].map((id) => ({ id, model: "opencode-go/hy4-flash" }));
    const modelFor = (step: PipelineStepDef): string =>
      step.id === "discover" ? roleModel : (step.model ?? runModel);

    assert.doesNotThrow(() =>
      assertStackAvailability(
        task,
        { agents: agentRefs, model: runModel, maxCost: 0.5 },
        agents,
        modelFor,
        "team",
      ),
    );
    assert.equal(board.getTask(taskId)?.status, "backlog", "preflight does not claim");
  });

  void it("fails before claim when a role model has unknown price", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "unknown role price");
    const task = board.getTask(taskId);
    assert.ok(task);
    const runModel = "opencode-go/deepseek-v4.1-flash";
    const agents = { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" };
    const agentRefs = [
      agents.architect,
      agents.planner,
      agents.reviewer,
      agents.implementer,
      agents.verifier,
      agents.implementerLocal as string,
    ].map((id) => ({ id, model: "opencode-go/hy4-flash" }));
    const eventsBefore = board.events({ taskId }).length;
    const modelFor = (step: PipelineStepDef): string =>
      step.id === "discover" ? "acme/role-secret#high" : (step.model ?? runModel);

    assert.throws(
      () =>
        assertStackAvailability(
          task,
          { agents: agentRefs, model: runModel, maxCost: 0.5 },
          agents,
          modelFor,
          "team",
        ),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /cost is unknown for model acme\/role-secret#high/.test(error.message),
    );
    assert.equal(board.getTask(taskId)?.status, "backlog");
    assert.equal(board.getTask(taskId)?.stackRun, undefined);
    assert.equal(board.events({ taskId }).length, eventsBefore, "no board mutation");
    assert.equal(fs.existsSync(cardDirFor(repo, "run-roleunknown", taskId)), false);
  });

  void it("fails before claim when a stack role model has unknown price and --max-cost is set", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "registry role price");
    const task = board.getTask(taskId);
    assert.ok(task);
    const runModel = "opencode-go/deepseek-v4.1-flash";
    fs.mkdirSync(path.join(repo, ".opencode", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".opencode", "agents", "planner.md"),
      ["---", "description: test planner", "role: planner", "model: acme/stack-role#high", "---", ""].join("\n"),
      "utf-8",
    );
    const registry = loadRegistry(repo);
    const agents = { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" };
    const agentRefs = [
      agents.architect,
      agents.planner,
      agents.reviewer,
      agents.implementer,
      agents.verifier,
      agents.implementerLocal as string,
    ].map((id) => ({ id, model: "opencode-go/hy4-flash" }));
    const modelFor = (step: PipelineStepDef): string =>
      resolveStepModel({ step, registry, fallback: runModel });

    assert.throws(
      () =>
        assertStackAvailability(
          task,
          { agents: agentRefs, model: runModel, maxCost: 0.5 },
          agents,
          modelFor,
          "team",
        ),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /cost is unknown for model acme\/stack-role#high/.test(error.message),
    );
    assert.equal(board.getTask(taskId)?.status, "backlog");
  });
});

void describe("C6 stack per-agent budget seam", () => {
  void it("blocks a role before its session when maxSteps is reached", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "verifier step limit");
    const calls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-steplimit", fakeExecutor({ run: () => undefined }).executor),
      policies: agentPolicies({
        budgetFor: (agent) => (agent === "verifier" ? { maxSteps: 1 } : undefined),
      }),
      cardStack: { agents: STACK_AGENTS, executor: stackResumeExecutor(2, calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.includes("verify-card-1"), true, "the first verifier session runs");
    assert.equal(calls.includes("verify-card-2"), false, "the second is denied before running");
    assert.equal(board.getTask(taskId)?.status, "blocked");
    assert.notEqual(board.getTask(taskId)?.status, "done");
    assert.equal(result.merged, 0);
  });

  void it("blocks a role before its session when maxCost is unknown", () => {
    const budget = clampBudget({ maxCost: 0.5 }, undefined);
    const pending = new Map([["implementer", new Set(["run/bt-1/1"])]]);
    const view = usageForAgent(emptyAgentUsage(), pending, "implementer");
    assert.ok(view);
    const error = agentBudgetError(budget, view, "implementer", "implementing");
    assert.match(error ?? "", /cost is unknown for implementer/);
  });

  void it("counts the prior card ledger in the agent budget", () => {
    const prior = applyPriorLedgers(
      [{ taskId: "bt-1", stackRun: "run-prior" }],
      [
        {
          taskId: "bt-1",
          stackRun: "run-prior",
          usage: [
            cardUsage("run-prior/bt-1/1", {
              state: "complete",
              costKnown: true,
              cost: 0.1,
              agent: "implementer",
            }),
          ],
        },
      ],
      emptyReconcileState(),
    );
    assert.equal(prior.agentUsage.implementer?.sessions, 1);
    const view = usageForAgent(prior.agentUsage, prior.pendingByAgent, "implementer");
    assert.ok(view);
    const error = agentBudgetError({ maxSteps: 1 }, view, "implementer", "implementing");
    assert.match(error ?? "", /step limit reached/);
  });

  void it("keeps auto-lead cost out of the card ledger and agent budgets", () => {
    const next = reconcileLedger(emptyReconcileState(), [
      cardUsage("run/bt-1/1", {
        state: "complete",
        costKnown: true,
        cost: 0.2,
        agent: "implementer",
      }),
    ]);
    assert.equal(next.workCost, 0.2);
    assert.equal(next.agentUsage.implementer?.cost, 0.2);
    assert.equal(Object.hasOwn(next.agentUsage, "auto-lead"), false);
    assert.equal(usageForAgent(next.agentUsage, next.pendingByAgent, "auto-lead"), undefined);
  });

  void it("allows the next session after a pending key completes known", () => {
    const key = "run/bt-1/1";
    const pending = reconcileLedger(emptyReconcileState(), [
      cardUsage(key, { state: "pending", costKnown: false, agent: "implementer" }),
    ]);
    assert.equal(
      usageForAgent(pending.agentUsage, pending.pendingByAgent, "implementer")?.costKnown,
      false,
    );

    const complete = reconcileLedger(pending, [
      cardUsage(key, { state: "complete", costKnown: true, cost: 0.1, agent: "implementer" }),
    ]);
    assert.equal(complete.pendingByAgent.size, 0);
    const view = usageForAgent(complete.agentUsage, complete.pendingByAgent, "implementer");
    assert.equal(view?.costKnown, true);
    assert.equal(view?.sessions, 1);
  });

  void it("keeps a genuine unknown model unknown for the agent", () => {
    const first = reconcileLedger(emptyReconcileState(), [
      cardUsage("run/bt/1", { state: "complete", costKnown: false, agent: "implementer" }),
    ]);
    assert.equal(first.agentUsage.implementer?.costKnown, false);

    const second = reconcileLedger(first, [
      cardUsage("run/bt/2", { state: "complete", costKnown: true, cost: 0.1, agent: "implementer" }),
    ]);
    assert.equal(second.agentUsage.implementer?.costKnown, false);
  });

  void it("does not mutate agentUsage for an unresolved pending", () => {
    const base = emptyReconcileState();
    const next = reconcileLedger(base, [
      cardUsage("run/bt/1", { state: "pending", costKnown: false, agent: "implementer" }),
    ]);
    assert.equal(Object.keys(next.agentUsage).length, 0);
    assert.equal(Object.keys(base.agentUsage).length, 0);
    assert.equal(next.unresolvedPending, 1);
    assert.equal(
      usageForAgent(next.agentUsage, next.pendingByAgent, "implementer")?.costKnown,
      false,
    );
  });

  void it("preflights every stack role and the effective implementer before claim", () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "role breadth");
    const task = board.getTask(taskId);
    assert.ok(task);
    const runModel = "opencode-go/deepseek-v4.1-flash";
    const agents = { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" };
    const agentRefs = [
      agents.architect,
      agents.planner,
      agents.reviewer,
      agents.implementer,
      agents.verifier,
      agents.implementerLocal as string,
    ].map((id) => ({ id, model: "opencode-go/hy4-flash" }));
    const seen: string[] = [];
    const modelFor = (step: PipelineStepDef): string => {
      seen.push(step.agent);
      return step.model ?? "opencode-go/hy4-flash";
    };

    assert.doesNotThrow(() =>
      assertStackAvailability(
        task,
        { agents: agentRefs, model: runModel, maxCost: 0.5 },
        agents,
        modelFor,
        "team",
      ),
    );
    for (const role of [agents.architect, agents.planner, agents.reviewer, agents.verifier]) {
      assert.equal(seen.includes(role), true, `preflight resolved the ${role} role model`);
    }
    assert.equal(seen.includes(agents.implementer), true, "preflight resolved the implementer");
    assert.equal(board.getTask(taskId)?.status, "backlog", "no claim happened");
  });

  void it("fails before claim when stack agents are not provided", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = board.createTask({
      teamId,
      title: "no live agents",
      goal: "goal for no live agents",
      actor: "lead",
      flow: "stack",
      model: "acme/no-agent-price#high",
    }).boardTaskId;
    const calls: string[] = [];

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-noagents", fakeExecutor({ run: () => undefined }).executor),
        maxCost: 0.5,
        cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /cost is unknown for model acme\/no-agent-price#high/.test(error.message),
    );

    assert.equal(board.getTask(taskId)?.status, "backlog", "no claim before preflight");
    assert.equal(calls.length, 0, "no stack session runs");
    assert.equal(fs.existsSync(cardDirFor(repo, "run-noagents", taskId)), false);
  });
});

void describe("C7 end-to-end aggregate cost", () => {
  const PRICED = { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" };

  void it("keeps the flow guard when the stack runtime is absent", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "guard no runtime");

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-c7guard", fakeExecutor({ run: () => undefined }).executor),
        maxCost: 0.5,
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /flow=stack disabled in this build/.test(error.message),
    );
    assert.equal(board.getTask(taskId)?.status, "backlog");
  });

  void it("never turns an unknown stack cost into zero", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "unknown stack cost");
    const stackRun = "run-c7unknown";
    writeCardUsage(repo, taskId, stackRun, [
      completeUsageEntry(stackRun, taskId, 1, 0, false),
    ]);
    attachBacklogStackTask(board, taskId, stackRun);

    const calls: string[] = [];
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c7unknownnew", fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: PRICED, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.equal(result.costKnown, false, "unknown is not reported as known $0");
    assert.equal(loadTeamRun(repo, "run-c7unknownnew")?.summary.costKnown, false);
  });

  void it("reports the reconciled stack cost in TaskRunResult", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "reconciled cost");
    const runId = "run-c7reported";
    const calls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: PRICED, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.ok(calls.length > 0);
    const task = result.tasks.find((entry) => entry.boardTaskId === taskId);
    assert.ok(task);
    assert.equal(task.costKnown, true);
    assert.ok((task.cost ?? 0) > 0, "the stack delta is reported");
    assert.ok(Math.abs((task.cost ?? 0) - (loadTeamRun(repo, runId)?.summary.cost ?? 0)) < 1e-9);
  });
});

void describe("C7 aggregate cap e2e", () => {
  const PRICED = { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" };

  void it("stops the next session when the aggregate cap is reached", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "aggregate cap");
    const calls: string[] = [];
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        calls.push(input.step.id);
        return { ...ok(input, stackDraft([])), cost: 0.1, costKnown: true };
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c7cap", fakeExecutor({ run: () => undefined }).executor),
      maxCost: 0.1,
      cardStack: { agents: PRICED, executor, modelFor: defaultStackModelFor },
    });

    assert.deepEqual(calls, ["discover"], "the second session is denied before running");
    assert.equal(result.costCapped, true);
    assert.equal(result.costKnown, true);
    assert.equal(board.getTask(taskId)?.status, "blocked");
  });

  void it("prior $0.3 at cap $0.5 allows the session", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "prior under cap");
    const stackRun = "run-c7m1a";
    writeCardUsage(
      repo,
      taskId,
      stackRun,
      [completeUsageEntry(stackRun, taskId, 1, 0.3)],
      { phase: "discover", status: "running" },
    );
    attachBacklogStackTask(board, taskId, stackRun);
    const calls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c7m1alow", fakeExecutor({ run: () => undefined }).executor),
      maxCost: 0.5,
      cardStack: { agents: PRICED, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.ok(calls.includes("discover"), "the session runs under the cap");
    assert.equal(result.costCapped, false);
    assert.notEqual(board.getTask(taskId)?.status, "backlog");
  });

  void it("prior $0.6 at cap $0.5 stops before claim", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "prior over cap");
    const stackRun = "run-c7m1b";
    writeCardUsage(
      repo,
      taskId,
      stackRun,
      [completeUsageEntry(stackRun, taskId, 1, 0.6)],
      { phase: "discover", status: "running" },
    );
    attachBacklogStackTask(board, taskId, stackRun);
    const calls: string[] = [];

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c7m1bover", fakeExecutor({ run: () => undefined }).executor),
      maxCost: 0.5,
      cardStack: { agents: PRICED, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0, "no session runs over the cap");
    assert.equal(result.costCapped, true);
    assert.equal(board.getTask(taskId)?.status, "backlog", "no claim happened");
  });

  void it("session task plus stack prior >= cap calls no executor", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const stackTask = createStackTask(board, teamId, "m5 stack prior");
    const sessionTask = addTask(board, teamId, "m5 session sibling");
    const stackRun = "run-c7m5";
    writeCardUsage(
      repo,
      stackTask,
      stackRun,
      [completeUsageEntry(stackRun, stackTask, 1, 0.6)],
      { phase: "discover", status: "running" },
    );
    attachBacklogStackTask(board, stackTask, stackRun);
    const { executor, calls } = fakeExecutor({ run: () => undefined });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c7m5new", executor),
      maxCost: 0.5,
      cardStack: { agents: PRICED, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });

    assert.equal(calls.length, 0, "the session task never starts");
    assert.equal(board.getTask(sessionTask)?.status, "backlog");
    assert.equal(board.getTask(stackTask)?.status, "backlog");
    assert.equal(result.costCapped, true);
    assert.equal(fs.existsSync(cardDirFor(repo, "run-c7m5new", stackTask)), false);
  });

  void it("resume recomputes costKnown=true after a known complete", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "m3 known resume");
    const stackRun = "run-c7m3known";
    writeCardUsage(repo, taskId, stackRun, [
      completeUsageEntry(stackRun, taskId, 1, 0.001),
    ]);
    attachBacklogStackTask(board, taskId, stackRun);
    const runId = "run-c7m3knownrun";

    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: PRICED, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    assert.equal(first.costKnown, true);
    assert.equal(loadTeamRun(repo, runId)?.summary.costKnown, true);

    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      resume: true,
      cardStack: { agents: PRICED, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    assert.equal(resumed.costKnown, true, "a known complete ledger recomputes known");
    assert.equal(loadTeamRun(repo, runId)?.summary.costKnown, true);
  });

  void it("keeps a genuine unknown costKnown=false after resume", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "m3 unknown resume");
    const stackRun = "run-c7m3unknown";
    writeCardUsage(repo, taskId, stackRun, [
      completeUsageEntry(stackRun, taskId, 1, 0, false),
    ]);
    attachBacklogStackTask(board, taskId, stackRun);
    const runId = "run-c7m3unknownrun";

    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: PRICED, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    assert.equal(first.costKnown, false);

    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      resume: true,
      cardStack: { agents: PRICED, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    assert.equal(resumed.costKnown, false, "genuine unknown must survive resume");
    assert.equal(loadTeamRun(repo, runId)?.summary.costKnown, false);
  });

  void it("keeps the run unknown after a session-task unknown across resume", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const stackTask = createStackTask(board, teamId, "major3 stack prior");
    addTask(board, teamId, "major3 session unknown");
    const stackRun = "run-c7major3";
    writeCardUsage(repo, stackTask, stackRun, [
      completeUsageEntry(stackRun, stackTask, 1, 0.001),
    ]);
    attachBacklogStackTask(board, stackTask, stackRun);
    const runId = "run-c7major3run";

    const unknownSession: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        return { ...ok(input), cost: undefined, costKnown: false };
      },
    };

    const first = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, unknownSession),
      maxParallel: 1,
      cardStack: { agents: PRICED, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    assert.equal(first.costKnown, false, "the session unknown makes the run unknown");

    const resumed = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, unknownSession),
      resume: true,
      maxParallel: 1,
      cardStack: { agents: PRICED, executor: stackFullExecutor([]), modelFor: defaultStackModelFor },
    });
    assert.equal(
      resumed.costKnown,
      false,
      "card-ledger recompute must not heal a session-task unknown",
    );
    assert.equal(loadTeamRun(repo, runId)?.summary.costKnown, false);
  });
});

void describe("C8 selected task set", () => {
  const RUN_MODEL = "opencode-go/deepseek-v4.1-flash";

  void it("runs a session-only selection without stack roles", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const stackTask = createStackTask(board, teamId, "unselected stack");
    const sessionTask = addTask(board, teamId, "selected session");
    const { executor, calls } = fakeExecutor({
      run: (input) => {
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
      },
    });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-c8sessiononly", executor),
      taskIds: [sessionTask],
      maxCost: 0.5,
    });

    assert.equal(calls.length, 1, "only the selected session task runs");
    assert.equal(result.merged, 1);
    assert.equal(board.getTask(sessionTask)?.status, "done");
    assert.equal(board.getTask(stackTask)?.status, "backlog", "the stack card is untouched");
    assert.equal(calls.length, 1);
  });

  void it("fails before claim for a selected stack card without roles", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const stackTask = createStackTask(board, teamId, "selected stack");
    const calls: string[] = [];
    const eventsBefore = board.events({ taskId: stackTask }).length;

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-c8noroles", fakeExecutor({ run: () => undefined }).executor),
        taskIds: [stackTask],
        maxCost: 0.5,
        agents: [{ id: "build", model: RUN_MODEL }],
        cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls), modelFor: defaultStackModelFor },
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /stack role agent "architect" is not available/.test(error.message),
    );

    assert.equal(board.getTask(stackTask)?.status, "backlog", "no claim before roles resolve");
    assert.equal(board.getTask(stackTask)?.stackRun, undefined);
    assert.equal(board.events({ taskId: stackTask }).length, eventsBefore);
    assert.equal(calls.length, 0);
  });
});

void describe("C8 stackModelFor profile/stepModels", () => {
  function registryWithCloudArchitect(): string {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, ".opencode", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".opencode", "agents", "architect.md"),
      ["---", "description: architect", "role: architect", "model: cloud/architect#high", "---", ""].join("\n"),
      "utf-8",
    );
    return repo;
  }

  const discover = { id: "discover", agent: "architect", task: "" };

  void it("resolves profile, explicit and stepModels in the same order as the pipeline", () => {
    const repo = registryWithCloudArchitect();

    const local = stackModelFor({ projectDir: repo, model: "run/model#high", profile: "local" });
    assert.equal(local(discover), PROFILE_MODELS.local.architect);

    const dflt = stackModelFor({ projectDir: repo, model: "run/model#high", profile: "default" });
    assert.equal(dflt(discover), PROFILE_MODELS.default.architect);

    const explicit = stackModelFor({
      projectDir: repo,
      model: "explicit/model#high",
      modelExplicit: true,
      profile: "local",
    });
    assert.equal(explicit(discover), "explicit/model#high");

    const stepped = stackModelFor({
      projectDir: repo,
      model: "run/model#high",
      profile: "local",
      stepModels: { discover: "step-model/model#high" },
    });
    assert.equal(stepped(discover), "step-model/model#high");
  });

  void it("feeds the same profile model to executor and ledger", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "profile wiring");
    const runId = "run-c8profile";
    const modelFor = stackModelFor({
      projectDir: repo,
      model: "run/model#high",
      profile: "local",
    });
    const seen: Array<{ id: string; model: string }> = [];
    const inner = stackFullExecutor([]);
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        seen.push({ id: input.step.id, model: modelFor(input.step) });
        return inner.run(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      cardStack: { agents: STACK_AGENTS, executor, modelFor },
    });

    assert.equal(result.errors, 0);
    const card = readCard(repo, runId, taskId)?.card;
    assert.ok(card);
    const discoverEntry = card.usage.find((entry) => entry.role === "architect");
    assert.ok(discoverEntry);
    assert.equal(discoverEntry.model, PROFILE_MODELS.local.architect);
    const executorModel = seen.find((step) => step.id === "discover")?.model;
    assert.equal(executorModel, discoverEntry.model, "executor and ledger share modelFor");
  });
});

void describe("C9b claim-holder assignee", () => {
  void it("resumes a stack card after spec-ready when the claim-holder assignee is the team lead", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "lead claim-holder");
    const runId = "run-c9blead";

    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `${runId}/${taskId}`);
    board.attachStackRun(taskId, runId, claim.claimToken);
    board.awaitSpec(taskId, "main", { claimToken: claim.claimToken, stackRun: runId });
    board.markSpecReady(taskId, "main", { stackRun: runId });

    assert.equal(board.getTask(taskId)?.status, "backlog");
    assert.equal(board.getTask(taskId)?.assignee, "main", "the claim-holder stays as bookkeeping");

    const calls: string[] = [];
    const seen: Array<{ id: string; agent: string }> = [];
    const inner = stackFullExecutor(calls);
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        seen.push({ id: input.step.id, agent: input.step.agent });
        return inner.run(input);
      },
    };
    // Live-like agent list: without the worker-assignee escape the availability
    // check sees the non-live claim holder "main" and rejects with invalid_input.
    const agentRefs = [
      STACK_AGENTS.architect,
      STACK_AGENTS.planner,
      STACK_AGENTS.reviewer,
      STACK_AGENTS.implementer,
      STACK_AGENTS.verifier,
    ].map((id) => ({ id, model: "opencode-go/hy4-flash" }));
    agentRefs.push({ id: STACK_AGENTS.implementerLocal as string, model: "test/local-model" });

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      actor: "main",
      agents: agentRefs,
      cardStack: { agents: STACK_AGENTS, executor, modelFor: defaultStackModelFor },
    });

    assert.equal(result.errors, 0, "the claim-holder is not an unknown agent");
    assert.equal(calls.includes("implement-card-1"), true, "resume reaches implementing");
    assert.notEqual(
      seen.find((step) => step.id === "implement-card-1")?.agent,
      "main",
      "the implementer never runs as the claim holder",
    );
    assert.equal(
      seen.find((step) => step.id === "implement-card-1")?.agent,
      "implementer-local",
      "mechanical routing picks the local implementer",
    );
    assert.equal(board.getTask(taskId)?.assignee, "main", "bookkeeping assignee is not rewritten");
    assert.equal(board.getTask(taskId)?.status, "done");
  });

  void it("still honors an explicit worker assignee on resume", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = board.createTask({
      teamId,
      title: "explicit worker",
      goal: "goal for explicit worker",
      actor: "lead",
      flow: "stack",
      assignee: "custom-worker",
    }).boardTaskId;
    const runId = "run-c9bworker";
    const seen: Array<{ id: string; agent: string }> = [];
    const inner = stackFullExecutor([]);
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        seen.push({ id: input.step.id, agent: input.step.agent });
        return inner.run(input);
      },
    };
    const agentRefs = [
      STACK_AGENTS.architect,
      STACK_AGENTS.planner,
      STACK_AGENTS.reviewer,
      STACK_AGENTS.implementer,
      STACK_AGENTS.verifier,
      STACK_AGENTS.implementerLocal as string,
      "custom-worker",
    ].map((id) => ({ id, model: "opencode-go/hy4-flash" }));

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      agents: agentRefs,
      cardStack: { agents: STACK_AGENTS, executor, modelFor: defaultStackModelFor },
    });

    assert.equal(result.errors, 0);
    assert.equal(
      seen.find((step) => step.id === "implement-card-1")?.agent,
      "custom-worker",
      "an explicit worker assignee still routes the implementer",
    );
  });

  void it("treats only an empty or actor assignee as bookkeeping", () => {
    assert.equal(workerAssignee(undefined, "main"), undefined);
    assert.equal(workerAssignee("   ", "main"), undefined);
    assert.equal(workerAssignee("main", "main"), undefined);
    assert.equal(workerAssignee("custom-worker", "main"), "custom-worker");
  });
});

void describe("C1 stepModels on the real step id", () => {
  const PRICED = { ...STACK_AGENTS, implementerLocalModel: "opencode-go/hy4-flash" };

  void it("preflights stepModels override by the real discover step", async () => {
    // Unknown override price: the real discover def must reach the cost preflight.
    const badRepo = makeRepo();
    const bad = makeBoard(badRepo);
    const badTask = createStackTask(bad.board, bad.teamId, "stepModels unknown");
    const badCalls: string[] = [];
    const badModelFor = stackModelFor({
      projectDir: badRepo,
      model: "opencode-go/deepseek-v4.1-flash",
      stepModels: { discover: "acme/step-override#high" },
    });

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, bad.board, {
        ...teamOptions(badRepo, bad.teamId, "run-c1bad", fakeExecutor({ run: () => undefined }).executor),
        maxCost: 0.5,
        cardStack: { agents: PRICED, executor: stackFullExecutor(badCalls), modelFor: badModelFor },
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /cost is unknown for model acme\/step-override#high/.test(error.message),
    );
    assert.equal(bad.board.getTask(badTask)?.status, "backlog");
    assert.equal(badCalls.length, 0);

    // Known override: preflight, executor and ledger all see the same model.
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "stepModels known");
    const runId = "run-c1good";
    const override = "opencode-go/hy4-flash#high";
    const modelFor = stackModelFor({
      projectDir: repo,
      model: "opencode-go/deepseek-v4.1-flash",
      stepModels: { discover: override },
    });
    const seen: Array<{ id: string; model: string }> = [];
    const inner = stackFullExecutor([]);
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        seen.push({ id: input.step.id, model: modelFor(input.step) });
        return inner.run(input);
      },
    };

    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fakeExecutor({ run: () => undefined }).executor),
      maxCost: 0.5,
      cardStack: { agents: PRICED, executor, modelFor },
    });

    assert.equal(result.errors, 0);
    const discover = readCard(repo, runId, taskId)?.card.usage.find(
      (entry) => entry.role === "architect",
    );
    assert.ok(discover);
    assert.equal(discover.model, override);
    assert.equal(
      seen.find((step) => step.id === "discover")?.model,
      discover.model,
      "preflight/executor/ledger share the real discover model",
    );
  });
});

void describe("C2 required cardStack.modelFor", () => {
  void it("fails before claim when cardStack.modelFor is missing", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = createStackTask(board, teamId, "missing modelFor");
    const calls: string[] = [];
    const eventsBefore = board.events({ taskId }).length;

    await assert.rejects(
      runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-c2missing", fakeExecutor({ run: () => undefined }).executor),
        cardStack: { agents: STACK_AGENTS, executor: stackFullExecutor(calls) } as never,
      }),
      (error: unknown) =>
        error instanceof TeamError &&
        error.code === "invalid_input" &&
        /requires cardStack\.modelFor before claim/.test(error.message),
    );

    assert.equal(board.getTask(taskId)?.status, "backlog", "no claim without a resolver");
    assert.equal(board.getTask(taskId)?.stackRun, undefined);
    assert.equal(board.events({ taskId }).length, eventsBefore, "no board mutation");
    assert.equal(calls.length, 0, "no session starts");
    assert.equal(fs.existsSync(cardDirFor(repo, "run-c2missing", taskId)), false);
  });
});

void describe("team peer context", () => {
  /** A sibling branch of the run: one commit on top of the current HEAD. */
  function siblingBranch(repo: string, sibId: string, runId: string): string {
    const branch = `deus/t-${sibId}-a1-${shortRunId(runId)}`;
    const main = git(repo, "symbolic-ref", "--short", "HEAD");
    git(repo, "checkout", "-qb", branch);
    fs.writeFileSync(path.join(repo, "sibling.txt"), "sibling work\n", "utf-8");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "sibling finds the shared trap");
    git(repo, "checkout", "-q", main);
    return branch;
  }

  /** Every file under `dir` (outside `.git`) that carries the peer header. */
  function peerTextFiles(dir: string): string[] {
    const found: string[] = [];
    const walk = (current: string): void => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== ".git") walk(full);
        } else if (fs.readFileSync(full, "utf-8").includes("Соседние ветки этого прогона")) {
          found.push(full);
        }
      }
    };
    walk(dir);
    return found;
  }

  void it("keeps the off prompt byte-identical and anchored to the base format", async () => {
    const run = async (extra: { peerContext?: "off" }) => {
      const repo = makeRepo();
      const { board, teamId } = makeBoard(repo);
      const taskId = addTask(board, teamId, "minimal");
      const fake = fakeExecutor({
        run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
      });
      const result = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-peeroff", fake.executor),
        ...extra,
      });
      const messages = board.events({ taskId }).filter((event) => event.type === "task/message").length;
      board.close();
      return { result, prompt: fake.prompts[0], messages };
    };

    const explicit = await run({ peerContext: "off" });
    const implicit = await run({});

    assert.equal(explicit.result.merged, 1, explicit.result.tasks[0]?.reason ?? "");
    assert.equal(implicit.result.merged, 1, implicit.result.tasks[0]?.reason ?? "");
    assert.equal(explicit.prompt, implicit.prompt, "`off` must not change the prompt");
    assert.doesNotMatch(explicit.prompt, /Соседние ветки этого прогона/);
    assert.equal(explicit.messages, 0, "off writes no runner note");

    // Anchor: the exact base prompt of a minimal card (no notes, no diff).
    assert.equal(
      explicit.prompt,
      [
        "Ты работаешь в отдельном git worktree этой задачи.",
        "",
        "Задача: minimal",
        "",
        "Цель: goal for minimal",
        "",
        "Правила:",
        "- меняй файлы только в этом каталоге;",
        "- не делай git commit, merge, rebase или push: коммит и слияние выполнит раннер;",
        "- не трогай `.deus/**`;",
        "- в конце перечисли изменённые файлы и что проверил.",
      ].join("\n"),
    );
  });

  void it("injects the neighbor summary into the worker prompt", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const selfId = addTask(board, teamId, "self work");
    const sibId = addTask(board, teamId, "sib work");

    const runId = "run-peersummary";
    const branch = siblingBranch(repo, sibId, runId);
    board.addMessage(sibId, "runner", "sib found the shared trap in store.mjs");

    // A branch of another run and a card of another team must not leak in.
    git(repo, "branch", `deus/t-${sibId}-a1-${shortRunId("run-other")}`);
    const other = board.createTeam({ name: "peer-other", goal: "other team", leadAgent: "build" });
    const otherTaskId = addTask(board, other.teamId, "other team work");
    git(repo, "branch", `deus/t-${otherTaskId}-a1-${shortRunId(runId)}`);

    const fake = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "self.txt"), "self\n", "utf-8"),
    });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fake.executor),
      taskIds: [selfId],
      peerContext: "summary",
    });

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    const prompt = fake.prompts[0];
    assert.match(prompt, /Соседние ветки этого прогона/);
    assert.match(prompt, /Правила кооперации с соседями/);
    assert.match(prompt, /share early/);
    assert.match(prompt, /verify independently/);
    assert.match(prompt, /avoid blind agreement/);
    assert.ok(prompt.includes(sibId), "the neighbor card id is shown");
    assert.ok(prompt.includes(branch), "the neighbor branch is shown");
    assert.match(prompt, /sibling finds the shared trap/, "the neighbor commit is shown");
    assert.match(prompt, /1 file changed/, "the diffstat shortstat is shown");
    assert.match(prompt, /sib found the shared trap in store\.mjs/, "the neighbor note is shown");
    assert.ok(
      !prompt.includes(`deus/t-${otherTaskId}-a1-${shortRunId(runId)}`),
      "another team's branch leaks not",
    );
    assert.ok(
      !prompt.includes(`deus/t-${sibId}-a1-${shortRunId("run-other")}`),
      "another run's branch leaks not",
    );
    board.close();
  });

  void it("injects the richer neighbor snapshot in full mode", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const selfId = addTask(board, teamId, "self work");
    const sibId = addTask(board, teamId, "sib work");

    const runId = "run-peerfull";
    const branch = siblingBranch(repo, sibId, runId);
    // A second commit so full mode shows more than one commit.
    const main = git(repo, "symbolic-ref", "--short", "HEAD");
    git(repo, "checkout", "-q", branch);
    fs.writeFileSync(path.join(repo, "sibling2.txt"), "sib2\n", "utf-8");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "sibling second commit");
    git(repo, "checkout", "-q", main);

    board.addMessage(sibId, "runner", "older note");
    board.addMessage(sibId, "runner", "newer note");

    const fake = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "self.txt"), "self\n", "utf-8"),
    });
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, fake.executor),
      taskIds: [selfId],
      peerContext: "full",
    });

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    const prompt = fake.prompts[0];
    assert.match(prompt, /Соседние ветки этого прогона/);
    assert.match(prompt, /коммиты: /, "full lists the commits");
    assert.match(prompt, /sibling second commit/);
    assert.match(prompt, /sibling finds the shared trap/);
    assert.match(prompt, /diffstat: /, "full keeps the diffstat");
    assert.ok(prompt.includes("sibling.txt"), "the per-file diffstat line is shown");
    assert.match(prompt, /заметки: /, "full lists the notes");
    assert.match(prompt, /«older note»/);
    assert.match(prompt, /«newer note»/);
    assert.ok(prompt.includes(branch), "the neighbor branch is shown");
    board.close();
  });

  void it("shows prior-attempt neighbors on resume and does not rerun the finished one", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const selfId = addTask(board, teamId, "self work");
    const sibId = addTask(board, teamId, "sib work");

    const runId = "run-peerresume";
    const branch = `deus/t-${sibId}-a1-${shortRunId(runId)}`;

    // The first launch of this run finishes only the sibling and keeps its
    // branch and worktree.
    const first = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "sibling.txt"), "sib\n", "utf-8"),
    });
    const firstResult = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, first.executor),
      taskIds: [sibId],
      keepWorktrees: true,
    });
    assert.equal(firstResult.merged, 1, firstResult.tasks[0]?.reason ?? "");
    assert.equal(first.calls.length, 1);
    assert.equal(board.getTask(sibId)?.status, "done");
    assert.ok(
      git(repo, "branch", "--list", `deus/t-${sibId}-*`).includes(branch),
      "the finished sibling keeps its branch",
    );

    // The runner posts the sibling result before the resume.
    board.addMessage(sibId, "runner", "sib posted its finding");

    // The resume continues the same run: the finished sibling is not rerun,
    // and the new prompt is rebuilt from the current branches and notes.
    const second = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "self.txt"), "self\n", "utf-8"),
    });
    const secondResult = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, second.executor),
      resume: true,
      peerContext: "summary",
    });

    assert.equal(second.calls.length, 1, "only the unfinished task runs");
    assert.equal(secondResult.merged, 1, secondResult.tasks[0]?.reason ?? "");
    assert.equal(secondResult.tasks.length, 1);
    assert.equal(secondResult.tasks[0].boardTaskId, selfId);
    const prompt = second.prompts[0];
    assert.match(prompt, /Задача: self work/);
    assert.match(prompt, /Соседние ветки этого прогона/);
    assert.ok(prompt.includes(branch), "the kept sibling branch is visible");
    assert.match(prompt, /sib posted its finding/, "the sibling note is visible");
    board.close();
  });

  void it("isolates checks, artifacts and the worktree from the peer block", async () => {
    const runId = "run-peeriso";
    const arms: Array<{
      repo: string;
      prompt: string;
      result: Awaited<ReturnType<typeof runCodingTeam>>;
      worktreeHasPeerText: boolean;
    }> = [];

    for (const peerContext of ["off", "summary"] as const) {
      const repo = makeRepo();
      const { board, teamId } = makeBoard(repo);
      const selfId = addTask(board, teamId, "self work");
      const sibId = addTask(board, teamId, "sib work");
      siblingBranch(repo, sibId, runId);
      board.addMessage(sibId, "runner", "sib note");

      let worktreeHasPeerText = false;
      const fake = fakeExecutor({
        run: (input) => {
          fs.writeFileSync(path.join(input.workDir, "self.txt"), "self\n", "utf-8");
          worktreeHasPeerText = peerTextFiles(input.workDir).length > 0;
        },
      });
      const result = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, runId, fake.executor),
        taskIds: [selfId],
        peerContext,
      });
      board.close();
      arms.push({ repo, prompt: fake.prompts[0], result, worktreeHasPeerText });
    }

    const [off, summary] = arms;
    assert.equal(off.result.merged, 1, off.result.tasks[0]?.reason ?? "");
    assert.equal(summary.result.merged, 1, summary.result.tasks[0]?.reason ?? "");
    assert.doesNotMatch(off.prompt, /Соседние ветки этого прогона/);
    assert.match(summary.prompt, /Соседние ветки этого прогона/);

    // The same checks and the same verdicts.
    const verdict = (arm: (typeof arms)[number]): unknown => [
      arm.result.tasks[0]?.status,
      arm.result.tasks[0]?.boardStatus,
      arm.result.tasks[0]?.gate?.status,
      arm.result.tasks[0]?.gate?.checks.map((check) => [check.name, check.command, check.status]),
      arm.result.finalGate?.status,
    ];
    assert.equal(off.result.tasks[0]?.status, "merged");
    assert.equal(summary.result.tasks[0]?.status, "merged");
    assert.deepEqual(verdict(off), verdict(summary));

    // The peer text lives only in the prompt: not in the worktree, not on disk.
    assert.equal(off.worktreeHasPeerText, false);
    assert.equal(summary.worktreeHasPeerText, false);
    for (const arm of arms) {
      assert.deepEqual(peerTextFiles(arm.repo), [], "peer text leaked to disk");
    }

    // The artifact schemas are unchanged.
    const teamOff = JSON.parse(fs.readFileSync(teamRecordFile(off.repo, runId), "utf-8"));
    const teamSummary = JSON.parse(fs.readFileSync(teamRecordFile(summary.repo, runId), "utf-8"));
    assert.deepEqual(Object.keys(teamOff).sort(), Object.keys(teamSummary).sort());
    assert.deepEqual(
      Object.keys((teamOff.summary ?? {}) as object).sort(),
      Object.keys((teamSummary.summary ?? {}) as object).sort(),
    );
    const runOff = JSON.parse(
      fs.readFileSync(path.join(off.repo, ".deus", "runs", runId, "run.json"), "utf-8"),
    );
    const runSummary = JSON.parse(
      fs.readFileSync(path.join(summary.repo, ".deus", "runs", runId, "run.json"), "utf-8"),
    );
    assert.deepEqual(Object.keys(runOff).sort(), Object.keys(runSummary).sort());
  });

  void it("posts the worker result once per attempt, truncated to 2000 chars", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "long result");
    const longText = `FINDING-${"x".repeat(2992)}`; // 3000 chars
    const prompts: string[] = [];
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        prompts.push(input.prompt);
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        return { ...ok(input), text: longText, transcript: longText };
      },
    };
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-peerpost", executor),
      peerContext: "summary",
    });

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    const notes = board.events({ taskId }).filter((event) => event.type === "task/message");
    assert.equal(notes.length, 1, "exactly one runner note per attempt");
    const text = (notes[0].payload as { text?: unknown }).text;
    assert.equal(typeof text, "string");
    assert.ok((text as string).length <= 2000, "the note is clipped to 2000 chars");
    assert.ok((text as string).startsWith("FINDING-"), "the note starts with the worker result");
    assert.equal(text, `${longText.slice(0, 1999)}…`);
    board.close();
  });

  void it("writes no runner note for off or for an empty result", async () => {
    const arms = [
      { peerContext: "off" as const, text: "done" },
      { peerContext: "summary" as const, text: "   \n " },
    ];
    for (const arm of arms) {
      const repo = makeRepo();
      const { board, teamId } = makeBoard(repo);
      const taskId = addTask(board, teamId, "no note");
      const executor: Executor = {
        async run(input: ExecutorInput): Promise<StepExecution> {
          fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
          return { ...ok(input), text: arm.text, transcript: arm.text };
        },
      };
      const result = await runCodingTeam({} as OpenCodeClient, board, {
        ...teamOptions(repo, teamId, "run-peernone", executor),
        peerContext: arm.peerContext,
      });

      assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
      const notes = board.events({ taskId }).filter((event) => event.type === "task/message");
      assert.equal(
        notes.length,
        0,
        `${arm.peerContext} with ${JSON.stringify(arm.text)} posts no note`,
      );
      board.close();
    }
  });

  void it("keeps the task alive when the note channel throws", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const taskId = addTask(board, teamId, "broken channel");
    // A board whose note channel is down: every other method still works.
    const broken: Board = Object.create(board) as Board;
    broken.addMessage = () => {
      throw new Error("board notes are down");
    };
    const fake = fakeExecutor({
      run: (input) => fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8"),
    });
    const result = await runCodingTeam({} as OpenCodeClient, broken, {
      ...teamOptions(repo, teamId, "run-peerbroken", fake.executor),
      peerContext: "summary",
    });

    assert.equal(result.merged, 1, result.tasks[0]?.reason ?? "");
    assert.equal(result.tasks[0]?.boardStatus, "done");
    assert.equal(board.getTask(taskId)?.status, "done");
    board.close();
  });

  void it("makes the posted result visible to the neighbor's prompt", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    // A higher priority sorts A before B inside the same round, and a serial
    // pool makes the order deterministic: A finishes (and posts its result)
    // before B builds its peer snapshot.
    const aId = board
      .createTask({ teamId, title: "task A", goal: "goal for task A", actor: "lead", priority: 1 })
      .boardTaskId;
    const bId = addTask(board, teamId, "task B");

    const prompts: string[] = [];
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        prompts.push(input.prompt);
        fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "work\n", "utf-8");
        const text = input.step.id === aId ? "A found the shared trap in store.mjs" : "B finished";
        return { ...ok(input), text };
      },
    };
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-peerneighbor", executor),
      maxParallel: 1,
      keepWorktrees: true,
      peerContext: "summary",
    });

    assert.equal(
      result.merged,
      2,
      result.tasks.map((task) => `${task.boardTaskId}:${task.status}`).join(", "),
    );
    const aNotes = board.events({ taskId: aId }).filter((event) => event.type === "task/message");
    assert.equal(aNotes.length, 1, "A posted exactly one note");
    assert.equal(
      (aNotes[0].payload as { text?: unknown }).text,
      "A found the shared trap in store.mjs",
    );
    const bPrompt = prompts[1];
    assert.match(bPrompt, /Соседние ветки этого прогона/);
    assert.ok(
      bPrompt.includes("A found the shared trap in store.mjs"),
      "B's prompt carries A's posted result",
    );
    assert.ok(
      bPrompt.includes(board.getTask(aId)?.artifacts[0] ?? ""),
      "A's branch is visible",
    );
    // A ran first: its own prompt was built before any neighbor existed.
    assert.match(prompts[0], /Соседних веток пока нет/);
    assert.ok(!prompts[0].includes(bId), "A does not see B before B runs");
    board.close();
  });

  void it("keeps the merged neighbor visible with the default keepWorktrees=false", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    // A higher priority sorts A before B inside the same round, and a serial
    // pool makes the order deterministic: A merges (and its branch is removed)
    // before B builds its peer snapshot.
    const aId = board
      .createTask({ teamId, title: "task A", goal: "goal for task A", actor: "lead", priority: 1 })
      .boardTaskId;
    const bId = addTask(board, teamId, "task B");

    const prompts: string[] = [];
    const executor: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        prompts.push(input.prompt);
        fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "work\n", "utf-8");
        const text = input.step.id === aId ? "A found the shared trap in store.mjs" : "B finished";
        return { ...ok(input), text, transcript: text };
      },
    };
    // `keepWorktrees` is deliberately NOT set: the default merge removes A's
    // branch, and the run record must keep the neighbor visible anyway (D-2).
    const result = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, "run-peerdefault", executor),
      maxParallel: 1,
      peerContext: "summary",
    });

    assert.equal(
      result.merged,
      2,
      result.tasks.map((task) => `${task.boardTaskId}:${task.status}`).join(", "),
    );
    assert.equal(prompts.length, 2, "both tasks ran once");

    const aBranch = board.getTask(aId)?.artifacts[0] ?? "";
    assert.ok(aBranch.startsWith("deus/t-"), `A's branch artifact: ${aBranch}`);
    assert.ok(
      !git(repo, "branch", "--list", aBranch).includes(aBranch),
      "the default merge removed A's branch",
    );

    const bPrompt = prompts[1];
    assert.match(bPrompt, /Соседние ветки этого прогона/);
    assert.ok(bPrompt.includes(aId), "A's card id is visible");
    assert.ok(bPrompt.includes(aBranch), "A's branch from the run record is visible");
    assert.ok(
      bPrompt.includes("A found the shared trap in store.mjs"),
      "A's posted note is visible",
    );
    const aCommit = loadTeamRun(repo, "run-peerdefault")?.tasks
      .find((task) => task.boardTaskId === aId)
      ?.commit;
    assert.ok(aCommit !== undefined, "the run record keeps A's commit");
    assert.ok(
      bPrompt.includes(git(repo, "log", "--format=%h %s", "-n", "1", aCommit)),
      "A's commit is visible through the recorded sha",
    );
    board.close();
  });

  void it("shows the merged neighbor on resume when the default merge removed its branch", async () => {
    const repo = makeRepo();
    const { board, teamId } = makeBoard(repo);
    const aId = addTask(board, teamId, "task A");
    const runId = "run-peerresumedefault";

    // The first launch finishes only A with the default options: the merge
    // removes A's branch, and the run record keeps A's branch and commit.
    const firstPrompts: string[] = [];
    const first: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        firstPrompts.push(input.prompt);
        fs.writeFileSync(path.join(input.workDir, "a.txt"), "a\n", "utf-8");
        const text = "A found the shared trap";
        return { ...ok(input), text, transcript: text };
      },
    };
    const firstResult = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, first),
      taskIds: [aId],
      peerContext: "summary",
    });
    assert.equal(firstResult.merged, 1, firstResult.tasks[0]?.reason ?? "");
    assert.equal(firstPrompts.length, 1);
    const aBranch = board.getTask(aId)?.artifacts[0] ?? "";
    assert.ok(
      !git(repo, "branch", "--list", aBranch).includes(aBranch),
      "the default merge removed A's branch",
    );

    const bId = addTask(board, teamId, "task B");
    const secondPrompts: string[] = [];
    const second: Executor = {
      async run(input: ExecutorInput): Promise<StepExecution> {
        secondPrompts.push(input.prompt);
        fs.writeFileSync(path.join(input.workDir, "b.txt"), "b\n", "utf-8");
        return { ...ok(input), text: "B finished", transcript: "B finished" };
      },
    };
    const secondResult = await runCodingTeam({} as OpenCodeClient, board, {
      ...teamOptions(repo, teamId, runId, second),
      resume: true,
      peerContext: "summary",
    });

    assert.equal(secondPrompts.length, 1, "the merged A is not rerun");
    assert.equal(secondResult.merged, 1, secondResult.tasks[0]?.reason ?? "");
    assert.equal(secondResult.tasks[0]?.boardTaskId, bId);
    const prompt = secondPrompts[0];
    assert.match(prompt, /Задача: task B/);
    assert.match(prompt, /Соседние ветки этого прогона/);
    assert.ok(prompt.includes(aId), "the merged neighbor is visible");
    assert.ok(prompt.includes(aBranch), "A's branch from the run record is visible");
    assert.ok(prompt.includes("A found the shared trap"), "A's note is visible");
    board.close();
  });
});
