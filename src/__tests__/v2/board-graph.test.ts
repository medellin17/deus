import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import Database from "better-sqlite3";

import { BoardError, openBoard, type Board } from "../../v2/board.ts";
import {
  buildTeamGraph,
  projectGraph,
  renderGraphMermaid,
  renderGraphText,
  type GraphTask,
} from "../../v2/board-graph.ts";
import {
  isReady,
  listTeamTasks,
  readyTasks,
  type ReadyCandidate,
} from "../../v2/board-ready.ts";
import { selectReadyTasks } from "../../v2/team.ts";

const tempDirs: string[] = [];
const boards: Board[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-graph-"));
  tempDirs.push(dir);
  return dir;
}

function newBoard(dir = tempDir()): Board {
  const board = openBoard(dir);
  boards.push(board);
  return board;
}

function mainTeamId(board: Board): string {
  const team = board.listTeams().find((item) => item.name === "main");
  assert.ok(team, "the main team should exist");
  return team.teamId;
}

function addTask(
  board: Board,
  teamId: string,
  title: string,
  extra: { priority?: number; dependsOn?: string[] } = {},
): string {
  return board.createTask({
    teamId,
    title,
    goal: `goal for ${title}`,
    actor: "lead",
    ...extra,
  }).boardTaskId;
}

function complete(board: Board, taskId: string): void {
  const claim = board.claim(taskId, "lead");
  assert.ok(claim);
  board.start(taskId, claim.claimToken, `run-test/${taskId}`);
  board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "ok" });
  board.accept(taskId, "lead");
}

function setLease(board: Board, dir: string, taskId: string, leaseUntil: string): void {
  board.close();
  const db = new Database(path.join(dir, ".deus", "board.db"));
  db.prepare(`UPDATE board_tasks SET lease_until = ? WHERE board_task_id = ?`).run(
    leaseUntil,
    taskId,
  );
  db.close();
}

function graphTask(overrides: Partial<GraphTask> & Pick<GraphTask, "boardTaskId">): GraphTask {
  return {
    title: overrides.boardTaskId,
    status: "backlog",
    priority: 0,
    attempt: 1,
    dependsOn: [],
    dependsOnValid: true,
    createdAt: "2026-12-06T00:00:00.000Z",
    ...overrides,
  };
}

function candidate(overrides: Partial<ReadyCandidate> & Pick<ReadyCandidate, "id">): ReadyCandidate {
  return {
    status: "backlog",
    dependsOn: [],
    dependsOnValid: true,
    priority: 0,
    createdAt: "2026-12-06T00:00:00.000Z",
    ...overrides,
  };
}

const TEAM = { teamId: "team-1", name: "main", status: "active" };
const NOW = Date.parse("2026-12-06T12:00:00.000Z");

