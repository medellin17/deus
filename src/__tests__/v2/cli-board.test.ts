import assert from "node:assert";
import { spawnSync } from "node:child_process";

import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { openBoard, type Board } from "../../v2/board.ts";
import { type BoardGraph } from "../../v2/board-graph.ts";
import { SCHEMA_VERSION } from "../../v2/store.ts";
import { selectReadyTasks } from "../../v2/team.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-board-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/v2/cli.ts", ...args], {
    cwd: repoRoot,
    encoding: "utf-8",
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function id(out: string, prefix: string): string {
  const match = out.split("\n").find((line) => line.startsWith(`${prefix}: `));
  assert.ok(match, `expected "${prefix}:" in ${JSON.stringify(out)}`);
  return match.slice(prefix.length + 2).trim();
}

function mainTeamId(board: Board): string {
  const team = board.listTeams().find((item) => item.name === "main");
  assert.ok(team, "the main team should exist");
  return team.teamId;
}

function countEvents(dir: string): number {
  const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
  const row = db.prepare(`SELECT COUNT(*) AS total FROM board_events`).get() as { total: number };
  db.close();
  return row.total;
}

function taskEventTypes(dir: string, taskId: string): string[] {
  const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
  const rows = db
    .prepare(`SELECT event_type FROM board_events WHERE board_task_id = ? ORDER BY id`)
    .all(taskId) as Array<{ event_type: string }>;
  db.close();
  return rows.map((row) => row.event_type);
}

function setDependsOn(dir: string, taskId: string, json: string): void {
  const db = new Database(path.join(dir, ".deus", "board.db"));
  db.prepare(`UPDATE board_tasks SET depends_on_json = ? WHERE board_task_id = ?`).run(json, taskId);
  db.close();
}

void describe("board CLI", () => {
  void it("stores --board-model and shows it on the board", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "priced task",
      "--board-goal",
      "g",
      "--board-assignee",
      "fixer",
      "--board-model",
      "opencode-go/hy4-flash-free#high",
      "--cwd",
      dir,
    ]);
    assert.equal(added.code, 0, added.stderr);
    const taskId = id(added.stdout, "task");

    const board = cli(["--board", "--cwd", dir]);
    assert.equal(board.code, 0, board.stderr);
    assert.match(board.stdout, /@fixer model=opencode-go\/hy4-flash-free#high/);

    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const row = db
      .prepare(`SELECT model FROM board_tasks WHERE board_task_id = ?`)
      .get(taskId) as { model: string | null };
    db.close();
    assert.equal(row.model, "opencode-go/hy4-flash-free#high");
  });

  void it("rejects an invalid --board-model without creating a task", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "bad model",
      "--board-goal",
      "g",
      "--board-model",
      "not-a-model",
      "--cwd",
      dir,
    ]);
    assert.equal(added.code, 1);
    assert.match(added.stderr, /error: invalid_input: task model is invalid/);

    const board = cli(["--board", "--cwd", dir]);
    assert.doesNotMatch(board.stdout, /bad model/);
  });

  void it("drives a task through add, claim, start, submit and accept", () => {
    const dir = tempDir();

    const team = cli(["--team-add", "--team-name", "research", "--team-goal", "look", "--cwd", dir]);
    assert.equal(team.code, 0, team.stderr);
    assert.match(team.stdout, /^team: team-/m);

    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "read executor",
      "--board-goal",
      "find three things",
      "--board-team",
      "research",
      "--board-actor",
      "driver",
      "--cwd",
      dir,
    ]);
    assert.equal(added.code, 0, added.stderr);
    const taskId = id(added.stdout, "task");

    const beforeClaim = cli(["--board", "--cwd", dir]);
    assert.doesNotMatch(beforeClaim.stdout, /@driver/);

    const claimed = cli(["--board-task", "claim", "--board-id", taskId, "--cwd", dir]);
    assert.equal(claimed.code, 0, claimed.stderr);
    const token = id(claimed.stdout, "claim_token");

    const started = cli([
      "--board-task",
      "start",
      "--board-id",
      taskId,
      "--board-token",
      token,
      "--board-execution-ref",
      "run-x/step-1",
      "--cwd",
      dir,
    ]);
    assert.equal(started.code, 0, started.stderr);
    assert.match(started.stdout, /status: running/);

    const submitted = cli([
      "--board-task",
      "submit",
      "--board-id",
      taskId,
      "--board-token",
      token,
      "--board-gate",
      "passed",
      "--board-summary",
      "three findings",
      "--cwd",
      dir,
    ]);
    assert.equal(submitted.code, 0, submitted.stderr);
    assert.match(submitted.stdout, /status: review/);

    const accepted = cli(["--board-task", "accept", "--board-id", taskId, "--cwd", dir]);
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.match(accepted.stdout, /status: done/);

    const board = cli(["--board", "--cwd", dir]);
    assert.equal(board.code, 0, board.stderr);
    assert.match(board.stdout, /\[done\]/);
    // The actor is not silently used as an assignee at creation time; the
    // claimer becomes the assignee, which is the point of claiming.
    assert.match(board.stdout, /@main/);
  });

  void it("reports a forbidden transition as an error code with exit 1", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "backlog task",
      "--board-goal",
      "g",
      "--cwd",
      dir,
    ]);
    const taskId = id(added.stdout, "task");

    const accepted = cli(["--board-task", "accept", "--board-id", taskId, "--cwd", dir]);
    assert.equal(accepted.code, 1);
    assert.match(accepted.stderr, /error: invalid_transition/);
  });

  void it("treats a lost claim race as a normal outcome", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "contended",
      "--board-goal",
      "g",
      "--cwd",
      dir,
    ]);
    const taskId = id(added.stdout, "task");

    assert.equal(cli(["--board-task", "claim", "--board-id", taskId, "--cwd", dir]).code, 0);
    const second = cli(["--board-task", "claim", "--board-id", taskId, "--cwd", dir]);
    assert.equal(second.code, 0);
    assert.match(second.stdout, /claim: none/);
  });

  void it("rejects an unknown team instead of guessing", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "no team",
      "--board-goal",
      "g",
      "--board-team",
      "ghost",
      "--cwd",
      dir,
    ]);
    assert.equal(added.code, 1);
    assert.match(added.stderr, /error: not_found/);
  });

  void it("records the rework note and keeps the returned attempt", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-cli");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run.json"),
      JSON.stringify({
        version: 1,
        steps: [{ stepId: "fix", sessionID: "ses-cli-worker", agent: "build" }],
      }),
      "utf-8",
    );

    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "needs rework",
      "--board-goal",
      "g",
      "--cwd",
      dir,
    ]);
    const taskId = id(added.stdout, "task");
    const claimed = cli(["--board-task", "claim", "--board-id", taskId, "--cwd", dir]);
    const token = id(claimed.stdout, "claim_token");
    cli([
      "--board-task",
      "start",
      "--board-id",
      taskId,
      "--board-token",
      token,
      "--board-execution-ref",
      "run-cli/fix",
      "--cwd",
      dir,
    ]);
    cli([
      "--board-task",
      "submit",
      "--board-id",
      taskId,
      "--board-token",
      token,
      "--board-gate",
      "passed",
      "--board-summary",
      "first try",
      "--cwd",
      dir,
    ]);

    const reworked = cli([
      "--board-task",
      "rework",
      "--board-id",
      taskId,
      "--board-note",
      "add line numbers",
      "--cwd",
      dir,
    ]);
    assert.equal(reworked.code, 0, reworked.stderr);

    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const event = db
      .prepare(
        `SELECT payload_json FROM board_events
          WHERE event_type = 'task/reworked' ORDER BY id DESC LIMIT 1`,
      )
      .get() as { payload_json: string };
    const wakes = db
      .prepare(`SELECT COUNT(*) AS total FROM wake_events WHERE event_type = 'task/rework'`)
      .get() as { total: number };
    const task = db
      .prepare(`SELECT attempt FROM board_tasks WHERE board_task_id = ?`)
      .get(taskId) as { attempt: number };
    db.close();

    // The note is the input of the next attempt; the returned attempt keeps its
    // evidence; nobody is woken for a tree that will never be merged.
    assert.equal(JSON.parse(event.payload_json).note, "add line numbers");
    assert.equal(wakes.total, 0);
    assert.equal(task.attempt, 2);
  });

  void it("requires a token to block a live task as a stranger", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "live",
      "--board-goal",
      "g",
      "--cwd",
      dir,
    ]);
    const taskId = id(added.stdout, "task");
    const claimed = cli(["--board-task", "claim", "--board-id", taskId, "--cwd", dir]);
    assert.equal(claimed.code, 0, claimed.stderr);

    const blocked = cli([
      "--board-task",
      "block",
      "--board-id",
      taskId,
      "--board-actor",
      "stranger",
      "--board-reason",
      "mine now",
      "--cwd",
      dir,
    ]);
    assert.equal(blocked.code, 1);
    assert.match(blocked.stderr, /error: not_owner/);
  });

  void it("rejects an empty actor", () => {
    const dir = tempDir();
    const result = cli([
      "--board-task",
      "add",
      "--board-title",
      "x",
      "--board-goal",
      "g",
      "--board-actor",
      "   ",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: --board-actor must not be empty/);
  });

  void it("rejects an empty assignee", () => {
    const dir = tempDir();
    const result = cli([
      "--board-task",
      "add",
      "--board-title",
      "x",
      "--board-goal",
      "g",
      "--board-assignee",
      "  ",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: --board-assignee is required/);
  });

  void it("lets the team lead block a live task without a token", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "live for lead",
      "--board-goal",
      "g",
      "--cwd",
      dir,
    ]);
    const taskId = id(added.stdout, "task");
    const claimed = cli([
      "--board-task",
      "claim",
      "--board-id",
      taskId,
      "--board-actor",
      "worker",
      "--cwd",
      dir,
    ]);
    assert.equal(claimed.code, 0, claimed.stderr);

    // "main" is the lead of the auto-created team, so it may unstick the task.
    const blocked = cli([
      "--board-task",
      "block",
      "--board-id",
      taskId,
      "--board-actor",
      "main",
      "--board-reason",
      "executor died",
      "--cwd",
      dir,
    ]);
    assert.equal(blocked.code, 0, blocked.stderr);
    assert.match(blocked.stdout, /status: blocked/);
  });

  void it("reports a flag conflict with a code", () => {
    const dir = tempDir();
    const result = cli(["--board", "--board-task", "add", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: --board cannot be combined/);
  });

  void it("rejects an unknown board action", () => {
    const dir = tempDir();
    const result = cli(["--board-task", "explode", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: unknown --board-task action/);
  });

  void it("requires an explicit gate for submit", () => {
    const dir = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "needs a gate",
      "--board-goal",
      "g",
      "--cwd",
      dir,
    ]);
    const taskId = id(added.stdout, "task");
    const claimed = cli(["--board-task", "claim", "--board-id", taskId, "--cwd", dir]);
    const token = id(claimed.stdout, "claim_token");
    cli([
      "--board-task",
      "start",
      "--board-id",
      taskId,
      "--board-token",
      token,
      "--board-execution-ref",
      "run-x/step",
      "--cwd",
      dir,
    ]);

    const result = cli([
      "--board-task",
      "submit",
      "--board-id",
      taskId,
      "--board-token",
      token,
      "--board-summary",
      "no gate",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: --board-gate is required/);
  });

  void it("prints board: not created yet without creating .deus", () => {
    const dir = tempDir();
    const text = cli(["--board-graph", "--cwd", dir]);
    assert.equal(text.code, 0, text.stderr);
    assert.equal(text.stdout, "board: not created yet\n");
    assert.ok(!fs.existsSync(path.join(dir, ".deus")), ".deus must not be created");

    const json = cli(["--board-graph", "--json", "--cwd", dir]);
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.boardCreated, false);
    assert.equal(parsed.teams.length, 0);
    assert.equal(parsed.diagnostics.length, 0);
    assert.ok(parsed.generatedAt);
  });

  void it("prints (no tasks) for a board without tasks", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    board.close();

    const result = cli(["--board-graph", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /team main \(team-\S+\) — active\n  \(no tasks\)/);
  });

  void it("prints a valid graph with exit 0", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const done = board.createTask({ teamId, title: "done", goal: "g", actor: "lead", priority: 4 }).boardTaskId;
    const waiting = board.createTask({
      teamId,
      title: "waiting",
      goal: "g",
      actor: "lead",
      priority: 6,
      dependsOn: [done],
    }).boardTaskId;
    const blocked = board.createTask({
      teamId,
      title: "blocked",
      goal: "g",
      actor: "lead",
      priority: 5,
      dependsOn: [done],
    }).boardTaskId;
    const claim = board.claim(done, "lead");
    assert.ok(claim);
    board.start(done, claim.claimToken, "run/1");
    board.submit(done, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(done, "lead");
    board.block(blocked, "lead", "human");
    board.close();

    const result = cli(["--board-graph", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /team main \(team-\S+\) — active/);
    assert.match(result.stdout, new RegExp(`ready \\(1\\): ${waiting}`));
    assert.match(result.stdout, /layer 0:/);
    assert.match(result.stdout, new RegExp(`  ${done} \\[done\\] done`));
    assert.match(result.stdout, /layer 1:/);
    assert.match(result.stdout, new RegExp(`  ${waiting} \\[backlog\\] waiting`));
    assert.match(result.stdout, new RegExp(`  ${blocked} \\[blocked\\] blocked — deps: ${done} \\[done\\]`));
    assert.doesNotMatch(result.stdout, /waiting \(\d+\): ждёт зависимости/);
    assert.match(result.stdout, /mermaid:/);
    assert.match(result.stdout, /flowchart TD/);
    assert.match(result.stdout, /n\d+\["bt-\S+ waiting \(backlog\)\"]/);
  });

  void it("filters by --board-status and marks hidden dependencies", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const a = board.createTask({ teamId, title: "a", goal: "g", actor: "lead", priority: 4 }).boardTaskId;
    const b = board.createTask({
      teamId,
      title: "b",
      goal: "g",
      actor: "lead",
      priority: 6,
      dependsOn: [a],
    }).boardTaskId;
    const c = board.createTask({
      teamId,
      title: "c",
      goal: "g",
      actor: "lead",
      priority: 5,
      dependsOn: [b],
    }).boardTaskId;
    const claim = board.claim(a, "lead");
    assert.ok(claim);
    board.start(a, claim.claimToken, "run/1");
    board.submit(a, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(a, "lead");
    board.close();

    const result = cli(["--board-graph", "--board-status", "backlog", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`ready \\(1\\): ${b}`));
    assert.match(result.stdout, new RegExp(`  ${b} \\[backlog\\] b — deps: ${a} \\(hidden\\)`));
    assert.match(result.stdout, new RegExp(`  ${c} \\[backlog\\] c — ждёт ${b} \\[backlog\\]`));
    assert.doesNotMatch(result.stdout, new RegExp(`  ${a} \\[done\\] a`));

    const json = cli(["--board-graph", "--json", "--board-status", "backlog", "--cwd", dir]);
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as BoardGraph;
    assert.equal(parsed.teams.length, 1);
    assert.deepEqual(parsed.teams[0].ready, [b]);
    assert.deepEqual(parsed.teams[0].edges, [{ from: b, to: c }]);
    assert.deepEqual(parsed.teams[0].layers, [[b], [c]]);
    assert.equal(parsed.teams[0].nodes.find((node) => node.id === c)?.ready, false);
    assert.equal(parsed.teams[0].nodes.find((node) => node.id === c)?.waiting, true);
  });

  void it("exits 1 on a cycle without a stacktrace", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const a = board.createTask({ teamId, title: "a", goal: "g", actor: "lead", priority: 1 }).boardTaskId;
    const b = board.createTask({
      teamId,
      title: "b",
      goal: "g",
      actor: "lead",
      priority: 1,
      dependsOn: [a],
    }).boardTaskId;
    board.close();
    setDependsOn(dir, a, JSON.stringify([b]));

    const result = cli(["--board-graph", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    const cycle = result.stderr.match(/error: cycle: (.+)/);
    assert.ok(cycle, `expected a cycle error in ${result.stderr}`);
    const ids = (cycle as RegExpMatchArray)[1].split(" -> ");
    assert.equal(ids.length, 3);
    assert.equal(ids[0], ids[2]);
    assert.deepEqual(ids.slice(0, 2).sort(), [a, b].sort());
    // The rest of the graph is still printed.
    assert.match(result.stdout, /mermaid:/);
    assert.match(result.stdout, /n\d+\["bt-\S+ a \(backlog\)\"]/);
  });

  void it("exits 1 on a self-loop", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const a = board.createTask({ teamId, title: "a", goal: "g", actor: "lead", priority: 1 }).boardTaskId;
    board.close();
    setDependsOn(dir, a, JSON.stringify([a]));

    const result = cli(["--board-graph", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`error: cycle: ${a} -> ${a}`));
  });

  void it("exits 1 on a missing dependency", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const a = board.createTask({ teamId, title: "a", goal: "g", actor: "lead", priority: 1 }).boardTaskId;
    board.close();
    setDependsOn(dir, a, JSON.stringify(["bt-ghost"]));

    const result = cli(["--board-graph", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`error: missing_dependency: ${a} is missing bt-ghost`));
    assert.match(result.stdout, /missing: bt-ghost/);
  });

  void it("exits 1 on corrupt depends_on_json", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const a = board.createTask({ teamId, title: "a", goal: "g", actor: "lead", priority: 1 }).boardTaskId;
    board.close();
    setDependsOn(dir, a, '{"not":"an array"}');

    const result = cli(["--board-graph", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(
      result.stderr,
      new RegExp(`error: invalid_dependency_json: ${a} depends_on_json is not a string array`),
    );
    assert.match(result.stdout, /битый depends_on_json/);
  });

  void it("reports not_found for an unknown --board-team", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    board.close();

    const result = cli(["--board-graph", "--board-team", "ghost", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: not_found: team ghost/);
  });

  void it("reports invalid_input for an unknown --board-status", () => {
    const dir = tempDir();
    const result = cli(["--board-graph", "--board-status", "bogus", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_input: --board-status: unknown status "bogus"/);
  });

  void it("reports --board-status without --board-graph as invalid_input", () => {
    const dir = tempDir();
    const result = cli(["--board-status", "backlog", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_input: --board-status is only valid with --board-graph/);
  });

  void it("reports --board-graph combined with --board as invalid_input", () => {
    const dir = tempDir();
    const result = cli(["--board-graph", "--board", "--cwd", dir]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_input: --board-graph cannot be combined with --board/);
  });

  void it("is read-only: keeps the schema version and writes no events", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    board.createTask({ teamId, title: "a", goal: "g", actor: "lead", priority: 1 });
    board.close();

    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    db.close();

    const before = countEvents(dir);
    const result = cli(["--board-graph", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);

    const dbAfter = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(dbAfter.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    dbAfter.close();
    assert.equal(countEvents(dir), before);
  });

  void it("--json prints the board graph without flow or stack_run", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const done = board.createTask({ teamId, title: "done", goal: "g", actor: "lead", priority: 4 }).boardTaskId;
    const waiting = board.createTask({
      teamId,
      title: "waiting",
      goal: "g",
      actor: "lead",
      priority: 6,
      dependsOn: [done],
    }).boardTaskId;
    const claim = board.claim(done, "lead");
    assert.ok(claim);
    board.start(done, claim.claimToken, "run/1");
    board.submit(done, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(done, "lead");
    board.close();

    const result = cli(["--board-graph", "--json", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout) as BoardGraph;
    assert.equal(parsed.version, 1);
    assert.equal(parsed.boardCreated, true);
    assert.ok(parsed.generatedAt);
    assert.equal(parsed.teams.length, 1);
    const team = parsed.teams[0];
    assert.equal(team.name, "main");
    assert.equal(team.status, "active");
    assert.equal(team.nodes.length, 2);
    assert.deepEqual(team.ready, [waiting]);
    assert.deepEqual(team.edges, [{ from: done, to: waiting }]);
    assert.deepEqual(team.layers, [[done], [waiting]]);
    assert.deepEqual(team.missingDependencies, []);
    assert.deepEqual(team.cycles, []);
    assert.ok(!("flow" in parsed), "no flow in the graph JSON");
    assert.ok(!("stack_run" in parsed), "no stack_run in the graph JSON");
    assert.ok(!("flow" in team), "no flow in the team JSON");
    assert.ok(!("stack_run" in team), "no stack_run in the team JSON");
  });

  void it("--json keeps parity with selectReadyTasks on 1001 tasks", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const dependency = board.createTask({
      teamId,
      title: "dependency",
      goal: "g",
      actor: "lead",
      priority: 0,
    }).boardTaskId;
    for (let i = 0; i < 999; i += 1) {
      board.createTask({ teamId, title: `filler ${i}`, goal: "g", actor: "lead", priority: 10 });
    }
    const dependent = board.createTask({
      teamId,
      title: "dependent",
      goal: "g",
      actor: "lead",
      priority: 0,
      dependsOn: [dependency],
    }).boardTaskId;
    const claim = board.claim(dependency, "lead");
    assert.ok(claim);
    board.start(dependency, claim.claimToken, "run/1");
    board.submit(dependency, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(dependency, "lead");

    const result = cli(["--board-graph", "--json", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as BoardGraph;
    const team = parsed.teams[0];
    const expected = selectReadyTasks(board, teamId).map((task) => task.boardTaskId);
    assert.deepEqual(team.ready, expected);
    assert.equal(expected.length, 1_000);
    assert.ok(team.ready.includes(dependent));
    board.close();
  });

  function addNoteTask(dir: string): string {
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "note target",
      "--board-goal",
      "g",
      "--cwd",
      dir,
    ]);
    assert.equal(added.code, 0, added.stderr);
    return id(added.stdout, "task");
  }

  void it("adds a human note, keeps the status and shows it after a restart", () => {
    const dir = tempDir();
    const taskId = addNoteTask(dir);

    const note = cli([
      "--board-message",
      "please check the gate",
      "--board-id",
      taskId,
      "--board-actor",
      "me",
      "--cwd",
      dir,
    ]);
    assert.equal(note.code, 0, note.stderr);
    assert.match(note.stdout, new RegExp(`task ${taskId}: note added`));
    assert.deepEqual(taskEventTypes(dir, taskId), ["task/created", "task/human-message"]);

    const eventsBefore = countEvents(dir);
    const board = cli(["--board", "--cwd", dir]);
    assert.equal(board.code, 0, board.stderr);
    assert.match(board.stdout, new RegExp(`\\[backlog\\] ${taskId} note target`));
    assert.match(board.stdout, /note \[me, .+\]: please check the gate/);
    assert.equal(countEvents(dir), eventsBefore, "--board is read-only");

    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const row = db
      .prepare(`SELECT status FROM board_tasks WHERE board_task_id = ?`)
      .get(taskId) as { status: string };
    db.close();
    assert.equal(row.status, "backlog");
  });

  void it("shows at most three human notes on --board", () => {
    const dir = tempDir();
    const taskId = addNoteTask(dir);
    for (const text of ["first note", "second note", "third note", "fourth note"]) {
      const note = cli([
        "--board-message",
        text,
        "--board-id",
        taskId,
        "--board-actor",
        "me",
        "--cwd",
        dir,
      ]);
      assert.equal(note.code, 0, note.stderr);
    }

    const board = cli(["--board", "--cwd", dir]);
    assert.equal(board.code, 0, board.stderr);
    assert.match(board.stdout, /note \[me, .+\]: second note/);
    assert.match(board.stdout, /note \[me, .+\]: third note/);
    assert.match(board.stdout, /note \[me, .+\]: fourth note/);
    assert.doesNotMatch(board.stdout, /first note/);
  });

  void it("prints a multiline human note on a single line", () => {
    const dir = tempDir();
    const taskId = addNoteTask(dir);
    const note = cli([
      "--board-message",
      "line one\nline two",
      "--board-id",
      taskId,
      "--board-actor",
      "me",
      "--cwd",
      dir,
    ]);
    assert.equal(note.code, 0, note.stderr);

    const board = cli(["--board", "--cwd", dir]);
    assert.match(board.stdout, /: line one line two\n/);
  });

  void it("returns not_found for --board-message without creating .deus", () => {
    const dir = tempDir();
    const result = cli([
      "--board-message",
      "hello",
      "--board-id",
      "bt-ghost",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: not_found: board is not created yet/);
    assert.ok(!fs.existsSync(path.join(dir, ".deus")), ".deus must not be created");
  });

  void it("rejects an empty message and an unknown task without writing an event", () => {
    const dir = tempDir();
    const taskId = addNoteTask(dir);
    const before = countEvents(dir);

    const empty = cli([
      "--board-message",
      "   ",
      "--board-id",
      taskId,
      "--cwd",
      dir,
    ]);
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /error: invalid_input: --board-message must not be empty/);

    const unknown = cli([
      "--board-message",
      "hello",
      "--board-id",
      "bt-ghost",
      "--cwd",
      dir,
    ]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /error: not_found: task not found: bt-ghost/);

    assert.equal(countEvents(dir), before);
  });

  void it("rejects --board-message combined with a board view", () => {
    const dir = tempDir();
    const result = cli([
      "--board-message",
      "hello",
      "--board-id",
      "bt-ghost",
      "--board",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /error: invalid_input: --board-message cannot be combined with --board/,
    );
  });

  void it("prints an awaiting spec block with the spec-ready command and no SPEC path", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const parked = board.createTask({
      teamId,
      title: "needs spec",
      goal: "g",
      actor: "lead",
      assignee: "alice",
    }).boardTaskId;
    board.awaitSpec(parked, "human", { reason: "need a human" });
    const ordinary = board.createTask({
      teamId,
      title: "ordinary",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    board.close();

    const eventsBefore = countEvents(dir);
    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /awaiting spec:/);
    assert.match(
      result.stdout,
      new RegExp(`${parked} needs spec \\(attempt 1\\) @alice`),
    );
    assert.match(
      result.stdout,
      new RegExp(`approve: deus --board-task spec-ready --board-id ${parked}`),
    );
    // The block comes before the ordinary tasks and the parked task is not
    // repeated in the regular list: its title and status appear once each there.
    assert.ok(result.stdout.indexOf("awaiting spec:") < result.stdout.indexOf(ordinary));
    assert.equal((result.stdout.match(/needs spec/g) ?? []).length, 1);
    assert.doesNotMatch(result.stdout, /\[awaiting_spec\]/);
    assert.match(result.stdout, new RegExp(`\\[backlog\\] ${ordinary} ordinary`));
    assert.doesNotMatch(result.stdout, /spec: missing/);
    assert.doesNotMatch(result.stdout, /SPEC\.md/);
    assert.equal(countEvents(dir), eventsBefore, "--board is read-only");
  });

  void it("prints only the awaiting spec block when every task waits", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const task = board.createTask({
      teamId: mainTeamId(board),
      title: "only waiting",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    board.awaitSpec(task, "human");
    board.close();

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /awaiting spec:/);
    assert.doesNotMatch(result.stdout, /\(no tasks\)/);
  });

  void it("allows a human note on awaiting_spec without changing the status", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const task = board.createTask({
      teamId: mainTeamId(board),
      title: "note while waiting",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    board.awaitSpec(task, "human");
    board.close();

    const note = cli([
      "--board-message",
      "write the spec first",
      "--board-id",
      task,
      "--board-actor",
      "me",
      "--cwd",
      dir,
    ]);
    assert.equal(note.code, 0, note.stderr);
    assert.deepEqual(taskEventTypes(dir, task), [
      "task/created",
      "task/awaiting-spec",
      "task/human-message",
    ]);

    const view = cli(["--board", "--cwd", dir]);
    assert.equal(view.code, 0, view.stderr);
    assert.match(view.stdout, /awaiting spec:/);
    assert.match(view.stdout, /note \[me, .+\]: write the spec first/);

    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const row = db
      .prepare(`SELECT status FROM board_tasks WHERE board_task_id = ?`)
      .get(task) as { status: string };
    db.close();
    assert.equal(row.status, "awaiting_spec");
  });

  void it("does not select awaiting_spec as a ready team task", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const task = board.createTask({
      teamId: mainTeamId(board),
      title: "waiting for spec",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    board.awaitSpec(task, "human");

    const ready = selectReadyTasks(board, mainTeamId(board));
    board.close();

    assert.ok(!ready.some((item) => item.boardTaskId === task));
  });

  void it("parks a backlog task with await-spec and records the reason", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const task = board.createTask({
      teamId: mainTeamId(board),
      title: "needs spec",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    board.close();

    const result = cli([
      "--board-task",
      "await-spec",
      "--board-id",
      task,
      "--board-actor",
      "human",
      "--board-reason",
      "wait for the spec",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`task: ${task} status: awaiting_spec`));

    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const row = db
      .prepare(`SELECT status FROM board_tasks WHERE board_task_id = ?`)
      .get(task) as { status: string };
    db.close();
    assert.equal(row.status, "awaiting_spec");
    assert.deepEqual(taskEventTypes(dir, task), ["task/created", "task/awaiting-spec"]);
  });

  void it("returns an awaiting_spec task to backlog with spec-ready without changing the attempt", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const task = board.createTask({
      teamId: mainTeamId(board),
      title: "needs spec",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    const claim = board.claim(task, "lead");
    assert.ok(claim);
    board.start(task, claim.claimToken, "run/1");
    board.submit(task, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.rework(task, "lead", "check the spec");
    board.awaitSpec(task, "human");
    board.close();

    const result = cli([
      "--board-task",
      "spec-ready",
      "--board-id",
      task,
      "--board-actor",
      "human",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`task: ${task} status: backlog`));

    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const row = db
      .prepare(`SELECT status, attempt FROM board_tasks WHERE board_task_id = ?`)
      .get(task) as { status: string; attempt: number };
    db.close();
    assert.equal(row.status, "backlog");
    assert.equal(row.attempt, 2);
    assert.deepEqual(taskEventTypes(dir, task), [
      "task/created",
      "task/claimed",
      "task/started",
      "task/submitted",
      "task/reworked",
      "task/awaiting-spec",
      "task/spec-ready",
    ]);
  });

  void it("rejects await-spec and spec-ready outside their status", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const backlog = board.createTask({
      teamId,
      title: "backlog",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    const running = board.createTask({
      teamId,
      title: "running",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    const blocked = board.createTask({
      teamId,
      title: "blocked",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    const claim = board.claim(running, "lead");
    assert.ok(claim);
    board.start(running, claim.claimToken, "run/1");
    board.block(blocked, "lead", "human");
    board.close();

    const awaitSpecOnRunning = cli([
      "--board-task",
      "await-spec",
      "--board-id",
      running,
      "--cwd",
      dir,
    ]);
    assert.equal(awaitSpecOnRunning.code, 1, awaitSpecOnRunning.stderr);
    assert.match(
      awaitSpecOnRunning.stderr,
      /error: invalid_transition: cannot await spec for a task in status running/,
    );

    const awaitSpecOnBlocked = cli([
      "--board-task",
      "await-spec",
      "--board-id",
      blocked,
      "--cwd",
      dir,
    ]);
    assert.equal(awaitSpecOnBlocked.code, 1, awaitSpecOnBlocked.stderr);
    assert.match(
      awaitSpecOnBlocked.stderr,
      /error: invalid_transition: cannot await spec for a task in status blocked/,
    );

    const specReadyOnBacklog = cli([
      "--board-task",
      "spec-ready",
      "--board-id",
      backlog,
      "--cwd",
      dir,
    ]);
    assert.equal(specReadyOnBacklog.code, 1, specReadyOnBacklog.stderr);
    assert.match(
      specReadyOnBacklog.stderr,
      /error: invalid_transition: cannot mark spec ready for a task in status backlog/,
    );
  });

  void it("returns not_found for await-spec and spec-ready without creating .deus", () => {
    const dir = tempDir();

    const noBoard = cli([
      "--board-task",
      "await-spec",
      "--board-id",
      "bt-ghost",
      "--cwd",
      dir,
    ]);
    assert.equal(noBoard.code, 1, noBoard.stderr);
    assert.match(noBoard.stderr, /error: not_found: board is not created yet/);
    assert.ok(!fs.existsSync(path.join(dir, ".deus")), ".deus must not be created");

    const noBoardReady = cli([
      "--board-task",
      "spec-ready",
      "--board-id",
      "bt-ghost",
      "--cwd",
      dir,
    ]);
    assert.equal(noBoardReady.code, 1, noBoardReady.stderr);
    assert.match(noBoardReady.stderr, /error: not_found: board is not created yet/);
    assert.ok(!fs.existsSync(path.join(dir, ".deus")), ".deus must not be created");

    const board = openBoard(dir);
    board.close();
    const noTask = cli([
      "--board-task",
      "spec-ready",
      "--board-id",
      "bt-ghost",
      "--cwd",
      dir,
    ]);
    assert.equal(noTask.code, 1, noTask.stderr);
    assert.match(noTask.stderr, /error: not_found: task not found: bt-ghost/);
  });

  void it("lists the phase 1 board actions in the help and no deferred flags", () => {
    const result = cli(["--help"]);
    assert.equal(result.code, 0);
    assert.match(
      result.stdout,
      /--board-task <act>   Board mutation: add\|claim\|start\|submit\|accept\|rework\|retry\|block\|cancel\|await-spec\|spec-ready/,
    );
    assert.match(result.stdout, /--board-graph/);
    assert.match(result.stdout, /--board-status/);
    assert.match(result.stdout, /--board-team/);
    assert.match(result.stdout, /--board-message/);
    assert.match(result.stdout, /--json/);
    assert.doesNotMatch(result.stdout, /--board-flow/);
    assert.doesNotMatch(result.stdout, /stack_run/);
  });

  void it("rejects --board-task combined with the other board and wake flags", () => {
    const dir = tempDir();
    const conflicts: string[][] = [
      ["--board", "--board-task", "add"],
      ["--board-graph", "--board-task", "add"],
      ["--board-message", "note", "--board-task", "add"],
      ["--team-run", "--board-task", "add"],
      ["--wake", "--board-task", "add"],
      ["--wake-status", "--board-task", "add"],
      ["--wake-register", "ses-123", "--board-task", "add"],
      ["--swarm", "--board-task", "add"],
    ];
    for (const args of conflicts) {
      const result = cli([...args, "--cwd", dir]);
      assert.equal(result.code, 1, `${args.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, /error: invalid_input: /);
    }
  });

  void it("filters the graph by --board-status awaiting_spec after v6", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const done = board.createTask({
      teamId,
      title: "done",
      goal: "g",
      actor: "lead",
      priority: 1,
    }).boardTaskId;
    const backlog = board.createTask({
      teamId,
      title: "backlog",
      goal: "g",
      actor: "lead",
      priority: 2,
      dependsOn: [done],
    }).boardTaskId;
    const blocked = board.createTask({
      teamId,
      title: "blocked",
      goal: "g",
      actor: "lead",
      priority: 3,
    }).boardTaskId;
    const awaiting = board.createTask({
      teamId,
      title: "awaiting spec",
      goal: "g",
      actor: "lead",
      priority: 4,
    }).boardTaskId;
    const claim = board.claim(done, "lead");
    assert.ok(claim);
    board.start(done, claim.claimToken, "run/1");
    board.submit(done, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(done, "lead");
    board.block(blocked, "lead", "human");
    board.awaitSpec(awaiting, "human");

    const unfiltered = cli(["--board-graph", "--json", "--cwd", dir]);
    assert.equal(unfiltered.code, 0, unfiltered.stderr);
    const full = JSON.parse(unfiltered.stdout) as BoardGraph;
    const fullTeam = full.teams[0];
    assert.deepEqual(fullTeam.ready, [backlog]);
    assert.equal(fullTeam.nodes.find((node) => node.id === awaiting)?.ready, false);

    const result = cli(["--board-graph", "--board-status", "awaiting_spec", "--json", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as BoardGraph;
    const team = parsed.teams[0];
    assert.equal(team.nodes.length, 1);
    assert.equal(team.nodes[0].id, awaiting);
    assert.equal(team.nodes[0].status, "awaiting_spec");
    assert.equal(team.nodes[0].ready, false);
    assert.deepEqual(team.ready, []);
    assert.deepEqual(team.edges, []);

    const text = cli(["--board-graph", "--board-status", "awaiting_spec", "--cwd", dir]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(
      text.stdout,
      new RegExp(`  ${awaiting} \\[awaiting_spec\\] awaiting spec`),
    );
    assert.doesNotMatch(text.stdout, new RegExp(`  ${backlog} \\[backlog\\]`));
    board.close();
  });

  void it("keeps the graph ready parity on a real v6 board with awaiting_spec", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const done = board.createTask({
      teamId,
      title: "done",
      goal: "g",
      actor: "lead",
      priority: 1,
    }).boardTaskId;
    const backlog = board.createTask({
      teamId,
      title: "backlog",
      goal: "g",
      actor: "lead",
      priority: 2,
      dependsOn: [done],
    }).boardTaskId;
    const blocked = board.createTask({
      teamId,
      title: "blocked",
      goal: "g",
      actor: "lead",
      priority: 3,
    }).boardTaskId;
    const awaiting = board.createTask({
      teamId,
      title: "awaiting spec",
      goal: "g",
      actor: "lead",
      priority: 4,
    }).boardTaskId;
    const staleClaimed = board.createTask({
      teamId,
      title: "stale claimed",
      goal: "g",
      actor: "lead",
      priority: 5,
    }).boardTaskId;
    const claim = board.claim(done, "lead");
    assert.ok(claim);
    board.start(done, claim.claimToken, "run/1");
    board.submit(done, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(done, "lead");
    board.block(blocked, "lead", "human");
    board.awaitSpec(awaiting, "human");
    const staleClaim = board.claim(staleClaimed, "lead");
    assert.ok(staleClaim);
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db
      .prepare(`UPDATE board_tasks SET lease_until = ? WHERE board_task_id = ?`)
      .run("2020-01-01T00:00:00.000Z", staleClaimed);
    db.close();
    const expected = selectReadyTasks(board, teamId).map((task) => task.boardTaskId);
    board.close();

    const result = cli(["--board-graph", "--json", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as BoardGraph;
    const team = parsed.teams[0];
    assert.deepEqual(team.ready, expected);
    assert.deepEqual(expected.sort(), [backlog, staleClaimed].sort());
    for (const node of team.nodes) {
      assert.equal(node.ready, expected.includes(node.id));
    }
    assert.equal(team.nodes.find((node) => node.id === awaiting)?.ready, false);
  });
});
