import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { openBoard, type Board, type BoardTask } from "../../v2/board.ts";
import { planHashOf, type PlanBoardMapping } from "../../v2/plan-board-core.ts";
import {
  detectPartialPlanSet,
  findPartialPlanSets,
  type GuardTask,
} from "../../v2/plan-board-guard.ts";
import { runPlanBoardAdapter, type TeamMappingsRead } from "../../v2/plan-board.ts";
import { runCodingTeam, TeamError } from "../../v2/team.ts";
import type { OpenCodeClient } from "../../v2/client.ts";
import type { Executor, ExecutorInput, StepExecution } from "../../v2/types.ts";
import type { StackPlan, StackPlanCard } from "../../v2/stack-plan.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-plan-board-guard-"));
  tempDirs.push(dir);
  return dir;
}

void after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Synthetic helpers (unit level)
// ---------------------------------------------------------------------------

const HASH64 = "a".repeat(64);
const HASH16 = HASH64.slice(0, 16);
const OTHER64 = "b".repeat(64);

interface SynthTask extends GuardTask {
  teamId: string;
}

function markerGoal(cardId: string, planHash64: string): string {
  return `[fanout-c1 card=${cardId} plan=${planHash64.slice(0, 16)} kind=exploratory layer=0]\nWhat: x`;
}

function synthTask(
  patch: Partial<SynthTask> & { boardTaskId: string },
): SynthTask {
  return {
    flow: "session",
    status: "backlog",
    goal: "plain goal without a marker",
    teamId: "team-1",
    ...patch,
  };
}

function markerTask(
  boardTaskId: string,
  cardId: string,
  patch: Partial<SynthTask> = {},
  planHash64: string = HASH64,
): SynthTask {
  return synthTask({ boardTaskId, goal: markerGoal(cardId, planHash64), ...patch });
}

function mappingWith(taskIds: string[], planHash: string = HASH64): PlanBoardMapping {
  return {
    version: 1,
    team: "Alpha",
    teamId: "team-1",
    planFile: "plan.json",
    planHash,
    planGoal: "Goal",
    createdAt: "2026-12-12T00:00:00.000Z",
    maxParallel: 2,
    tasks: taskIds.map((taskId) => ({
      cardId: `card-${taskId}`,
      taskId,
      title: `Title ${taskId}`,
      kind: "exploratory" as const,
      layer: 0,
      dependsOn: [],
      serialDependsOn: [],
    })),
  };
}

function readOf(
  mappings: PlanBoardMapping[] = [],
  problems: TeamMappingsRead["problems"] = [],
): TeamMappingsRead {
  return { mappings, problems };
}

/** Stub board whose `list` honors the teamId filter like the real one. */
function stubBoard(tasks: readonly SynthTask[]): Board {
  return {
    list(filter: { teamId?: string }) {
      return tasks.filter((task) => filter.teamId === undefined || task.teamId === filter.teamId);
    },
  } as unknown as Board;
}