after(() => {
  for (const board of boards) {
    try {
      board.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

void describe("board-ready", () => {
  void it("keeps ready an allowlist: awaiting_spec and live claims are not ready", () => {
    const tasks = [
      candidate({ id: "backlog" }),
      candidate({ id: "awaiting", status: "awaiting_spec" }),
      candidate({ id: "review", status: "review" }),
      candidate({ id: "blocked", status: "blocked" }),
      candidate({
        id: "live",
        status: "claimed",
        leaseUntil: "2026-12-06T12:01:00.000Z",
      }),
      candidate({
        id: "expired",
        status: "claimed",
        leaseUntil: "2026-12-06T11:59:00.000Z",
      }),
    ];
    const byId = new Map(tasks.map((task) => [task.id, task]));

    assert.equal(isReady(byId.get("awaiting") as ReadyCandidate, byId, NOW), false);
    assert.equal(isReady(byId.get("live") as ReadyCandidate, byId, NOW), false);
    assert.equal(isReady(byId.get("expired") as ReadyCandidate, byId, NOW), true);
    assert.deepEqual(
      readyTasks(tasks, { now: NOW }).map((task) => task.id),
      ["backlog", "expired"],
    );
  });

  void it("requires every dependency to be present and done", () => {
    const tasks = [
      candidate({ id: "done", status: "done" }),
      candidate({ id: "after-done", dependsOn: ["done"] }),
      candidate({ id: "after-blocked", dependsOn: ["blocked"] }),
      candidate({ id: "missing", dependsOn: ["absent"] }),
      candidate({ id: "invalid", dependsOnValid: false, dependsOn: [] }),
      candidate({ id: "blocked", status: "blocked" }),
    ];
    assert.deepEqual(
      readyTasks(tasks, { now: NOW }).map((task) => task.id),
      ["after-done"],
    );
  });

  void it("sorts by priority desc, then createdAt asc", () => {
    const tasks = [
      candidate({ id: "low", priority: 1 }),
      candidate({ id: "high-late", priority: 9, createdAt: "2026-12-06T00:00:02.000Z" }),
      candidate({ id: "high-early", priority: 9, createdAt: "2026-12-06T00:00:01.000Z" }),
    ];
    assert.deepEqual(
      readyTasks(tasks, { now: NOW }).map((task) => task.id),
      ["high-early", "high-late", "low"],
    );
  });
});

void describe("buildTeamGraph", () => {
  void it("matches selectReadyTasks by ID and order on a mixed board", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const teamId = mainTeamId(board);

    const done = addTask(board, teamId, "done", { priority: 4 });
    const readyAfterDone = addTask(board, teamId, "after done", {
      priority: 7,
      dependsOn: [done],
    });
    const chained = addTask(board, teamId, "chained", {
      priority: 6,
      dependsOn: [readyAfterDone],
    });
    const blocked = addTask(board, teamId, "blocked", {
      priority: 5,
      dependsOn: [done],
    });
    const overdue = addTask(board, teamId, "overdue", { priority: 3 });
    const live = addTask(board, teamId, "live", { priority: 2 });
    const plain = addTask(board, teamId, "plain", { priority: 8 });

    complete(board, done);
    board.block(blocked, "lead", "waiting on a human");
    const overdueClaim = board.claim(overdue, "dead-runner");
    assert.ok(overdueClaim);
    const liveClaim = board.claim(live, "alive-runner");
    assert.ok(liveClaim);
    setLease(board, dir, overdue, new Date(Date.now() - 60_000).toISOString());

    const reopened = newBoard(dir);
    const team = reopened.getTeam(teamId);
    assert.ok(team);
    const graph = buildTeamGraph({
      team,
      tasks: listTeamTasks(reopened, teamId),
      now: Date.now(),
    });
    const expected = selectReadyTasks(reopened, teamId).map(
      (task) => task.boardTaskId,
    );

    assert.deepEqual(graph.ready, expected);
    assert.deepEqual(expected, [plain, readyAfterDone, overdue]);

    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    assert.equal(byId.get(plain)?.ready, true);
    assert.equal(byId.get(live)?.ready, false);
    assert.equal(byId.get(overdue)?.ready, true);
    assert.equal(byId.get(readyAfterDone)?.ready, true);
    assert.equal(byId.get(chained)?.ready, false);
    assert.equal(byId.get(chained)?.waiting, true);
    assert.equal(byId.get(blocked)?.waiting, false);
    assert.equal(byId.get(done)?.layer, 0);
    assert.equal(byId.get(readyAfterDone)?.layer, 1);
    assert.equal(byId.get(chained)?.layer, 2);
    assert.deepEqual(graph.cycles, []);
    assert.deepEqual(graph.diagnostics, []);
  });

  void it("keeps parity past the old 1000-task cap", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const teamId = mainTeamId(board);

    const dependency = addTask(board, teamId, "dependency", { priority: 0 });
    for (let i = 0; i < 999; i += 1) {
      addTask(board, teamId, `filler ${i}`, { priority: 10 });
    }
    const dependent = addTask(board, teamId, "dependent", {
      priority: 0,
      dependsOn: [dependency],
    });
    complete(board, dependency);

    const tasks = listTeamTasks(board, teamId);
    assert.equal(tasks.length, 1_001);
    const ordered = board.list({ teamId });
    assert.ok(
      ordered.findIndex((task) => task.boardTaskId === dependent) >= 1_000,
      "the dependent task must sit past the old limit",
    );

    const team = board.getTeam(teamId);
    assert.ok(team);
    const graph = buildTeamGraph({ team, tasks, now: Date.now() });
    const expected = selectReadyTasks(board, teamId).map((task) => task.boardTaskId);

    assert.deepEqual(graph.ready, expected);
    assert.equal(expected.length, 1_000);
    assert.ok(graph.ready.includes(dependent));
    assert.equal(
      graph.nodes.find((node) => node.id === dependent)?.ready,
      true,
    );
  });

  void it("reports self-loops and A<->B without hanging", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-self", dependsOn: ["bt-self"] }),
      graphTask({ boardTaskId: "bt-a", dependsOn: ["bt-b"] }),
      graphTask({ boardTaskId: "bt-b", dependsOn: ["bt-a"] }),
      graphTask({ boardTaskId: "bt-free" }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));

    assert.deepEqual(
      graph.cycles.map((cycle) => [...cycle].sort()),
      [["bt-self"], ["bt-a", "bt-b"]],
    );
    assert.equal(byId.get("bt-self")?.layer, null);
    assert.equal(byId.get("bt-self")?.unresolved, true);
    assert.equal(byId.get("bt-a")?.layer, null);
    assert.equal(byId.get("bt-b")?.unresolved, true);
    assert.equal(byId.get("bt-free")?.layer, 0);
    assert.equal(byId.get("bt-free")?.unresolved, false);
    assert.deepEqual(graph.ready, ["bt-free"]);
    assert.equal(
      graph.diagnostics.filter((item) => item.code === "cycle").length,
      2,
    );
  });

  void it("propagates unresolved through descendants and excludes it from waiting", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-a", dependsOn: ["bt-missing"] }),
      graphTask({ boardTaskId: "bt-b", dependsOn: ["bt-a"] }),
      graphTask({ boardTaskId: "bt-c", dependsOn: ["bt-b"] }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));

    assert.equal(byId.get("bt-a")?.unresolved, true);
    assert.equal(byId.get("bt-b")?.unresolved, true);
    assert.equal(byId.get("bt-c")?.unresolved, true);
    assert.deepEqual(byId.get("bt-a")?.missingDependencies, ["bt-missing"]);
    assert.deepEqual(graph.unresolved, ["bt-a", "bt-b", "bt-c"]);
    assert.deepEqual(graph.waiting, []);
    assert.deepEqual(graph.ready, []);
  });

  void it("marks corrupt depends_on_json unresolved and not ready", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const teamId = mainTeamId(board);
    const corrupt = addTask(board, teamId, "corrupt");
    const healthy = addTask(board, teamId, "healthy");

    board.close();
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(`UPDATE board_tasks SET depends_on_json = ? WHERE board_task_id = ?`).run(
      '{"not":"an array"}',
      corrupt,
    );
    db.close();

    const reopened = newBoard(dir);
    const task = reopened.getTask(corrupt);
    assert.equal(task?.dependsOnValid, false);
    const team = reopened.getTeam(teamId);
    assert.ok(team);
    const graph = buildTeamGraph({
      team,
      tasks: listTeamTasks(reopened, teamId),
      now: Date.now(),
    });
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));

    assert.equal(byId.get(corrupt)?.unresolved, true);
    assert.deepEqual(byId.get(corrupt)?.layer, null);
    assert.equal(byId.get(corrupt)?.ready, false);
    assert.deepEqual(graph.ready, [healthy]);
    assert.deepEqual(
      selectReadyTasks(reopened, teamId).map((task) => task.boardTaskId),
      [healthy],
    );
    assert.deepEqual(graph.invalidDependencies, [{ taskId: corrupt }]);
    assert.deepEqual(graph.missingDependencies, []);
    assert.equal(
      graph.diagnostics.some(
        (item) => item.code === "invalid_dependency_json" && item.taskId === corrupt,
      ),
      true,
    );
  });

  void it("computes layers on a chain and a diamond", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-root" }),
      graphTask({ boardTaskId: "bt-left", dependsOn: ["bt-root"] }),
      graphTask({ boardTaskId: "bt-right", dependsOn: ["bt-root"] }),
      graphTask({ boardTaskId: "bt-join", dependsOn: ["bt-left", "bt-right"] }),
      graphTask({ boardTaskId: "bt-tail", dependsOn: ["bt-join"] }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    const layerOf = new Map(graph.nodes.map((node) => [node.id, node.layer]));

    assert.equal(layerOf.get("bt-root"), 0);
    assert.equal(layerOf.get("bt-left"), 1);
    assert.equal(layerOf.get("bt-right"), 1);
    assert.equal(layerOf.get("bt-join"), 2);
    assert.equal(layerOf.get("bt-tail"), 3);
    assert.deepEqual(graph.layers, [
      ["bt-root"],
      ["bt-left", "bt-right"],
      ["bt-join"],
      ["bt-tail"],
    ]);
  });

  void it("builds edges only for dependencies present in the team", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-a" }),
      graphTask({ boardTaskId: "bt-b", dependsOn: ["bt-a", "bt-missing"] }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    assert.deepEqual(graph.edges, [{ from: "bt-a", to: "bt-b" }]);
    assert.deepEqual(graph.missingDependencies, [
      { taskId: "bt-b", missing: ["bt-missing"] },
    ]);
  });
});

