import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  openBoard,
  type Board,
  type BoardTask,
  type Team,
} from "../../v2/board.ts";
import { acquireProjectLock } from "../../v2/lock.ts";
import {
  ADAPTER_ACTOR,
  PlanBoardError,
  applyPlanToBoard,
  checkAdapterState,
  readTeamMappings,
  runPlanBoardAdapter,
} from "../../v2/plan-board.ts";
import {
  parseMapping,
  planBoardLayout,
  planHashOf,
  serializeMapping,
  type PlanBoardMapping,
} from "../../v2/plan-board-core.ts";
import { parseStackPlan, type StackPlan, type StackPlanCard } from "../../v2/stack-plan.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-plan-board-"));
  tempDirs.push(dir);
  return dir;
}

void after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function card(partial: Partial<StackPlanCard> & { id: string }): StackPlanCard {
  return {
    title: `Title ${partial.id}`,
    why: `Why ${partial.id}`,
    what: `What ${partial.id}`,
    how: [`How ${partial.id} one`],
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
      card({ id: "a", files: ["src/a.ts"] }),
      card({ id: "b", files: ["src/b.ts"] }),
      card({ id: "c", dependsOn: ["a", "b"], files: ["src/c.ts"], kind: "mechanical" }),
    ],
  };
}

interface Setup {
  dir: string;
  team: Team;
  planFile: string;
  planHash: string;
  plan: StackPlan;
}

function writePlan(dir: string, plan: StackPlan, name = "plan.json"): { planFile: string; planHash: string } {
  const planFile = path.join(dir, name);
  const bytes = Buffer.from(`${JSON.stringify(plan, null, 2)}\n`, "utf8");
  fs.writeFileSync(planFile, bytes);
  return { planFile, planHash: planHashOf(bytes) };
}

/** Temp project with a board holding one active team named "Alpha". */
function setup(plan: StackPlan = fixturePlan(), write = true): Setup {
  const dir = tempDir();
  const board = openBoard(dir);
  let team: Team;
  try {
    team = board.createTeam({ name: "Alpha", goal: "Alpha goal", leadAgent: "lead-alpha" });
  } finally {
    board.close();
  }
  const written = write ? writePlan(dir, plan) : { planFile: path.join(dir, "plan.json"), planHash: "" };
  return { dir, team, planFile: written.planFile, planHash: written.planHash, plan };
}

function listTasks(dir: string, teamId?: string): BoardTask[] {
  const board = openBoard(dir, { readonly: true });
  try {
    return board.list(teamId === undefined ? {} : { teamId });
  } finally {
    board.close();
  }
}

function statuses(dir: string, teamId: string): Map<string, string> {
  return new Map(listTasks(dir, teamId).map((task) => [task.boardTaskId, task.status]));
}

function run(s: Setup, overrides: Partial<Parameters<typeof runPlanBoardAdapter>[0]> = {}) {
  return runPlanBoardAdapter({
    projectDir: s.dir,
    teamName: "Alpha",
    planFile: s.planFile,
    maxParallel: 3,
    ...overrides,
  });
}

function isPlanError(code: string) {
  return (error: unknown) => error instanceof PlanBoardError && error.code === code;
}

function markerGoal(cardId: string, planHash: string, kind = "exploratory", layer = 0): string {
  return `[fanout-c1 card=${cardId} plan=${planHash.slice(0, 16)} kind=${kind} layer=${layer}]\nWhat: x`;
}

function makeMarkerTask(dir: string, s: Setup, planHash: string, cardId = "x"): BoardTask {
  const board = openBoard(dir);
  try {
    return board.createTask({
      teamId: s.team.teamId,
      title: `Marker ${cardId}`,
      goal: markerGoal(cardId, planHash),
      actor: "tester",
    });
  } finally {
    board.close();
  }
}

function completeTask(dir: string, taskId: string): void {
  const board = openBoard(dir);
  try {
    const claim = board.claim(taskId, "lead-alpha");
    assert.ok(claim, "expected to claim the task");
    board.start(taskId, claim.claimToken, `run-test/${taskId}`);
    board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(taskId, "lead-alpha");
  } finally {
    board.close();
  }
}

