import assert from "node:assert";
import { spawnSync } from "node:child_process";

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { openBoard, type Board, type BoardTask } from "../../v2/board.ts";
import { type BoardGraph } from "../../v2/board-graph.ts";
import {
  approveSpec,
  cardDirFor,
  cardFile,
  cardLockPath,
  initCard,
  readCard,
  writeCard,
  type CardCheckpoint,
} from "../../v2/card-checkpoint.ts";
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

/** Turns a real v7 database into the v6 shape: no `flow`/`stack_run` columns. */
function downgradeToV6(dir: string): void {
  const db = new Database(path.join(dir, ".deus", "board.db"));
  db.exec(`
    DROP INDEX IF EXISTS idx_board_tasks_stack_run;
    ALTER TABLE board_tasks DROP COLUMN flow;
    ALTER TABLE board_tasks DROP COLUMN stack_run;
  `);
  db.pragma("user_version = 6");
  db.close();
}

function schemaVersion(dir: string): number {
  const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
  const version = db.pragma("user_version", { simple: true }) as number;
  db.close();
  return version;
}

function taskRow(dir: string, taskId: string): BoardTask {
  const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
  const row = db
    .prepare(`SELECT status, flow, stack_run, attempt FROM board_tasks WHERE board_task_id = ?`)
    .get(taskId) as
    | { status: string; flow: string; stack_run: string | null; attempt: number }
    | undefined;
  db.close();
  assert.ok(row, `task ${taskId} should exist`);
  return {
    boardTaskId: taskId,
    flow: row.flow as BoardTask["flow"],
    stackRun: row.stack_run ?? undefined,
    status: row.status as BoardTask["status"],
    attempt: row.attempt,
  } as BoardTask;
}

type AttachedStatus =
  | "backlog"
  | "blocked"
  | "running"
  | "review"
  | "awaiting_spec"
  | "done"
  | "cancelled";

/** A stack-flow task with an attached run, moved to the requested status. */
function createAttachedStackTask(
  dir: string,
  status: AttachedStatus,
  stackRun = "run-clistack",
): { taskId: string; token: string; stackRun: string } {
  const board = openBoard(dir);
  const teamId = mainTeamId(board);
  const task = board.createTask({
    teamId,
    title: `stack ${status}`,
    goal: "g",
    actor: "lead",
    flow: "stack",
  });
  const taskId = task.boardTaskId;
  const claim = board.claim(taskId, "lead");
  assert.ok(claim, "claim should succeed");
  board.start(taskId, claim.claimToken, `${stackRun}/${taskId}`);
  board.attachStackRun(taskId, stackRun, claim.claimToken);
  switch (status) {
    case "blocked":
      board.block(taskId, "lead", "boom", claim.claimToken);
      break;
    case "review":
      board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "ok" });
      break;
    case "awaiting_spec":
      board.awaitSpec(taskId, "lead", { stackRun, claimToken: claim.claimToken });
      break;
    case "backlog":
      board.block(taskId, "lead", "boom", claim.claimToken);
      board.retry(taskId, "lead");
      break;
    case "running":
      break;
    case "done":
      board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "ok" });
      board.accept(taskId, "lead");
      break;
    case "cancelled":
      board.awaitSpec(taskId, "lead", { stackRun, claimToken: claim.claimToken });
      board.cancel(taskId, "lead");
      break;
  }
  board.close();
  return { taskId, token: claim.claimToken, stackRun };
}

const DRAFT_SPEC = "# SPEC\n\n> Status: draft\n\nBody stays.\n";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** A stack card parked in `status` with an initial checkpoint and optional SPEC. */
function seedStackSpec(
  dir: string,
  status: AttachedStatus = "awaiting_spec",
  spec: string | null = DRAFT_SPEC,
): { taskId: string; stackRun: string; cardDir: string } {
  const { taskId, stackRun } = createAttachedStackTask(dir, status);
  initCard(dir, { taskId, stackRun, flow: "stack", attempt: 1 });
  const cardDir = cardDirFor(dir, stackRun, taskId);
  if (spec !== null) fs.writeFileSync(path.join(cardDir, "SPEC.md"), spec, "utf-8");
  return { taskId, stackRun, cardDir };
}

function specReadyCli(dir: string, taskId: string) {
  return cli([
    "--board-task",
    "spec-ready",
    "--board-id",
    taskId,
    "--board-actor",
    "human",
    "--cwd",
    dir,
  ]);
}