void describe("renderGraphText", () => {
  void it("prints layers, waiting and unresolved with the suffixes", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-root", title: "root", status: "done", priority: 1 }),
      graphTask({
        boardTaskId: "bt-second",
        title: "second",
        status: "blocked",
        priority: 1,
        dependsOn: ["bt-root"],
      }),
      graphTask({
        boardTaskId: "bt-third",
        title: "third",
        status: "backlog",
        priority: 1,
        dependsOn: ["bt-second"],
      }),
      graphTask({ boardTaskId: "bt-spec", title: "spec", status: "awaiting_spec", priority: 1 }),
      graphTask({
        boardTaskId: "bt-corrupt",
        title: "corrupt",
        status: "backlog",
        priority: 1,
        dependsOnValid: false,
      }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    assert.equal(renderGraphText(graph), [
      "team main (team-1) — active",
      "ready (0):",
      "layer 0:",
      "  bt-root [done] root",
      "  bt-spec [awaiting_spec] spec — ждёт спеку",
      "layer 1:",
      "  bt-second [blocked] second — deps: bt-root [done]",
      "layer 2:",
      "  bt-third [backlog] third — ждёт bt-second [blocked]",
      "waiting (1): ждёт зависимости",
      "  bt-third [backlog] third — ждёт bt-second [blocked]",
      "unresolved (1):",
      "  bt-corrupt [backlog] corrupt — битый depends_on_json",
      "mermaid:",
      "```mermaid",
      "flowchart TD",
      '  n0["bt-root root (done)"]',
      '  n1["bt-second second (blocked)"]',
      '  n2["bt-third third (backlog)"]',
      '  n3["bt-spec spec (awaiting_spec)"]',
      '  n4["bt-corrupt corrupt (backlog)"]',
      "  n0 --> n1",
      "  n1 --> n2",
      "```",
    ].join("\n"));
  });

  void it("marks cycles and keeps the rest of the graph", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-a", title: "a", status: "backlog", priority: 1, dependsOn: ["bt-b"] }),
      graphTask({ boardTaskId: "bt-b", title: "b", status: "backlog", priority: 1, dependsOn: ["bt-a"] }),
      graphTask({ boardTaskId: "bt-self", title: "self", status: "backlog", priority: 1, dependsOn: ["bt-self"] }),
      graphTask({ boardTaskId: "bt-free", title: "free", status: "backlog", priority: 1 }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    assert.equal(renderGraphText(graph), [
      "team main (team-1) — active",
      "ready (1): bt-free",
      "layer 0:",
      "  bt-free [backlog] free",
      "unresolved (3):",
      "  bt-a [backlog] a — цикл",
      "  bt-b [backlog] b — цикл",
      "  bt-self [backlog] self — цикл",
      "mermaid:",
      "```mermaid",
      "flowchart TD",
      '  n0["bt-a a (backlog)"]',
      '  n1["bt-b b (backlog)"]',
      '  n2["bt-self self (backlog)"]',
      '  n3["bt-free free (backlog)"]',
      "  n1 --> n0",
      "  n0 --> n1",
      "  n2 --> n2",
      "```",
    ].join("\n"));
  });

  void it("prints (no tasks) for an empty team and the filter hint when nothing matches", () => {
    const graph = buildTeamGraph({ team: TEAM, tasks: [], now: NOW });
    assert.equal(renderGraphText(graph), "team main (team-1) — active\n  (no tasks)");
    assert.equal(
      renderGraphText(graph, ["backlog"]),
      "team main (team-1) — active\n  (no tasks match status backlog)",
    );
  });

  void it("shows hidden dependencies after a status filter", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-a", title: "a", status: "done", priority: 1 }),
      graphTask({ boardTaskId: "bt-b", title: "b", status: "backlog", priority: 1, dependsOn: ["bt-a"] }),
      graphTask({ boardTaskId: "bt-c", title: "c", status: "backlog", priority: 1, dependsOn: ["bt-b"] }),
    ];
    const graph = projectGraph(buildTeamGraph({ team: TEAM, tasks, now: NOW }), ["backlog"]);
    assert.equal(renderGraphText(graph, ["backlog"]), [
      "team main (team-1) — active",
      "ready (1): bt-b",
      "layer 0:",
      "  bt-b [backlog] b — deps: bt-a (hidden)",
      "layer 1:",
      "  bt-c [backlog] c — ждёт bt-b [backlog]",
      "waiting (1): ждёт зависимости",
      "  bt-c [backlog] c — ждёт bt-b [backlog]",
      "mermaid:",
      "```mermaid",
      "flowchart TD",
      '  n0["bt-b b (backlog)"]',
      '  n1["bt-c c (backlog)"]',
      "  n0 --> n1",
      "```",
    ].join("\n"));
  });
});