function cancelAll(dir: string, teamId: string): void {
  const board = openBoard(dir);
  try {
    for (const task of board.list({ teamId })) {
      if (task.status === "backlog") board.cancel(task.boardTaskId, "lead-alpha");
    }
  } finally {
    board.close();
  }
}

void describe("plan-board adapter (C4)", () => {
  void it("creates one session task per card with pinned depends_on and mapping", () => {
    const s = setup();
    const { mapping, lines } = run(s);

    assert.equal(mapping.planHash, s.planHash);
    assert.equal(mapping.team, "Alpha");
    assert.equal(mapping.teamId, s.team.teamId);
    assert.equal(mapping.planFile, "plan.json");
    assert.equal(mapping.maxParallel, 3);
    assert.deepEqual(mapping.tasks.map((t) => t.cardId), ["a", "b", "c"]);
    assert.deepEqual(mapping.tasks.map((t) => t.layer), [0, 0, 1]);
    assert.deepEqual(mapping.tasks.map((t) => t.kind), ["exploratory", "exploratory", "mechanical"]);
    assert.deepEqual(mapping.tasks[2].files, ["src/c.ts"]);
    assert.deepEqual(mapping.tasks[2].dependsOn, ["a", "b"]);

    const mappingFile = path.join(s.dir, ".deus", "fanout", s.team.teamId, `${s.planHash}.json`);
    assert.ok(fs.existsSync(mappingFile), "mapping file written");
    const parsed = parseMapping(fs.readFileSync(mappingFile, "utf8"), {
      teamId: s.team.teamId,
      planHash: s.planHash,
      planFile: "plan.json",
    });
    assert.equal(parsed.ok, true);

    const tasks = listTasks(s.dir, s.team.teamId);
    assert.equal(tasks.length, 3);
    const byCard = new Map(mapping.tasks.map((t) => [t.cardId, t.taskId]));
    for (const task of tasks) {
      assert.equal(task.flow, "session");
      assert.equal(task.stackRun, undefined);
      assert.equal(task.assignee, undefined);
      assert.equal(task.model, undefined);
      assert.equal(task.workspace, undefined);
      assert.equal(task.status, "backlog");
      assert.equal(task.createdBy, ADAPTER_ACTOR);
    }
    const taskC = tasks.find((t) => t.boardTaskId === byCard.get("c"));
    assert.ok(taskC);
    assert.deepEqual(new Set(taskC.dependsOn), new Set([byCard.get("a"), byCard.get("b")]));

    assert.equal(lines[0], `plan: ${s.planHash}`);
    assert.equal(lines[1], `team: Alpha (${s.team.teamId})`);
    assert.ok(lines[2].startsWith("mapping: "), lines[2]);
    assert.ok(lines[2].includes(mappingFile), lines[2]);
    assert.match(lines[3], /^ {2}a -> bt-\S+ layer=0 kind=exploratory files=1 depends_on=-$/);
    assert.match(lines[5], /^ {2}c -> bt-\S+ layer=1 kind=mechanical files=1 depends_on=a,b$/);
  });

  void it("refuses a second run with the same hash without touching tasks", () => {
    const s = setup();
    run(s);
    const before = statuses(s.dir, s.team.teamId);
    assert.throws(() => run(s), (error: unknown) => {
      assert.ok(error instanceof PlanBoardError);
      assert.equal(error.code, "invalid_input");
      assert.match(error.message, /already created/);
      return true;
    });
    assert.deepEqual(statuses(s.dir, s.team.teamId), before);
  });

  void it("refuses a changed plan while old tasks are live", () => {
    const s = setup();
    run(s);
    const before = statuses(s.dir, s.team.teamId);

    const changed = fixturePlan();
    changed.cards[0] = { ...changed.cards[0], title: "Title a changed" };
    const second = writePlan(s.dir, changed, "plan2.json");
    assert.notEqual(second.planHash, s.planHash);

    assert.throws(
      () => runPlanBoardAdapter({ projectDir: s.dir, teamName: "Alpha", planFile: second.planFile, maxParallel: 3 }),
      (error: unknown) => {
        assert.ok(error instanceof PlanBoardError);
        assert.match(error.message, /stale-live/);
        assert.ok(error.message.includes(s.planHash), `pinned hash in: ${error.message}`);
        return true;
      },
    );
    assert.deepEqual(statuses(s.dir, s.team.teamId), before);
  });

  void it("refuses a foreign partial set left by a crash, creating 0 new tasks", () => {
    const s = setup();
    const foreignHash = planHashOf(Buffer.from("foreign-plan-bytes", "utf8"));
    makeMarkerTask(s.dir, s, foreignHash, "x");
    makeMarkerTask(s.dir, s, foreignHash, "y");
    const before = statuses(s.dir, s.team.teamId);

    assert.throws(() => run(s), (error: unknown) => {
      assert.ok(error instanceof PlanBoardError);
      assert.match(error.message, /stale-live/);
      assert.ok(error.message.includes(foreignHash.slice(0, 16)));
      return true;
    });
    assert.deepEqual(statuses(s.dir, s.team.teamId), before);
    assert.equal(listTasks(s.dir, s.team.teamId).length, 2);
  });

  void it("refuses a foreign done set and explains the SPEC constraint", () => {
    const s = setup();
    run(s);
    for (const task of listTasks(s.dir, s.team.teamId)) completeTask(s.dir, task.boardTaskId);

    const changed = fixturePlan();
    changed.cards[1] = { ...changed.cards[1], what: "Different what" };
    const second = writePlan(s.dir, changed, "plan2.json");

    assert.throws(
      () => runPlanBoardAdapter({ projectDir: s.dir, teamName: "Alpha", planFile: second.planFile, maxParallel: 3 }),
      (error: unknown) => {
        assert.ok(error instanceof PlanBoardError);
        assert.equal(error.code, "stale_set");
        assert.match(error.message, /stale-terminal/);
        assert.match(error.message, /cancel from done is impossible/);
        assert.match(error.message, /new team/);
        return true;
      },
    );
    assert.equal(listTasks(s.dir, s.team.teamId).length, 3);
  });

  void it("allows a new hash after the old set is cancelled", () => {
    const s = setup();
    run(s);
    cancelAll(s.dir, s.team.teamId);

    const changed = fixturePlan();
    changed.cards[0] = { ...changed.cards[0], checks: ["check a again"] };
    const second = writePlan(s.dir, changed, "plan2.json");
    const { mapping } = runPlanBoardAdapter({
      projectDir: s.dir, teamName: "Alpha", planFile: second.planFile, maxParallel: 2,
    });
    assert.equal(mapping.planHash, second.planHash);
    const statusesNow = [...statuses(s.dir, s.team.teamId).values()];
    assert.equal(statusesNow.filter((st) => st === "backlog").length, 3);
    assert.equal(statusesNow.filter((st) => st === "cancelled").length, 3);
  });

  void it("same hash is refused even after all tasks are cancelled", () => {
    const s = setup();
    run(s);
    cancelAll(s.dir, s.team.teamId);
    assert.throws(() => run(s), (error: unknown) => {
      assert.ok(error instanceof PlanBoardError);
      assert.match(error.message, /already created/);
      return true;
    });
    assert.equal(listTasks(s.dir, s.team.teamId).length, 3);
  });

  void it("recovers marker tasks left by the same-hash crash", () => {
    const s = setup();
    const old1 = makeMarkerTask(s.dir, s, s.planHash, "a");
    const old2 = makeMarkerTask(s.dir, s, s.planHash, "b");

    const { mapping } = run(s);
    assert.equal(mapping.planHash, s.planHash);
    const now = statuses(s.dir, s.team.teamId);
    assert.equal(now.get(old1.boardTaskId), "cancelled");
    assert.equal(now.get(old2.boardTaskId), "cancelled");
    assert.equal(listTasks(s.dir, s.team.teamId).filter((t) => t.status === "backlog").length, 3);
    assert.ok(fs.existsSync(path.join(s.dir, ".deus", "fanout", s.team.teamId, `${s.planHash}.json`)));
  });

  void it("refuses recovery when a same-hash marker is running", () => {
    const s = setup();
    const marker = makeMarkerTask(s.dir, s, s.planHash, "a");
    const board = openBoard(s.dir);
    try {
      const claim = board.claim(marker.boardTaskId, "someone");
      assert.ok(claim);
      board.start(marker.boardTaskId, claim.claimToken, "run-test/marker");
    } finally {
      board.close();
    }
    assert.throws(() => run(s), (error: unknown) => {
      assert.ok(error instanceof PlanBoardError);
      assert.match(error.message, /stale-partial/);
      assert.ok(error.message.includes(marker.boardTaskId));
      return true;
    });
    assert.equal(listTasks(s.dir, s.team.teamId).length, 1);
  });

  void it("names the new-team remedy when a same-hash marker is done", () => {
    const s = setup();
    const marker = makeMarkerTask(s.dir, s, s.planHash, "a");
    completeTask(s.dir, marker.boardTaskId);

    assert.throws(() => run(s), (error: unknown) => {
      assert.ok(error instanceof PlanBoardError);
      assert.equal(error.code, "stale_set");
      assert.match(error.message, /stale-partial/);
      assert.match(error.message, /new team/);
      return true;
    });
    assert.equal(listTasks(s.dir, s.team.teamId).length, 1);
  });

  void it("compensates a failed creation with zero live tasks", () => {
    const s = setup();
    const createdIds: string[] = [];
    let createCalls = 0;
    const flakyOpen: typeof openBoard = (dir, options) => {
      const real = openBoard(dir, options);
      if (options?.readonly === true) return real;
      return new Proxy(real, {
        get(target, prop) {
          if (prop === "createTask") {
            return (input: Parameters<Board["createTask"]>[0]) => {
              createCalls += 1;
              if (createCalls === 3) throw new Error("boom on third create");
              const task = target.createTask(input);
              createdIds.push(task.boardTaskId);
              return task;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    assert.throws(() => run(s, { openBoard: flakyOpen }), (error: unknown) => {
      assert.ok(error instanceof PlanBoardError);
      assert.equal(createdIds.length, 2);
      for (const id of createdIds) assert.ok(error.message.includes(id), error.message);
      assert.match(error.message, /cancelled: \[/);
      return true;
    });

    const now = statuses(s.dir, s.team.teamId);
    assert.equal(now.size, 2);
    for (const id of createdIds) assert.equal(now.get(id), "cancelled");
    assert.equal(
      fs.existsSync(path.join(s.dir, ".deus", "fanout", s.team.teamId, `${s.planHash}.json`)),
      false,
      "no mapping written",
    );
  });

  void it("compensation continues when one cancel fails and names the failed id", () => {
    const s = setup();
    const createdIds: string[] = [];
    let createCalls = 0;
    const flakyOpen: typeof openBoard = (dir, options) => {
      const real = openBoard(dir, options);
      if (options?.readonly === true) return real;
      return new Proxy(real, {
        get(target, prop) {
          if (prop === "createTask") {
            return (input: Parameters<Board["createTask"]>[0]) => {
              createCalls += 1;
              if (createCalls === 3) throw new Error("boom on third create");
              const task = target.createTask(input);
              createdIds.push(task.boardTaskId);
              return task;
            };
          }
          if (prop === "cancel") {
            return (taskId: string, actor: string, claimToken?: string) => {
              if (taskId === createdIds[0]) throw new Error("not_owner: cannot cancel");
              return target.cancel(taskId, actor, claimToken);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    assert.throws(() => run(s, { openBoard: flakyOpen }), (error: unknown) => {
      assert.ok(error instanceof PlanBoardError);
      assert.ok(error.message.includes(createdIds[0]), error.message);
      assert.match(error.message, /cancel failed:/);
      return true;
    });

    const now = statuses(s.dir, s.team.teamId);
    assert.equal(now.get(createdIds[0]), "backlog", "failed cancel leaves the marker backlog");
    assert.equal(now.get(createdIds[1]), "cancelled");
  });

  void it("refuses while a live project lock exists, creating 0 tasks", () => {
    const s = setup();
    const lock = acquireProjectLock(s.dir, "other-run-1", "team");
    try {
      assert.throws(() => run(s), (error: unknown) => {
        assert.ok(error instanceof PlanBoardError);
        assert.equal(error.code, "run_busy");
        assert.match(error.message, /other-run-1/);
        return true;
      });
    } finally {
      lock.release();
    }
    assert.equal(listTasks(s.dir, s.team.teamId).length, 0);
  });

  void it("refuses a corrupt or mismatched mapping with the file path", () => {
    const base = (s: Setup, overrides: Partial<PlanBoardMapping> = {}): PlanBoardMapping => ({
      version: 1,
      team: "Alpha",
      teamId: s.team.teamId,
      planFile: "plan.json",
      planHash: s.planHash,
      planGoal: "Ship the thing",
      createdAt: "2026-12-12T00:00:00.000Z",
      maxParallel: 3,
      tasks: [
        {
          cardId: "a", taskId: "bt-ghost", title: "Title a", kind: "exploratory",
          layer: 0, dependsOn: [], serialDependsOn: [],
        },
      ],
      ...overrides,
    });
    const place = (s: Setup, fileName: string, text: string): string => {
      const dir = path.join(s.dir, ".deus", "fanout", s.team.teamId);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, fileName);
      fs.writeFileSync(file, text);
      return file;
    };
    const cases: { name: string; arrange: (s: Setup) => string }[] = [
      { name: "broken JSON", arrange: (s) => place(s, `${s.planHash}.json`, "{not json") },
      {
        name: "foreign teamId",
        arrange: (s) => place(s, `${s.planHash}.json`, serializeMapping(base(s, { teamId: "team-other" }))),
      },
      {
        name: "hash != file name",
        arrange: (s) => place(
          s,
          `${planHashOf(Buffer.from("different-name", "utf8"))}.json`,
          serializeMapping(base(s)),
        ),
      },
      {
        name: "empty tasks",
        arrange: (s) => place(s, `${s.planHash}.json`, serializeMapping(base(s, { tasks: [] }))),
      },
      {
        name: "taskId not on the board",
        arrange: (s) => place(s, `${s.planHash}.json`, serializeMapping(base(s))),
      },
    ];
    for (const c of cases) {
      const s = setup();
      const file = c.arrange(s);
      assert.throws(() => run(s), (error: unknown) => {
        assert.ok(error instanceof PlanBoardError, `${c.name}: ${String(error)}`);
        assert.equal(error.code, "invalid_input", c.name);
        assert.ok(error.message.includes(file), `${c.name}: ${error.message} should name ${file}`);
        return true;
      });
      assert.equal(listTasks(s.dir, s.team.teamId).length, 0, c.name);
    }
  });

  void it("readTeamMappings reports a stem mismatch as a problem with hash64", () => {
    const s = setup();
    const dir = path.join(s.dir, ".deus", "fanout", s.team.teamId);
    fs.mkdirSync(dir, { recursive: true });
    const stem = planHashOf(Buffer.from("stem-hash", "utf8"));
    const mapping: PlanBoardMapping = {
      version: 1,
      team: "Alpha",
      teamId: s.team.teamId,
      planFile: "plan.json",
      planHash: s.planHash,
      planGoal: "Ship the thing",
      createdAt: "2026-12-12T00:00:00.000Z",
      maxParallel: 1,
      tasks: [
        {
          cardId: "a", taskId: "bt-1", title: "Title a", kind: "exploratory",
          layer: 0, dependsOn: [], serialDependsOn: [],
        },
      ],
    };
    fs.writeFileSync(path.join(dir, `${stem}.json`), serializeMapping(mapping));
    fs.writeFileSync(path.join(dir, `${s.planHash}.json.tmp-1-2`), "leftover tmp is ignored");

    const read = readTeamMappings(s.dir, s.team.teamId);
    assert.equal(read.mappings.length, 0);
    assert.equal(read.problems.length, 1);
    assert.equal(read.problems[0].hash64, stem);
    assert.match(read.problems[0].reason, /does not match/);
  });

  void it("never overwrites an existing mapping (EEXIST via linkSync)", () => {
    const s = setup();
    const dir = path.join(s.dir, ".deus", "fanout", s.team.teamId);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${s.planHash}.json`);
    const sentinel = "sentinel-mapping-content\n";
    fs.writeFileSync(target, sentinel);

    const board = openBoard(s.dir);
    let team: Team;
    try {
      team = board.getTeam(s.team.teamId) as Team;
      assert.throws(
        () => applyPlanToBoard(board, {
          projectDir: s.dir,
          team,
          planFile: s.planFile,
          plan: parseStackPlan(fs.readFileSync(s.planFile, "utf8")),
          planHash: s.planHash,
          maxParallel: 3,
          actor: ADAPTER_ACTOR,
          action: "create",
          cancelTaskIds: [],
        }),
        (error: unknown) => {
          assert.ok(error instanceof PlanBoardError);
          assert.match(error.message, /EEXIST|already exists/);
          return true;
        },
      );
    } finally {
      board.close();
    }
    assert.equal(fs.readFileSync(target, "utf8"), sentinel, "existing mapping untouched");
    // Compensation cancelled the just-created tasks.
    assert.ok(listTasks(s.dir, s.team.teamId).every((t) => t.status === "cancelled"));
  });

  void it("missing or closed team is refused without creating it", () => {
    // Missing team name.
    const s1 = setup();
    assert.throws(
      () => runPlanBoardAdapter({
        projectDir: s1.dir, teamName: "Nope", planFile: s1.planFile, maxParallel: 3,
      }),
      isPlanError("not_found"),
    );
    const board1 = openBoard(s1.dir, { readonly: true });
    try {
      assert.equal(board1.listTeams().length, 2, "main + Alpha from setup; Nope was not created");
      assert.equal(board1.getTeamByName("Nope"), undefined);
    } finally {
      board1.close();
    }
    assert.equal(fs.existsSync(path.join(s1.dir, ".deus", "fanout")), false);

    // Closed (done) team.
    const s2 = setup();
    const board2 = openBoard(s2.dir);
    try {
      board2.closeTeam(s2.team.teamId, "lead-alpha");
    } finally {
      board2.close();
    }
    assert.throws(() => run(s2), isPlanError("invalid_input"));
    assert.equal(listTasks(s2.dir, s2.team.teamId).length, 0);

    // No board.db at all.
    const dir = tempDir();
    const plan = fixturePlan();
    const written = writePlan(dir, plan);
    assert.throws(
      () => runPlanBoardAdapter({
        projectDir: dir, teamName: "Alpha", planFile: written.planFile, maxParallel: 3,
      }),
      isPlanError("not_found"),
    );
    assert.equal(fs.existsSync(path.join(dir, ".deus", "board.db")), false);
    assert.equal(fs.existsSync(path.join(dir, ".deus", "fanout")), false);
  });

  void it("serializes overlapping unordered cards with pinned serial deps", () => {
    const plan: StackPlan = {
      goal: "Overlap goal",
      cards: [
        card({ id: "a", files: ["src/shared.ts"] }),
        card({ id: "b", files: ["src/shared.ts"] }),
      ],
    };
    const s = setup(plan);
    const layout = planBoardLayout(plan);
    assert.deepEqual(layout.cards[1].serialDependsOn, ["a"]);

    const { mapping, lines } = run(s);
    const taskB = listTasks(s.dir, s.team.teamId).find((t) => t.boardTaskId === mapping.tasks[1].taskId);
    assert.ok(taskB);
    assert.deepEqual(taskB.dependsOn, [mapping.tasks[0].taskId]);
    assert.match(lines[4], /depends_on=a$/);
  });

  void it("checkAdapterState reports create for a clean team", () => {
    const s = setup();
    const board = openBoard(s.dir);
    try {
      const state = checkAdapterState(board, {
        projectDir: s.dir,
        teamId: s.team.teamId,
        planHash: s.planHash,
        planFile: "plan.json",
      });
      assert.equal(state.action, "create");
      assert.deepEqual(state.cancelTaskIds, []);
      assert.equal(state.team.teamId, s.team.teamId);
    } finally {
      board.close();
    }
  });
});