function detect(tasks: readonly SynthTask[]): ReturnType<typeof detectPartialPlanSet> {
  // Only used with an empty project dir (no mapping files on disk); verdicts
  // needing a specific mappings read go through findPartialPlanSets.
  return detectPartialPlanSet(stubBoard(tasks), { projectDir: tempDir(), teamId: "team-1" });
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

describe("plan-board crash-guard: pure verdicts", () => {
  void it("refuses a live marker group without a mapping", () => {
    const tasks = [markerTask("bt-1", "a"), markerTask("bt-2", "b")];
    const { findings, ignoredDeadGroups } = findPartialPlanSets(tasks, readOf());
    assert.equal(findings.length, 1);
    assert.equal(findings[0].reason, "no_mapping");
    assert.equal(findings[0].hash16, HASH16);
    assert.deepEqual(findings[0].markerTaskIds, ["bt-1", "bt-2"]);
    assert.deepEqual(ignoredDeadGroups, []);

    const verdict = detect(tasks);
    assert.equal(verdict.ok, false);
    if (verdict.ok) return;
    assert.match(verdict.message, new RegExp(HASH16));
    assert.match(verdict.message, /--board-from-plan/);
    assert.match(verdict.message, /bt-1/);
  });

  void it("accepts a complete mapping", () => {
    const tasks = [markerTask("bt-1", "a"), markerTask("bt-2", "b")];
    const { findings } = findPartialPlanSets(tasks, readOf([mappingWith(["bt-1", "bt-2"])]));
    assert.deepEqual(findings, []);
  });

  void it("accepts a recovered set with cancelled predecessors of the same hash16", () => {
    const tasks = [
      markerTask("bt-old-1", "a", { status: "cancelled" }),
      markerTask("bt-old-2", "b", { status: "cancelled" }),
      markerTask("bt-new-1", "a"),
      markerTask("bt-new-2", "b"),
    ];
    const { findings } = findPartialPlanSets(
      tasks,
      readOf([mappingWith(["bt-new-1", "bt-new-2"])]),
    );
    assert.deepEqual(findings, []);
  });

  void it("accepts a complete mapping with done and backlog members", () => {
    const tasks = [
      markerTask("bt-1", "a", { status: "done" }),
      markerTask("bt-2", "b", { status: "backlog" }),
    ];
    const { findings } = findPartialPlanSets(tasks, readOf([mappingWith(["bt-1", "bt-2"])]));
    assert.deepEqual(findings, []);
  });

  void it("refuses an incomplete or foreign mapping", () => {
    const tasks = [markerTask("bt-1", "a"), markerTask("bt-2", "b")];

    const missing = findPartialPlanSets(tasks, readOf([mappingWith(["bt-1"])]));
    assert.equal(missing.findings.length, 1);
    assert.equal(missing.findings[0].reason, "incomplete_mapping");
    assert.match(missing.findings[0].detail, /bt-2/);

    const foreign = findPartialPlanSets(
      tasks,
      readOf([mappingWith(["bt-1", "bt-2", "bt-other"])]),
    );
    assert.equal(foreign.findings.length, 1);
    assert.equal(foreign.findings[0].reason, "incomplete_mapping");
    assert.match(foreign.findings[0].detail, /bt-other/);
  });

  void it("refuses when one task of a complete set is cancelled", () => {
    const tasks = [
      markerTask("bt-1", "a"),
      markerTask("bt-2", "b", { status: "cancelled" }),
    ];
    const { findings } = findPartialPlanSets(tasks, readOf([mappingWith(["bt-1", "bt-2"])]));
    assert.equal(findings.length, 1);
    assert.equal(findings[0].reason, "incomplete_mapping");
    assert.deepEqual(findings[0].markerTaskIds, ["bt-1"]);
  });

  void it("ignores closed marker groups", () => {
    const cancelled = [
      markerTask("bt-1", "a", { status: "cancelled" }),
      markerTask("bt-2", "b", { status: "cancelled" }),
    ];
    const cancelledResult = findPartialPlanSets(cancelled, readOf());
    assert.deepEqual(cancelledResult.findings, []);
    assert.deepEqual(cancelledResult.ignoredDeadGroups, [HASH16]);

    const done = [
      markerTask("bt-1", "a", { status: "done" }),
      markerTask("bt-2", "b", { status: "done" }),
    ];
    const doneResult = findPartialPlanSets(done, readOf());
    assert.deepEqual(doneResult.findings, []);
    assert.deepEqual(doneResult.ignoredDeadGroups, [HASH16]);
  });

  void it("refuses a corrupt or ambiguous mapping for a live group", () => {
    const tasks = [markerTask("bt-1", "a"), markerTask("bt-2", "b")];

    const corrupt = findPartialPlanSets(
      tasks,
      readOf([], [{ file: "/proj/.deus/fanout/team-1/x.json", hash64: HASH64, reason: "mapping is not valid JSON" }]),
    );
    assert.equal(corrupt.findings.length, 1);
    assert.equal(corrupt.findings[0].reason, "invalid_mapping");

    const ambiguous = findPartialPlanSets(
      tasks,
      readOf([mappingWith(["bt-1", "bt-2"]), mappingWith(["bt-1", "bt-2"], `${"a".repeat(16)}b${"a".repeat(47)}`)]),
    );
    assert.equal(ambiguous.findings.length, 1);
    assert.equal(ambiguous.findings[0].reason, "invalid_mapping");

    // A corrupt mapping without a live group to match is the adapter's care.
    const unrelated = findPartialPlanSets(
      [synthTask({ boardTaskId: "bt-plain" })],
      readOf([], [{ file: "/proj/x.json", hash64: HASH64, reason: "broken" }]),
    );
    assert.deepEqual(unrelated.findings, []);
  });

  void it("names the new-team remedy when a live group contains a done marker", () => {
    const tasks = [
      markerTask("bt-1", "a", { status: "done" }),
      markerTask("bt-2", "b", { status: "backlog" }),
    ];
    const { findings } = findPartialPlanSets(tasks, readOf());
    assert.equal(findings.length, 1);
    assert.deepEqual(findings[0].doneMarkerIds, ["bt-1"]);

    const verdict = detect(tasks);
    assert.equal(verdict.ok, false);
    if (verdict.ok) return;
    assert.deepEqual(verdict.findings[0].doneMarkerIds, ["bt-1"]);
    assert.match(verdict.message, /новая команда/);
  });

  void it("ignores non-marker tasks and other teams", () => {
    const tasks = [
      synthTask({ boardTaskId: "bt-plain" }),
      markerTask("bt-stack", "a", { flow: "stack" }),
      markerTask("bt-foreign", "a", { teamId: "team-2" }, OTHER64),
    ];

    // Pure level: this team's tasks only (the shell filters by team).
    const own = tasks.filter((task) => task.teamId === "team-1");
    const { findings, ignoredDeadGroups } = findPartialPlanSets(own, readOf());
    assert.deepEqual(findings, []);
    assert.deepEqual(ignoredDeadGroups, []);

    // Shell level: the board list is filtered by teamId before grouping.
    const verdict = detectPartialPlanSet(stubBoard(tasks), {
      projectDir: tempDir(),
      teamId: "team-1",
    });
    assert.equal(verdict.ok, true);
  });
});

// ---------------------------------------------------------------------------
// Integration tests: runCodingTeam on a temp board (no git needed — the
// refusal happens before worktreeStatus)
// ---------------------------------------------------------------------------

function countingExecutor(): { executor: Executor; calls: string[] } {
  const calls: string[] = [];
  const executor: Executor = {
    async run(input: ExecutorInput): Promise<StepExecution> {
      calls.push(input.workDir);
      const now = new Date().toISOString();
      return {
        stepId: input.step.id,
        agent: input.step.agent,
        sessionID: `ses-${input.step.id}`,
        status: "succeeded",
        text: "done",
        transcript: "done",
        cost: 0.001,
        startedAt: now,
        endedAt: now,
        durationMs: 1,
        permissionDecisions: [],
      };
    },
  };
  return { executor, calls };
}

interface CrashSetup {
  dir: string;
  board: Board;
  teamId: string;
  markerTaskIds: string[];
  planFile: string;
  planHash: string;
  before: Map<string, string>;
}

function planCard(partial: Partial<StackPlanCard> & { id: string }): StackPlanCard {
  return {
    title: `Title ${partial.id}`,
    why: `Why ${partial.id}`,
    what: `What ${partial.id}`,
    how: [`How ${partial.id}`],
    dependsOn: [],
    degradation: `Degradation ${partial.id}`,
    checks: [`check ${partial.id}`],
    rollback: `Rollback ${partial.id}`,
    ...partial,
  };
}

function fixturePlan(): StackPlan {
  return {
    goal: "Ship the thing",
    cards: [
      planCard({ id: "a", files: ["src/a.ts"] }),
      planCard({ id: "b", files: ["src/b.ts"] }),
      planCard({ id: "c", dependsOn: ["a", "b"], files: ["src/c.ts"] }),
    ],
  };
}

/** Temp project: board with the seeded `main` team, 3 tasks, 2 of them markers of one hash, no mapping. */
function crashSetup(): CrashSetup {
  const dir = tempDir();
  const planFile = path.join(dir, "plan.json");
  const bytes = Buffer.from(`${JSON.stringify(fixturePlan(), null, 2)}\n`, "utf8");
  fs.writeFileSync(planFile, bytes);
  const planHash = planHashOf(bytes);

  const board = openBoard(dir);
  const team = board.getTeamByName("main");
  assert.ok(team);
  const markerTaskIds: string[] = [];
  for (const cardId of ["a", "b"]) {
    const task = board.createTask({
      teamId: team.teamId,
      title: `Title ${cardId}`,
      goal: markerGoal(cardId, planHash),
      flow: "session",
      actor: "fanout-adapter",
    });
    markerTaskIds.push(task.boardTaskId);
  }
  board.createTask({ teamId: team.teamId, title: "Ordinary", goal: "plain goal", actor: "lead" });

  const before = new Map(board.list({ teamId: team.teamId }).map((t: BoardTask) => [t.boardTaskId, t.status]));
  return { dir, board, teamId: team.teamId, markerTaskIds, planFile, planHash, before };
}

function teamOptions(s: CrashSetup, runId: string, executor: Executor, resume = false) {
  return {
    projectDir: s.dir,
    teamId: s.teamId,
    runId,
    ...(resume ? { resume: true } : {}),
    model: "opencode-go/deepseek-v4.1-flash",
    checks: [{ name: "readme", command: "test -f readme.md" }],
    timeoutMs: 5_000,
    executor,
  };
}

function isPartialSet(error: unknown): boolean {
  return error instanceof TeamError && error.code === "partial_set";
}

describe("plan-board crash-guard: team-run integration", () => {
  void it("refuses a partial set left by a simulated crash before any claim", async () => {
    const s = crashSetup();
    try {
      const { executor, calls } = countingExecutor();
      await assert.rejects(
        runCodingTeam({} as OpenCodeClient, s.board, teamOptions(s, "run-guard1", executor)),
        (error: unknown) => {
          assert.ok(isPartialSet(error), String(error));
          assert.match((error as Error).message, /--board-from-plan/);
          return true;
        },
      );
      assert.equal(calls.length, 0, "executor must not run for a partial set");
      const after = new Map(s.board.list({ teamId: s.teamId }).map((t) => [t.boardTaskId, t.status]));
      assert.deepEqual(after, s.before, "task statuses must be unchanged");
    } finally {
      s.board.close();
    }
  });

  void it("stale lock takeover does not mask the guard", async () => {
    const s = crashSetup();
    try {
      const child = spawnSync(process.execPath, ["-e", ""]);
      fs.mkdirSync(path.join(s.dir, ".deus"), { recursive: true });
      fs.writeFileSync(
        path.join(s.dir, ".deus", "run.lock"),
        `${JSON.stringify({ pid: child.pid, runId: "run-dead", kind: "team" })}\n`,
        "utf-8",
      );
      const { executor, calls } = countingExecutor();
      await assert.rejects(
        runCodingTeam({} as OpenCodeClient, s.board, teamOptions(s, "run-guard2", executor)),
        (error: unknown) => isPartialSet(error),
      );
      assert.equal(calls.length, 0);
      const after = new Map(s.board.list({ teamId: s.teamId }).map((t) => [t.boardTaskId, t.status]));
      assert.deepEqual(after, s.before);
    } finally {
      s.board.close();
    }
  });

  void it("recovery by the adapter clears the guard", async () => {
    const s = crashSetup();
    s.board.close();

    // Adapter recovery: backlog markers cancelled, full set + mapping created.
    runPlanBoardAdapter({
      projectDir: s.dir,
      teamName: "main",
      planFile: s.planFile,
      maxParallel: 2,
    });

    const board = openBoard(s.dir);
    try {
      const verdict = detectPartialPlanSet(board, { projectDir: s.dir, teamId: s.teamId });
      assert.equal(verdict.ok, true, verdict.ok ? "" : verdict.message);

      // A second team-run passes the guard (it then stops at the missing git
      // repo in this temp dir — the run itself is covered by C6).
      const counter = countingExecutor();
      await assert.rejects(
        runCodingTeam({} as OpenCodeClient, board, teamOptions(s, "run-guard3", counter.executor)),
        (error: unknown) => error instanceof TeamError && error.code === "not_git",
      );
      assert.equal(counter.calls.length, 0);
    } finally {
      board.close();
    }
  });

  void it("resume with a partial set is refused", async () => {
    const s = crashSetup();
    try {
      const { executor, calls } = countingExecutor();
      await assert.rejects(
        runCodingTeam({} as OpenCodeClient, s.board, teamOptions(s, "run-guard4", executor, true)),
        (error: unknown) => isPartialSet(error),
      );
      assert.equal(calls.length, 0);
      const after = new Map(s.board.list({ teamId: s.teamId }).map((t) => [t.boardTaskId, t.status]));
      assert.deepEqual(after, s.before);
    } finally {
      s.board.close();
    }
  });
});