void describe("renderGraphMermaid", () => {
  void it("uses n0… ids, escapes quotes and keeps all edges", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-a", title: 'He said "hi"', status: "backlog", priority: 1 }),
      graphTask({ boardTaskId: "bt-b", title: "b", status: "done", priority: 1, dependsOn: ["bt-a"] }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    assert.equal(renderGraphMermaid(graph), [
      "flowchart TD",
      '  n0["bt-a He said \\"hi\\" (backlog)"]',
      '  n1["bt-b b (done)"]',
      "  n0 --> n1",
    ].join("\n"));
  });
});

void describe("projectGraph", () => {
  void it("removes hidden nodes and edges but keeps the flags", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-a", title: "a", status: "done", priority: 1 }),
      graphTask({ boardTaskId: "bt-b", title: "b", status: "backlog", priority: 1, dependsOn: ["bt-a"] }),
      graphTask({ boardTaskId: "bt-c", title: "c", status: "backlog", priority: 1, dependsOn: ["bt-b"] }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    assert.deepEqual(graph.ready, ["bt-b"]);
    assert.deepEqual(graph.edges, [{ from: "bt-a", to: "bt-b" }, { from: "bt-b", to: "bt-c" }]);
    assert.deepEqual(graph.layers, [["bt-a"], ["bt-b"], ["bt-c"]]);

    const projected = projectGraph(graph, ["backlog"]);
    assert.deepEqual(projected.nodes.map((node) => node.id), ["bt-b", "bt-c"]);
    assert.deepEqual(projected.edges, [{ from: "bt-b", to: "bt-c" }]);
    assert.deepEqual(projected.layers, [["bt-b"], ["bt-c"]]);
    assert.deepEqual(projected.ready, ["bt-b"]);
    assert.deepEqual(projected.waiting, ["bt-c"]);
    assert.deepEqual(projected.unresolved, []);
    assert.deepEqual(projected.cycles, []);
    assert.deepEqual(projected.missingDependencies, []);
    // Flags are computed on the full board and survive the projection.
    assert.equal(projected.nodes.find((node) => node.id === "bt-b")?.ready, true);
    assert.equal(projected.nodes.find((node) => node.id === "bt-c")?.waiting, true);
    assert.equal(projected.nodes.find((node) => node.id === "bt-c")?.ready, false);
    // Hidden dependencies stay in the node, so they do not look missing.
    assert.deepEqual(projected.nodes.find((node) => node.id === "bt-b")?.missingDependencies, []);
    assert.deepEqual(projected.nodes.find((node) => node.id === "bt-b")?.dependsOn, ["bt-a"]);

    assert.equal(projectGraph(graph, undefined), graph);
  });

  void it("keeps cycles and missing dependencies computed on the full board", () => {
    const tasks = [
      graphTask({ boardTaskId: "bt-a", title: "a", status: "backlog", priority: 1, dependsOn: ["bt-b"] }),
      graphTask({ boardTaskId: "bt-b", title: "b", status: "done", priority: 1, dependsOn: ["bt-a"] }),
    ];
    const graph = buildTeamGraph({ team: TEAM, tasks, now: NOW });
    const projected = projectGraph(graph, ["done"]);
    assert.equal(projected.nodes.length, 1);
    assert.deepEqual(projected.edges, []);
    assert.deepEqual(projected.layers, []);
    assert.deepEqual(projected.ready, []);
    // The cycle propagates to bt-b, so it stays unresolved after the filter.
    assert.deepEqual(projected.unresolved, ["bt-b"]);
    assert.deepEqual(projected.cycles, [["bt-a", "bt-b"]]);
    assert.deepEqual(projected.missingDependencies, []);
  });
});

void describe("Board.claim with strict depends_on", () => {
  void it("fails closed on corrupt depends_on_json without touching status or lease", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const teamId = mainTeamId(board);
    const taskId = addTask(board, teamId, "corrupt");

    board.close();
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(`UPDATE board_tasks SET depends_on_json = ? WHERE board_task_id = ?`).run(
      "not json",
      taskId,
    );
    db.close();

    const reopened = newBoard(dir);
    assert.throws(
      () => reopened.claim(taskId, "lead"),
      (error: unknown) =>
        error instanceof BoardError && error.code === "invalid_transition",
    );
    const after = reopened.getTask(taskId);
    assert.equal(after?.status, "backlog");
    assert.equal(after?.leaseUntil, undefined);
    assert.equal(after?.dependsOnValid, false);
  });
});