function lastEventPayload(dir: string, taskId: string): Record<string, unknown> {
  const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
  const row = db
    .prepare(
      `SELECT event_type, payload_json FROM board_events WHERE board_task_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(taskId) as { event_type: string; payload_json: string };
  db.close();
  return { eventType: row.event_type, ...(JSON.parse(row.payload_json) as object) };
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

  void it("creates a session card with --board-flow session and defaults without it", () => {
    const withFlag = tempDir();
    const added = cli([
      "--board-task",
      "add",
      "--board-title",
      "flow task",
      "--board-goal",
      "g",
      "--board-flow",
      "session",
      "--cwd",
      withFlag,
    ]);
    assert.equal(added.code, 0, added.stderr);
    const flagged = id(added.stdout, "task");
    assert.equal(taskRow(withFlag, flagged).flow, "session");

    const defaultDir = tempDir();
    const defaulted = cli([
      "--board-task",
      "add",
      "--board-title",
      "default flow",
      "--board-goal",
      "g",
      "--cwd",
      defaultDir,
    ]);
    assert.equal(defaulted.code, 0, defaulted.stderr);
    const plain = id(defaulted.stdout, "task");
    assert.equal(taskRow(defaultDir, plain).flow, "session");
  });

  void it("accepts stack flows and rejects a bogus flow before creating a task", () => {
    for (const flow of ["stack", "stack_strict"] as const) {
      const dir = tempDir();
      const result = cli([
        "--board-task",
        "add",
        "--board-title",
        "stack flow",
        "--board-goal",
        "g",
        "--board-flow",
        flow,
        "--cwd",
        dir,
      ]);
      assert.equal(result.code, 0, result.stderr);
      const board = openBoard(dir);
      const created = board.list({ teamId: mainTeamId(board) })[0];
      assert.equal(created?.flow, flow);
    }

    const dir = tempDir();
    const result = cli([
      "--board-task",
      "add",
      "--board-title",
      "bad flow",
      "--board-goal",
      "g",
      "--board-flow",
      "bogus",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_input: --board-flow/);
    assert.ok(!fs.existsSync(path.join(dir, ".deus")), ".deus must not be created");
  });

  void it("rejects --board-flow outside add and set-flow", () => {
    const dir = tempDir();
    const result = cli([
      "--board-task",
      "retry",
      "--board-id",
      "bt-ghost",
      "--board-flow",
      "session",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_input: --board-flow is only valid/);
    assert.ok(!fs.existsSync(path.join(dir, ".deus")), ".deus must not be created");
  });

  void it("set-flow moves a backlog stack card back to session", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const taskId = board.createTask({
      teamId,
      title: "stack to session",
      goal: "g",
      actor: "lead",
      flow: "stack",
    }).boardTaskId;
    board.close();

    const result = cli([
      "--board-task",
      "set-flow",
      "--board-id",
      taskId,
      "--board-flow",
      "session",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`task: ${taskId} flow: session`));
    assert.equal(taskRow(dir, taskId).flow, "session");
    assert.ok(taskEventTypes(dir, taskId).includes("task/flow-changed"));
  });

  void it("set-flow rejects a running stack card with exit 1", () => {
    const dir = tempDir();
    const { taskId } = createAttachedStackTask(dir, "running");

    const result = cli([
      "--board-task",
      "set-flow",
      "--board-id",
      taskId,
      "--board-flow",
      "session",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_transition/);
    const row = taskRow(dir, taskId);
    assert.equal(row.status, "running");
    assert.equal(row.flow, "stack");
  });

  void it("set-flow refuses to change flow while a card.json exists", () => {
    const dir = tempDir();
    const { taskId, stackRun } = createAttachedStackTask(dir, "running");
    initCard(dir, { stackRun, taskId, flow: "stack", attempt: 1 });
    const before = readCard(dir, stackRun, taskId);
    assert.ok(before);

    const result = cli([
      "--board-task",
      "set-flow",
      "--board-id",
      taskId,
      "--board-flow",
      "session",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_transition: card\.json exists/);
    assert.equal(taskRow(dir, taskId).flow, "stack");
    const after = readCard(dir, stackRun, taskId);
    assert.ok(after);
    assert.equal(after.card.phase, before.card.phase);
    assert.equal(after.card.status, before.card.status);
  });

  void it("set-flow to stack succeeds from backlog and rejects a non-null stack_run", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const teamId = mainTeamId(board);
    const taskId = board.createTask({
      teamId,
      title: "session to stack",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    board.close();

    const result = cli([
      "--board-task",
      "set-flow",
      "--board-id",
      taskId,
      "--board-flow",
      "stack",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`task: ${taskId} flow: stack`));
    assert.equal(taskRow(dir, taskId).flow, "stack");

    const attached = createAttachedStackTask(dir, "backlog");
    const rejected = cli([
      "--board-task",
      "set-flow",
      "--board-id",
      attached.taskId,
      "--board-flow",
      "stack",
      "--cwd",
      dir,
    ]);
    assert.equal(rejected.code, 1, rejected.stderr);
    assert.match(rejected.stderr, /error: invalid_transition/);
    assert.equal(taskRow(dir, attached.taskId).flow, "stack");
    assert.equal(taskRow(dir, attached.taskId).stackRun, attached.stackRun);
  });

  void it("reset-stack clears the pointer from backlog and blocked and keeps the old directory", () => {
    for (const status of ["backlog", "blocked"] as const) {
      const dir = tempDir();
      const { taskId, stackRun } = createAttachedStackTask(dir, status);
      initCard(dir, { stackRun, taskId, flow: "stack", attempt: 1 });

      const result = cli(["--board-task", "reset-stack", "--board-id", taskId, "--cwd", dir]);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /status: backlog/);
      assert.match(result.stdout, /stack_run: cleared/);
      assert.ok(
        result.stdout.includes(cardDirFor(dir, stackRun, taskId)),
        "the old card directory is printed as audit",
      );
      const row = taskRow(dir, taskId);
      assert.equal(row.status, "backlog");
      assert.equal(row.stackRun, undefined);
      assert.ok(taskEventTypes(dir, taskId).includes("task/stack-reset"));
      assert.ok(fs.existsSync(cardFile(dir, stackRun, taskId)), "old directory is not deleted");
      assert.equal(readCard(dir, stackRun, taskId)?.card.status, "running");
    }
  });

  void it("reset-stack rejects running and awaiting_spec cards", () => {
    for (const status of ["running", "awaiting_spec"] as const) {
      const dir = tempDir();
      const { taskId, stackRun } = createAttachedStackTask(dir, status);
      const result = cli(["--board-task", "reset-stack", "--board-id", taskId, "--cwd", dir]);
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /error: invalid_transition/);
      const row = taskRow(dir, taskId);
      assert.equal(row.status, status);
      assert.equal(row.stackRun, stackRun);
    }
  });

  void it("set-flow and reset-stack are not_found without creating .deus", () => {
    for (const args of [
      ["--board-task", "set-flow", "--board-id", "bt-ghost", "--board-flow", "session"],
      ["--board-task", "reset-stack", "--board-id", "bt-ghost"],
    ]) {
      const dir = tempDir();
      const result = cli([...args, "--cwd", dir]);
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /error: not_found: board is not created yet/);
      assert.ok(!fs.existsSync(path.join(dir, ".deus")), ".deus must not be created");
    }
  });

  void it("cancel writes the card cancelled from backlog, blocked and awaiting_spec", () => {
    for (const status of ["backlog", "blocked", "awaiting_spec"] as const) {
      const dir = tempDir();
      const { taskId, stackRun } = createAttachedStackTask(dir, status);
      initCard(dir, { stackRun, taskId, flow: "stack", attempt: 1 });
      const before = readCard(dir, stackRun, taskId);
      assert.ok(before);

      const result = cli(["--board-task", "cancel", "--board-id", taskId, "--cwd", dir]);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /status: cancelled/);
      const row = taskRow(dir, taskId);
      assert.equal(row.status, "cancelled");
      assert.equal(row.stackRun, stackRun);

      const after = readCard(dir, stackRun, taskId);
      assert.ok(after);
      assert.equal(after.card.status, "cancelled");
      assert.equal(after.card.phase, before.card.phase);
      assert.equal(after.card.usage.length, 0);
      assert.ok(taskEventTypes(dir, taskId).includes("task/cancelled"));
    }
  });

  void it("cancel succeeds with a warning when the card is missing or broken", () => {
    const missingDir = tempDir();
    const missing = createAttachedStackTask(missingDir, "backlog");
    const missingCancel = cli([
      "--board-task",
      "cancel",
      "--board-id",
      missing.taskId,
      "--cwd",
      missingDir,
    ]);
    assert.equal(missingCancel.code, 0, missingCancel.stderr);
    assert.match(missingCancel.stderr, /warning: card: card\.json is missing/);
    assert.equal(taskRow(missingDir, missing.taskId).status, "cancelled");

    const brokenDir = tempDir();
    const broken = createAttachedStackTask(brokenDir, "blocked");
    const dirPath = cardDirFor(brokenDir, broken.stackRun ?? "run-clistack", broken.taskId);
    fs.mkdirSync(dirPath, { recursive: true });
    const brokenFile = cardFile(brokenDir, broken.stackRun ?? "run-clistack", broken.taskId);
    fs.writeFileSync(brokenFile, "{not json", "utf-8");

    const brokenCancel = cli([
      "--board-task",
      "cancel",
      "--board-id",
      broken.taskId,
      "--cwd",
      brokenDir,
    ]);
    assert.equal(brokenCancel.code, 0, brokenCancel.stderr);
    assert.match(brokenCancel.stderr, /warning: card: /);
    assert.equal(taskRow(brokenDir, broken.taskId).status, "cancelled");
    assert.equal(fs.readFileSync(brokenFile, "utf-8"), "{not json");
  });

  void it("a repeated cancel fails without resurrecting the cancelled card", () => {
    const dir = tempDir();
    const { taskId, stackRun } = createAttachedStackTask(dir, "backlog");
    initCard(dir, { stackRun, taskId, flow: "stack", attempt: 1 });
    assert.equal(cli(["--board-task", "cancel", "--board-id", taskId, "--cwd", dir]).code, 0);

    const again = cli(["--board-task", "cancel", "--board-id", taskId, "--cwd", dir]);
    assert.equal(again.code, 1, again.stderr);
    assert.match(again.stderr, /error: invalid_transition/);
    assert.equal(taskRow(dir, taskId).status, "cancelled");
    assert.equal(readCard(dir, stackRun, taskId)?.card.status, "cancelled");
  });

  void it("cancel running as the lead or with the claim token tombstones the card", () => {
    const leadDir = tempDir();
    const leadTask = createAttachedStackTask(leadDir, "running");
    initCard(leadDir, {
      taskId: leadTask.taskId,
      stackRun: leadTask.stackRun,
      flow: "stack",
      attempt: 1,
    });
    const leadCancel = cli([
      "--board-task",
      "cancel",
      "--board-id",
      leadTask.taskId,
      "--cwd",
      leadDir,
    ]);
    assert.equal(leadCancel.code, 0, leadCancel.stderr);
    assert.equal(taskRow(leadDir, leadTask.taskId).status, "cancelled");
    assert.equal(taskRow(leadDir, leadTask.taskId).stackRun, leadTask.stackRun);
    assert.equal(
      readCard(leadDir, leadTask.stackRun, leadTask.taskId)?.card.status,
      "cancelled",
    );

    const ownerDir = tempDir();
    const ownerTask = createAttachedStackTask(ownerDir, "running");
    initCard(ownerDir, {
      taskId: ownerTask.taskId,
      stackRun: ownerTask.stackRun,
      flow: "stack",
      attempt: 1,
    });
    const ownerCancel = cli([
      "--board-task",
      "cancel",
      "--board-id",
      ownerTask.taskId,
      "--board-actor",
      "worker",
      "--board-token",
      ownerTask.token,
      "--cwd",
      ownerDir,
    ]);
    assert.equal(ownerCancel.code, 0, ownerCancel.stderr);
    assert.equal(taskRow(ownerDir, ownerTask.taskId).status, "cancelled");
    assert.equal(
      readCard(ownerDir, ownerTask.stackRun, ownerTask.taskId)?.card.status,
      "cancelled",
    );
  });

  void it("cancel running rejects a non-owner without the claim token", () => {
    const dir = tempDir();
    const { taskId, stackRun } = createAttachedStackTask(dir, "running");
    initCard(dir, { taskId, stackRun, flow: "stack", attempt: 1 });

    const result = cli([
      "--board-task",
      "cancel",
      "--board-id",
      taskId,
      "--board-actor",
      "stranger",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: not_owner/);
    assert.equal(taskRow(dir, taskId).status, "running");
    assert.equal(readCard(dir, stackRun, taskId)?.card.status, "running");
  });

  void it("cancel claimed without a stack run or card only cancels the board", () => {
    const noRunDir = tempDir();
    const noRunBoard = openBoard(noRunDir);
    const noRunTeam = mainTeamId(noRunBoard);
    const noRunId = noRunBoard.createTask({
      teamId: noRunTeam,
      title: "claimed stack without run",
      goal: "g",
      actor: "lead",
      flow: "stack",
    }).boardTaskId;
    noRunBoard.claim(noRunId, "lead");
    noRunBoard.close();

    const noRunCancel = cli([
      "--board-task",
      "cancel",
      "--board-id",
      noRunId,
      "--cwd",
      noRunDir,
    ]);
    assert.equal(noRunCancel.code, 0, noRunCancel.stderr);
    assert.equal(taskRow(noRunDir, noRunId).status, "cancelled");
    assert.equal(taskRow(noRunDir, noRunId).stackRun, undefined);
    assert.equal(fs.existsSync(cardFile(noRunDir, "run-clistack", noRunId)), false);

    const noCardDir = tempDir();
    const { taskId, stackRun } = createAttachedStackTask(noCardDir, "blocked");
    const noCardBoard = openBoard(noCardDir);
    noCardBoard.retry(taskId, "lead");
    noCardBoard.claim(taskId, "lead");
    noCardBoard.close();
    assert.equal(taskRow(noCardDir, taskId).status, "claimed");
    assert.equal(taskRow(noCardDir, taskId).stackRun, stackRun);

    const noCardCancel = cli([
      "--board-task",
      "cancel",
      "--board-id",
      taskId,
      "--cwd",
      noCardDir,
    ]);
    assert.equal(noCardCancel.code, 0, noCardCancel.stderr);
    assert.equal(taskRow(noCardDir, taskId).status, "cancelled");
    assert.equal(taskRow(noCardDir, taskId).stackRun, stackRun);
    assert.equal(fs.existsSync(cardFile(noCardDir, stackRun, taskId)), false);
  });

  void it("cancel claimed with a checkpoint writes the tombstone", () => {
    const dir = tempDir();
    const { taskId, stackRun } = createAttachedStackTask(dir, "blocked");
    const board = openBoard(dir);
    board.retry(taskId, "lead");
    board.claim(taskId, "lead");
    board.close();
    assert.equal(taskRow(dir, taskId).status, "claimed");
    initCard(dir, { taskId, stackRun, flow: "stack", attempt: 1 });

    const result = cli(["--board-task", "cancel", "--board-id", taskId, "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(taskRow(dir, taskId).status, "cancelled");
    assert.equal(taskRow(dir, taskId).stackRun, stackRun);
    assert.equal(readCard(dir, stackRun, taskId)?.card.status, "cancelled");
  });

  void it("cancel review turns succeeded into cancelled and keeps close-report bytes", () => {
    const dir = tempDir();
    const { taskId, stackRun } = createAttachedStackTask(dir, "review");
    const created = initCard(dir, { taskId, stackRun, flow: "stack", attempt: 1 });
    writeCard(
      dir,
      {
        ...created.card,
        phase: "closing",
        status: "succeeded",
        spec: { path: "SPEC.md", hash: "hash-1" },
        approval: {
          hash: "hash-1",
          approvedAt: new Date(0).toISOString(),
          mode: "human",
        },
        plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: "hash-1" },
      },
      { expectFileHash: created.fileHash },
    );
    const report = path.join(cardDirFor(dir, stackRun, taskId), "close-report.md");
    fs.writeFileSync(report, "# close\n\nverified evidence\n", "utf-8");
    const before = fs.readFileSync(report);

    const result = cli(["--board-task", "cancel", "--board-id", taskId, "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(taskRow(dir, taskId).status, "cancelled");
    assert.equal(taskRow(dir, taskId).stackRun, stackRun);
    const after = readCard(dir, stackRun, taskId);
    assert.ok(after);
    assert.equal(after.card.status, "cancelled");
    assert.deepEqual(fs.readFileSync(report), before, "close-report.md stays byte-identical");
  });

  void it("lists the board actions and phase 2a flags in the help", () => {
    const result = cli(["--help"]);
    assert.equal(result.code, 0);
    assert.match(
      result.stdout,
      /--board-task <act>   Board mutation: add\|set-flow\|claim\|start\|submit\|accept\|rework\|retry\|block\|cancel\|await-spec\|spec-ready\|reset-stack/,
    );
    assert.match(result.stdout, /--board-flow <flow>/);
    assert.match(result.stdout, /--board-graph/);
    assert.match(result.stdout, /--board-status/);
    assert.match(result.stdout, /--board-team/);
    assert.match(result.stdout, /--board-message/);
    assert.match(result.stdout, /--json/);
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

  void it("shows flow, stack phase, run, SPEC and one approve for a stack card", () => {
    const dir = tempDir();
    const { taskId, stackRun } = seedStackSpec(dir);
    const before = readCard(dir, stackRun, taskId);
    assert.ok(before);

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      result.stdout.includes(`flow=stack stack=discover stack_run=${stackRun}`),
      result.stdout,
    );
    assert.ok(
      result.stdout.includes(`spec: .deus/runs/${stackRun}/${taskId}/SPEC.md`),
      result.stdout,
    );
    assert.equal((result.stdout.match(/approve:/g) ?? []).length, 1);

    const after = readCard(dir, stackRun, taskId);
    assert.deepEqual(after, before, "--board must not touch the card");
  });

  void it("keeps the phase-1 block for a session card outside awaiting_spec", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const taskId = board.createTask({
      teamId: mainTeamId(board),
      title: "plain session",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    board.close();

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`\\[backlog\\].*${taskId} plain session`));
    assert.doesNotMatch(result.stdout, /flow=|stack=|stack_run=|spec:|approve:/);
  });

  void it("keeps the session awaiting_spec block and approve without stack fields", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const taskId = board.createTask({
      teamId: mainTeamId(board),
      title: "session pause",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    const claim = board.claim(taskId, "lead");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, "run/1");
    board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.rework(taskId, "lead", "check the spec");
    board.awaitSpec(taskId, "human");
    board.close();

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /awaiting spec:/);
    assert.ok(
      result.stdout.includes(
        `approve: deus --board-task spec-ready --board-id ${taskId}`,
      ),
    );
    assert.doesNotMatch(result.stdout, /flow=\S|stack=\S|stack_run=\S|^\s+spec:/m);
  });

  void it("warns stack: missing when stack_run is set without a card", () => {
    const dir = tempDir();
    const { taskId } = createAttachedStackTask(dir, "awaiting_spec");

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /stack: missing/);
    assert.match(result.stderr, /warning: stack: missing card\.json/);
    assert.ok(result.stdout.includes(`approve: deus --board-task spec-ready --board-id ${taskId}`));
  });

  void it("warns stack: invalid without failing on a broken card", () => {
    const dir = tempDir();
    const { taskId, stackRun } = createAttachedStackTask(dir, "awaiting_spec");
    initCard(dir, { taskId, stackRun, flow: "stack", attempt: 1 });
    const file = cardFile(dir, stackRun, taskId);
    fs.writeFileSync(file, "{not json", "utf-8");

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /stack: invalid/);
    assert.match(result.stderr, /warning: stack: invalid card\.json/);
    assert.equal(fs.readFileSync(file, "utf-8"), "{not json");
  });

  void it("--board is read-only: no migration, no events, no .deus", () => {
    const emptyDir = tempDir();
    const empty = cli(["--board", "--cwd", emptyDir]);
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stdout, "board: not created yet\n");
    assert.ok(!fs.existsSync(path.join(emptyDir, ".deus")), ".deus must not be created");

    const dir = tempDir();
    const { taskId, stackRun } = seedStackSpec(dir);
    const versionBefore = schemaVersion(dir);
    const eventsBefore = countEvents(dir);
    const cardBefore = fs.readFileSync(cardFile(dir, stackRun, taskId));

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);

    assert.equal(schemaVersion(dir), versionBefore);
    assert.equal(countEvents(dir), eventsBefore);
    assert.deepEqual(fs.readFileSync(cardFile(dir, stackRun, taskId)), cardBefore);
    assert.ok(
      !fs.existsSync(cardLockPath(dir, stackRun, taskId)),
      "--board must not create card.lock",
    );
  });

  void it("--board reads a v6 board without migrating or showing stack fields", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    board.createTask({
      teamId: mainTeamId(board),
      title: "legacy v6",
      goal: "g",
      actor: "lead",
    });
    board.close();
    downgradeToV6(dir);

    const result = cli(["--board", "--cwd", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes(`legacy v6`), result.stdout);
    assert.doesNotMatch(result.stdout, /flow=\S|stack=\S|stack_run=\S|^\s+spec:/m);
    assert.equal(schemaVersion(dir), 6);
  });

  void it("builds the graph for a stack card on v7 without flow or stack_run", () => {
    const dir = tempDir();
    const { taskId, stackRun } = seedStackSpec(dir);

    const text = cli(["--board-graph", "--cwd", dir]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, new RegExp(`${taskId} .*stack awaiting_spec`));

    const json = cli(["--board-graph", "--json", "--cwd", dir]);
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as BoardGraph;
    assert.ok(!("flow" in parsed));
    assert.ok(!("stack_run" in parsed));
    assert.equal(parsed.teams[0].nodes.find((node) => node.id === taskId)?.status, "awaiting_spec");
    assert.equal(taskRow(dir, taskId).stackRun, stackRun);
  });
});

void describe("stack spec-ready", () => {
  void it("confirms the SPEC, records human approval and moves the board to backlog", () => {
    const dir = tempDir();
    const { taskId, stackRun, cardDir } = seedStackSpec(dir);
    const before = readCard(dir, stackRun, taskId);
    assert.ok(before);
    assert.strictEqual(before.card.phase, "discover");
    const attemptBefore = taskRow(dir, taskId).attempt;

    const result = specReadyCli(dir, taskId);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`task: ${taskId} status: backlog`));

    const row = taskRow(dir, taskId);
    assert.equal(row.status, "backlog");
    assert.equal(row.attempt, attemptBefore, "attempt must not change");

    const specText = fs.readFileSync(path.join(cardDir, "SPEC.md"), "utf-8");
    assert.match(specText, /Status: confirmed/);
    assert.ok(specText.endsWith("Body stays.\n"));

    const after = readCard(dir, stackRun, taskId);
    assert.ok(after);
    assert.equal(after.card.phase, "planning");
    assert.equal(after.card.status, "running");
    assert.equal(after.card.approval?.mode, "human");
    assert.equal(after.card.approval?.hash, sha256(specText));
    assert.equal(after.card.spec?.hash, after.card.approval?.hash);
    assert.equal(after.card.usage.length, 0, "no session or spend may appear");

    const event = lastEventPayload(dir, taskId);
    assert.equal(event.eventType, "task/spec-ready");
    assert.equal(event.specHash, after.card.approval?.hash);
    assert.equal(event.approvalMode, "human");
  });

  void it("is idempotent when an approval already exists but the board is still awaiting_spec", () => {
    const dir = tempDir();
    const { taskId, stackRun, cardDir } = seedStackSpec(dir);
    const snapshot = readCard(dir, stackRun, taskId);
    assert.ok(snapshot);
    const approved = approveSpec(snapshot, cardDir, "human");
    const cardBytes = fs.readFileSync(cardFile(dir, stackRun, taskId));

    const result = specReadyCli(dir, taskId);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(taskRow(dir, taskId).status, "backlog");

    const after = readCard(dir, stackRun, taskId);
    assert.ok(after);
    assert.deepEqual(after.card.approval, approved.card.approval, "approval is not duplicated");
    assert.deepEqual(
      fs.readFileSync(cardFile(dir, stackRun, taskId)),
      cardBytes,
      "an existing approval is a pure hash check, not a rewrite",
    );
    assert.equal(
      taskEventTypes(dir, taskId).filter((type) => type === "task/spec-ready").length,
      1,
    );
  });

  void it("is a true no-op when the board is already backlog and the checkpoint matches", () => {
    const dir = tempDir();
    const { taskId, stackRun } = seedStackSpec(dir);
    assert.equal(specReadyCli(dir, taskId).code, 0);
    const cardBytes = fs.readFileSync(cardFile(dir, stackRun, taskId));
    const eventsBefore = countEvents(dir);

    const again = specReadyCli(dir, taskId);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, new RegExp(`task: ${taskId} status: backlog`));
    assert.equal(taskRow(dir, taskId).status, "backlog");
    assert.deepEqual(fs.readFileSync(cardFile(dir, stackRun, taskId)), cardBytes);
    assert.equal(countEvents(dir), eventsBefore, "no card, board or event write");
  });

  void it("rejects forbidden board statuses before writing the card", () => {
    for (const status of ["blocked", "running", "review", "done", "cancelled"] as const) {
      const dir = tempDir();
      const { taskId, stackRun } = seedStackSpec(dir, status);
      const cardBytes = fs.readFileSync(cardFile(dir, stackRun, taskId));

      const result = specReadyCli(dir, taskId);
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /error: invalid_transition/);
      assert.equal(taskRow(dir, taskId).status, status);
      assert.deepEqual(fs.readFileSync(cardFile(dir, stackRun, taskId)), cardBytes);
    }
  });

  void it("rejects a cancelled card before writing", () => {
    const dir = tempDir();
    const { taskId, stackRun, cardDir } = seedStackSpec(dir);
    const snapshot = readCard(dir, stackRun, taskId);
    assert.ok(snapshot);
    writeCard(
      dir,
      { ...snapshot.card, status: "cancelled" },
      { expectFileHash: snapshot.fileHash },
    );
    const cardBytes = fs.readFileSync(cardFile(dir, stackRun, taskId));

    assert.ok(fs.existsSync(path.join(cardDir, "SPEC.md")), "SPEC still exists");
    const result = specReadyCli(dir, taskId);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /cancelled card cannot approve a SPEC/);
    assert.equal(taskRow(dir, taskId).status, "awaiting_spec");
    assert.deepEqual(fs.readFileSync(cardFile(dir, stackRun, taskId)), cardBytes);
  });

  void it("requires a valid approved planning checkpoint in the backlog no-op branch", () => {
    const dir = tempDir();
    const { taskId, stackRun, cardDir } = seedStackSpec(dir, "backlog");
    const cardBytes = fs.readFileSync(cardFile(dir, stackRun, taskId));

    const result = specReadyCli(dir, taskId);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /error: invalid_transition/);
    assert.equal(taskRow(dir, taskId).status, "backlog");
    assert.deepEqual(fs.readFileSync(cardFile(dir, stackRun, taskId)), cardBytes);

    // An approved planning card whose SPEC bytes changed is also rejected.
    const snapshot = readCard(dir, stackRun, taskId);
    assert.ok(snapshot);
    const approved = approveSpec(snapshot, cardDir, "human");
    assert.ok(approved.card.approval);
    fs.appendFileSync(path.join(cardDir, "SPEC.md"), "\nlate edit\n");
    const approvedBytes = fs.readFileSync(cardFile(dir, stackRun, taskId));

    const mismatch = specReadyCli(dir, taskId);
    assert.equal(mismatch.code, 1, mismatch.stderr);
    assert.match(mismatch.stderr, /changed after approval/);
    assert.equal(taskRow(dir, taskId).status, "backlog");
    assert.deepEqual(fs.readFileSync(cardFile(dir, stackRun, taskId)), approvedBytes);
    assert.ok(readCard(dir, stackRun, taskId)?.card.approval, "approval is preserved");
  });

  void it("rejects SPEC bytes changed after approval but keeps the approval", () => {
    const dir = tempDir();
    const { taskId, stackRun, cardDir } = seedStackSpec(dir);
    const snapshot = readCard(dir, stackRun, taskId);
    assert.ok(snapshot);
    const approved = approveSpec(snapshot, cardDir, "human");
    fs.appendFileSync(path.join(cardDir, "SPEC.md"), "\nlate edit\n");
    const cardBytes = fs.readFileSync(cardFile(dir, stackRun, taskId));

    const result = specReadyCli(dir, taskId);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /changed after approval/);
    assert.equal(taskRow(dir, taskId).status, "awaiting_spec");
    assert.deepEqual(fs.readFileSync(cardFile(dir, stackRun, taskId)), cardBytes);
    assert.deepEqual(readCard(dir, stackRun, taskId)?.card.approval, approved.card.approval);
  });

  void it("rejects a missing or empty SPEC without touching the board", () => {
    const missingDir = tempDir();
    const missing = seedStackSpec(missingDir, "awaiting_spec", null);
    const missingBytes = fs.readFileSync(cardFile(missingDir, missing.stackRun, missing.taskId));
    const missingResult = specReadyCli(missingDir, missing.taskId);
    assert.equal(missingResult.code, 1, missingResult.stderr);
    assert.match(missingResult.stderr, /cannot read/);
    assert.equal(taskRow(missingDir, missing.taskId).status, "awaiting_spec");
    assert.deepEqual(
      fs.readFileSync(cardFile(missingDir, missing.stackRun, missing.taskId)),
      missingBytes,
    );

    const emptyDir = tempDir();
    const empty = seedStackSpec(emptyDir, "awaiting_spec", "   \n\n");
    const emptyResult = specReadyCli(emptyDir, empty.taskId);
    assert.equal(emptyResult.code, 1, emptyResult.stderr);
    assert.match(emptyResult.stderr, /SPEC\.md is empty/);
    assert.equal(taskRow(emptyDir, empty.taskId).status, "awaiting_spec");
  });

  void it("rejects a broken card or a card from another task without losing board state", () => {
    const brokenDir = tempDir();
    const broken = seedStackSpec(brokenDir);
    const brokenFile = cardFile(brokenDir, broken.stackRun, broken.taskId);
    fs.writeFileSync(brokenFile, "{not json", "utf-8");
    const brokenResult = specReadyCli(brokenDir, broken.taskId);
    assert.equal(brokenResult.code, 1, brokenResult.stderr);
    assert.match(brokenResult.stderr, /not valid JSON/);
    assert.equal(taskRow(brokenDir, broken.taskId).status, "awaiting_spec");
    assert.equal(fs.readFileSync(brokenFile, "utf-8"), "{not json");

    const foreignDir = tempDir();
    const first = seedStackSpec(foreignDir);
    const second = createAttachedStackTask(foreignDir, "awaiting_spec");
    initCard(foreignDir, {
      taskId: second.taskId,
      stackRun: second.stackRun,
      flow: "stack",
      attempt: 1,
    });
    fs.copyFileSync(
      cardFile(foreignDir, second.stackRun, second.taskId),
      cardFile(foreignDir, first.stackRun, first.taskId),
    );
    const foreignResult = specReadyCli(foreignDir, first.taskId);
    assert.equal(foreignResult.code, 1, foreignResult.stderr);
    assert.match(foreignResult.stderr, /belongs to task/);
    assert.equal(taskRow(foreignDir, first.taskId).status, "awaiting_spec");
  });

  void it("rejects a card whose flow does not match the board", () => {
    const dir = tempDir();
    const { taskId, stackRun } = seedStackSpec(dir);
    const snapshot = readCard(dir, stackRun, taskId);
    assert.ok(snapshot);
    writeCard(
      dir,
      { ...snapshot.card, flow: "stack_strict" },
      { expectFileHash: snapshot.fileHash },
    );

    const result = specReadyCli(dir, taskId);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /does not match board flow/);
    assert.equal(taskRow(dir, taskId).status, "awaiting_spec");
  });

  void it("keeps the phase-1 status-only behavior for a session card", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const task = board.createTask({
      teamId: mainTeamId(board),
      title: "session card",
      goal: "g",
      actor: "lead",
    }).boardTaskId;
    const claim = board.claim(task, "lead");
    assert.ok(claim);
    board.start(task, claim.claimToken, "run/1");
    board.submit(task, claim.claimToken, { status: "passed" }, { summary: "ok" });
    board.rework(task, "lead", "check the spec");
    board.awaitSpec(task, "human");
    const attemptBefore = board.getTask(task)?.attempt;
    board.close();

    const result = specReadyCli(dir, task);
    assert.equal(result.code, 0, result.stderr);
    const row = taskRow(dir, task);
    assert.equal(row.status, "backlog");
    assert.equal(row.stackRun, undefined);
    assert.equal(row.attempt, attemptBefore);
    assert.ok(!fs.existsSync(path.join(dir, ".deus", "runs")), "no card is created");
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
});
