import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import Database from "better-sqlite3";

import { BoardError, openBoard, type Board, type CreateTaskInput } from "../../v2/board.ts";
import { SCHEMA_VERSION } from "../../v2/store.ts";

const tempDirs: string[] = [];
const boards: Board[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-board-"));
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

function newTask(board: Board, overrides: Partial<CreateTaskInput> = {}) {
  return board.createTask({
    teamId: mainTeamId(board),
    title: "a task",
    goal: "do the thing",
    actor: "main",
    ...overrides,
  });
}

function complete(board: Board, taskId: string, actor = "main"): void {
  const claim = board.claim(taskId, actor);
  assert.ok(claim, "expected to claim the task");
  board.start(taskId, claim.claimToken, `run-test/${taskId}`);
  board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "ok" });
  board.accept(taskId, actor);
}

function isBoardError(code: string) {
  return (error: unknown) => error instanceof BoardError && error.code === code;
}

const TASK_COLUMNS = [
  "board_task_id",
  "team_id",
  "title",
  "goal",
  "done_when",
  "assignee",
  "workspace",
  "model",
  "status",
  "priority",
  "depends_on_json",
  "execution_ref",
  "result_summary",
  "blocked_reason",
  "artifacts_json",
  "verification_json",
  "created_by",
  "claim_token",
  "lease_until",
  "attempt",
  "created_at",
  "updated_at",
  "claimed_at",
  "finished_at",
  "last_event_id",
].join(", ");

/** Turns a real v6 database into the v5 shape: same rows, CHECK without `awaiting_spec`. */
function downgradeToV5(dir: string): void {
  const db = new Database(path.join(dir, ".deus", "board.db"));
  db.exec(`
    CREATE TABLE board_tasks_v5 (
        board_task_id   TEXT PRIMARY KEY,
        team_id         TEXT NOT NULL,
        title           TEXT NOT NULL,
        goal            TEXT NOT NULL,
        done_when       TEXT NOT NULL DEFAULT '',
        assignee        TEXT,
        workspace       TEXT,
        model           TEXT,
        status          TEXT NOT NULL CHECK(status IN (
            'backlog', 'claimed', 'running', 'review', 'done', 'blocked', 'cancelled'
        )),
        priority        INTEGER NOT NULL DEFAULT 0,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        execution_ref   TEXT,
        result_summary  TEXT,
        blocked_reason  TEXT,
        artifacts_json  TEXT NOT NULL DEFAULT '[]',
        verification_json TEXT,
        created_by      TEXT NOT NULL,
        claim_token     TEXT,
        lease_until     TEXT,
        attempt         INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        claimed_at      TEXT,
        finished_at     TEXT,
        last_event_id   TEXT
    );
    INSERT INTO board_tasks_v5 (${TASK_COLUMNS})
      SELECT ${TASK_COLUMNS} FROM board_tasks;
    DROP TABLE board_tasks;
    ALTER TABLE board_tasks_v5 RENAME TO board_tasks;
    CREATE INDEX idx_board_tasks_team_status
        ON board_tasks(team_id, status, priority DESC, created_at);
    CREATE INDEX idx_board_tasks_assignee
        ON board_tasks(assignee, status);
    CREATE UNIQUE INDEX idx_board_tasks_execution
        ON board_tasks(execution_ref) WHERE execution_ref IS NOT NULL;
    CREATE INDEX idx_board_tasks_lease
        ON board_tasks(status, lease_until);
  `);
  db.pragma("user_version = 5");
  db.close();
}

/** Turns a real v7 database into the v6 shape: same rows, no `flow`/`stack_run`. */
function downgradeToV6(dir: string): void {
  const db = new Database(path.join(dir, ".deus", "board.db"));
  db.exec(`
    CREATE TABLE board_tasks_v6 (
        board_task_id   TEXT PRIMARY KEY,
        team_id         TEXT NOT NULL,
        title           TEXT NOT NULL,
        goal            TEXT NOT NULL,
        done_when       TEXT NOT NULL DEFAULT '',
        assignee        TEXT,
        workspace       TEXT,
        model           TEXT,
        status          TEXT NOT NULL CHECK(status IN (
            'backlog', 'claimed', 'running', 'review', 'done', 'blocked', 'cancelled',
            'awaiting_spec'
        )),
        priority        INTEGER NOT NULL DEFAULT 0,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        execution_ref   TEXT,
        result_summary  TEXT,
        blocked_reason  TEXT,
        artifacts_json  TEXT NOT NULL DEFAULT '[]',
        verification_json TEXT,
        created_by      TEXT NOT NULL,
        claim_token     TEXT,
        lease_until     TEXT,
        attempt         INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        claimed_at      TEXT,
        finished_at     TEXT,
        last_event_id   TEXT
    );
    INSERT INTO board_tasks_v6 (${TASK_COLUMNS})
      SELECT ${TASK_COLUMNS} FROM board_tasks;
    DROP TABLE board_tasks;
    ALTER TABLE board_tasks_v6 RENAME TO board_tasks;
    CREATE INDEX idx_board_tasks_team_status
        ON board_tasks(team_id, status, priority DESC, created_at);
    CREATE INDEX idx_board_tasks_assignee
        ON board_tasks(assignee, status);
    CREATE UNIQUE INDEX idx_board_tasks_execution
        ON board_tasks(execution_ref) WHERE execution_ref IS NOT NULL;
    CREATE INDEX idx_board_tasks_lease
        ON board_tasks(status, lease_until);
  `);
  db.pragma("user_version = 6");
  db.close();
}

/** Turns a real v7 database into the v4 shape: no `model`, no `awaiting_spec`, no v7 columns. */
function downgradeToV4(dir: string): void {
  const db = new Database(path.join(dir, ".deus", "board.db"));
  db.exec(`
    CREATE TABLE board_tasks_v4 (
        board_task_id   TEXT PRIMARY KEY,
        team_id         TEXT NOT NULL,
        title           TEXT NOT NULL,
        goal            TEXT NOT NULL,
        done_when       TEXT NOT NULL DEFAULT '',
        assignee        TEXT,
        workspace       TEXT,
        status          TEXT NOT NULL CHECK(status IN (
            'backlog', 'claimed', 'running', 'review', 'done', 'blocked', 'cancelled'
        )),
        priority        INTEGER NOT NULL DEFAULT 0,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        execution_ref   TEXT,
        result_summary  TEXT,
        blocked_reason  TEXT,
        artifacts_json  TEXT NOT NULL DEFAULT '[]',
        verification_json TEXT,
        created_by      TEXT NOT NULL,
        claim_token     TEXT,
        lease_until     TEXT,
        attempt         INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        claimed_at      TEXT,
        finished_at     TEXT,
        last_event_id   TEXT
    );
    INSERT INTO board_tasks_v4 (
        board_task_id, team_id, title, goal, done_when, assignee, workspace,
        status, priority, depends_on_json, execution_ref, result_summary,
        blocked_reason, artifacts_json, verification_json, created_by, claim_token,
        lease_until, attempt, created_at, updated_at, claimed_at, finished_at,
        last_event_id
    )
    SELECT
        board_task_id, team_id, title, goal, done_when, assignee, workspace,
        status, priority, depends_on_json, execution_ref, result_summary,
        blocked_reason, artifacts_json, verification_json, created_by, claim_token,
        lease_until, attempt, created_at, updated_at, claimed_at, finished_at,
        last_event_id
      FROM board_tasks;
    DROP TABLE board_tasks;
    ALTER TABLE board_tasks_v4 RENAME TO board_tasks;
    CREATE INDEX idx_board_tasks_team_status
        ON board_tasks(team_id, status, priority DESC, created_at);
    CREATE INDEX idx_board_tasks_assignee
        ON board_tasks(assignee, status);
    CREATE UNIQUE INDEX idx_board_tasks_execution
        ON board_tasks(execution_ref) WHERE execution_ref IS NOT NULL;
    CREATE INDEX idx_board_tasks_lease
        ON board_tasks(status, lease_until);
  `);
  db.pragma("user_version = 4");
  db.close();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

void describe("board", () => {
  void it("creates tasks in backlog under the auto main team", () => {
    const board = newBoard();
    const task = newTask(board, { title: "write the report" });

    assert.equal(task.status, "backlog");
    assert.equal(task.attempt, 1);
    assert.equal(task.title, "write the report");
    assert.equal(board.listTeams().filter((team) => team.name === "main").length, 1);
  });

  void it("stores a per-task model and leaves it undefined by default", () => {
    const board = newBoard();
    const plain = newTask(board);
    const modelled = newTask(board, { model: "opencode-go/hy4-flash-free#high" });

    assert.equal(plain.model, undefined);
    assert.equal(board.getTask(plain.boardTaskId)?.model, undefined);
    assert.equal(
      board.getTask(modelled.boardTaskId)?.model,
      "opencode-go/hy4-flash-free#high",
    );
  });

  void it("rejects an invalid per-task model before writing the task", () => {
    const board = newBoard();
    const before = board.list().length;
    assert.throws(
      () => newTask(board, { model: "not-a-model" }),
      isBoardError("invalid_input"),
    );
    assert.equal(board.list().length, before);
  });

  void it("migrates a v4 board through v6 to v7 with a nullable model column", () => {
    const dir = tempDir();
    const first = newBoard(dir);
    const old = newTask(first);
    first.close();

    downgradeToV4(dir);

    const migrated = newBoard(dir);
    assert.equal(migrated.getTask(old.boardTaskId)?.model, undefined);
    assert.equal(migrated.getTask(old.boardTaskId)?.flow, "session");
    assert.equal(migrated.getTask(old.boardTaskId)?.stackRun, undefined);
    const fresh = newTask(migrated, { model: "opencode-go/deepseek-v4.1-flash#low" });
    assert.equal(
      migrated.getTask(fresh.boardTaskId)?.model,
      "opencode-go/deepseek-v4.1-flash#low",
    );

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const version = check.pragma("user_version", { simple: true }) as number;
    const migratedModel = check
      .prepare(`SELECT model FROM board_tasks WHERE board_task_id = ?`)
      .get(old.boardTaskId) as { model: string | null };
    const columns = (check.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{ name: string }>)
      .map((column) => column.name);
    check.close();
    assert.equal(version, SCHEMA_VERSION);
    assert.equal(version, 7);
    assert.equal(migratedModel.model, null);
    assert.ok(columns.includes("flow"));
    assert.ok(columns.includes("stack_run"));
  });

  void it("claims through CAS: only the first claim wins", () => {
    const board = newBoard();
    const task = newTask(board);

    const first = board.claim(task.boardTaskId, "main");
    const second = board.claim(task.boardTaskId, "other");

    assert.ok(first);
    assert.equal(second, null);
    assert.equal(board.getTask(task.boardTaskId)?.status, "claimed");
  });

  void it("keeps CAS correct across two connections", () => {
    const dir = tempDir();
    const a = newBoard(dir);
    const b = newBoard(dir);
    const task = newTask(a);

    const first = a.claim(task.boardTaskId, "main");
    const second = b.claim(task.boardTaskId, "main");

    assert.ok(first);
    assert.equal(second, null);
  });

  void it("refuses to claim until dependencies are done", () => {
    const board = newBoard();
    const dependency = newTask(board);
    const task = newTask(board, { dependsOn: [dependency.boardTaskId] });

    assert.throws(
      () => board.claim(task.boardTaskId, "main"),
      isBoardError("dependency_not_done"),
    );

    complete(board, dependency.boardTaskId);
    assert.ok(board.claim(task.boardTaskId, "main"));
  });

  void it("forbids running to done and any claim of a running task", () => {
    const board = newBoard();
    const task = newTask(board);
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-test/${task.boardTaskId}`);

    assert.throws(
      () => board.accept(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
    // A running task is not claimable at all: not a lost race, an invalid state.
    assert.throws(
      () => board.claim(task.boardTaskId, "other"),
      isBoardError("invalid_transition"),
    );
  });

  void it("requires a passing verification to accept", () => {
    const board = newBoard();
    const task = newTask(board);
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-test/${task.boardTaskId}`);
    board.submit(task.boardTaskId, claim.claimToken, { status: "failed" }, { summary: "bad" });

    assert.throws(
      () => board.accept(task.boardTaskId, "main"),
      isBoardError("verification_required"),
    );
  });

  void it("reclaims an expired lease with a fresh token", async () => {
    const board = newBoard();
    const task = newTask(board);

    const first = board.claim(task.boardTaskId, "first", 1_000);
    assert.ok(first);
    await sleep(1_100);

    const second = board.claim(task.boardTaskId, "second");
    assert.ok(second);
    assert.notEqual(second.claimToken, first.claimToken);
    assert.equal(board.getTask(task.boardTaskId)?.attempt, 2);

    assert.throws(
      () => board.start(task.boardTaskId, first.claimToken, "run/x"),
      isBoardError("not_owner"),
    );
  });

  void it("C8/D1: stack retry keeps attempt and stack_run; session retry bumps", () => {
    const board = newBoard();

    const session = newTask(board);
    const sessionClaim = board.claim(session.boardTaskId, "main");
    assert.ok(sessionClaim);
    board.start(session.boardTaskId, sessionClaim.claimToken, "run-d1/session");
    board.block(session.boardTaskId, "main", "stopped");
    board.retry(session.boardTaskId, "main");
    assert.equal(board.getTask(session.boardTaskId)?.attempt, 2);

    const stack = newTask(board, { flow: "stack" });
    const stackClaim = board.claim(stack.boardTaskId, "main");
    assert.ok(stackClaim);
    board.start(stack.boardTaskId, stackClaim.claimToken, "run-d1/stack");
    board.attachStackRun(stack.boardTaskId, "run-d1stack", stackClaim.claimToken);
    board.block(stack.boardTaskId, "main", "stopped");
    board.retry(stack.boardTaskId, "main");
    assert.equal(board.getTask(stack.boardTaskId)?.attempt, 1);
    assert.equal(board.getTask(stack.boardTaskId)?.stackRun, "run-d1stack");

    // Rework is a real new attempt for both flows.
    const reworked = newTask(board, { flow: "stack" });
    const reworkClaim = board.claim(reworked.boardTaskId, "main");
    assert.ok(reworkClaim);
    board.start(reworked.boardTaskId, reworkClaim.claimToken, "run-d1/rework");
    board.attachStackRun(reworked.boardTaskId, "run-d1rework", reworkClaim.claimToken);
    board.submit(reworked.boardTaskId, reworkClaim.claimToken, { status: "passed" }, { summary: "ok" });
    board.rework(reworked.boardTaskId, "main");
    assert.equal(board.getTask(reworked.boardTaskId)?.attempt, 2);
    assert.equal(board.getTask(reworked.boardTaskId)?.stackRun, "run-d1rework");
  });

  void it("rejects a foreign claim token", () => {
    const board = newBoard();
    const task = newTask(board);
    board.claim(task.boardTaskId, "main");

    assert.throws(
      () => board.start(task.boardTaskId, "other:deadbeef", "run/x"),
      isBoardError("not_owner"),
    );
  });

  void it("keeps terminal tasks immutable", () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);

    assert.throws(
      () => board.cancel(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.block(task.boardTaskId, "main", "why"),
      isBoardError("invalid_transition"),
    );
  });

  void it("writes one event per transition", () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);

    assert.deepEqual(
      board.events({ taskId: task.boardTaskId }).map((event) => event.type),
      ["task/created", "task/claimed", "task/started", "task/submitted", "task/accepted"],
    );
  });

  void it("changes neither state nor events when a transition is rejected", () => {
    const board = newBoard();
    const task = newTask(board);
    const eventsBefore = board.events({ taskId: task.boardTaskId }).length;

    assert.throws(() => board.block(task.boardTaskId, "main", "   "));

    assert.equal(board.getTask(task.boardTaskId)?.status, "backlog");
    assert.equal(board.events({ taskId: task.boardTaskId }).length, eventsBefore);
  });

  void it("is idempotent across reopen", () => {
    const dir = tempDir();
    const first = openBoard(dir);
    const task = first.createTask({
      teamId: mainTeamId(first),
      title: "survives",
      goal: "g",
      actor: "main",
    });
    first.close();

    const second = openBoard(dir);
    boards.push(second);
    assert.equal(second.getTask(task.boardTaskId)?.title, "survives");
  });

  void it("rejects a duplicate execution reference", () => {
    const board = newBoard();
    const first = newTask(board);
    const second = newTask(board);

    const firstClaim = board.claim(first.boardTaskId, "main");
    const secondClaim = board.claim(second.boardTaskId, "main");
    assert.ok(firstClaim);
    assert.ok(secondClaim);
    board.start(first.boardTaskId, firstClaim.claimToken, "run/same");

    assert.throws(
      () => board.start(second.boardTaskId, secondClaim.claimToken, "run/same"),
      isBoardError("execution_taken"),
    );
  });

  void it("prunes terminal tasks", async () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);
    await sleep(5); // the cutoff is strict, so the row must be strictly older

    const pruned = board.prune({ taskDays: 0, eventDays: 90 });

    assert.ok(pruned.tasks >= 1);
    assert.equal(board.getTask(task.boardTaskId), undefined);
  });

  void it("keeps a task that a live task still depends on", async () => {
    const board = newBoard();
    const dependency = newTask(board);
    complete(board, dependency.boardTaskId);
    newTask(board, { dependsOn: [dependency.boardTaskId] });
    await sleep(5);

    const pruned = board.prune({ taskDays: 0, eventDays: 90 });

    assert.equal(pruned.tasks, 0);
    assert.ok(board.getTask(dependency.boardTaskId));
  });

  void it("replaces the assignee when a lease is reclaimed", async () => {
    const board = newBoard();
    const task = newTask(board);

    board.claim(task.boardTaskId, "alice", 1_000);
    await sleep(1_100);
    board.claim(task.boardTaskId, "bob");

    assert.equal(board.getTask(task.boardTaskId)?.assignee, "bob");
  });

  void it("requires the owner token to block or cancel a live task", () => {
    const board = newBoard();
    const task = newTask(board);
    const claim = board.claim(task.boardTaskId, "alice");
    assert.ok(claim);

    assert.throws(
      () => board.block(task.boardTaskId, "mallory", "mine now"),
      isBoardError("not_owner"),
    );
    assert.throws(
      () => board.cancel(task.boardTaskId, "mallory"),
      isBoardError("not_owner"),
    );

    board.cancel(task.boardTaskId, "alice", claim.claimToken);
    assert.equal(board.getTask(task.boardTaskId)?.status, "cancelled");
  });

  void it("rejects a duplicate team name", () => {
    const board = newBoard();

    assert.throws(
      () => board.createTeam({ name: "main", goal: "g", leadAgent: "main" }),
      isBoardError("team_exists"),
    );
  });

  void it("rejects creating tasks on a closed team", () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);

    const team = board.getTeamByName("main");
    assert.ok(team);
    board.closeTeam(team.teamId, "main");

    assert.throws(
      () =>
        board.createTask({
          teamId: team.teamId,
          title: "late",
          goal: "g",
          actor: "main",
        }),
      isBoardError("team_closed"),
    );
  });

  void it("parks a backlog task in awaiting_spec without a claim or attempt bump", () => {
    const board = newBoard();
    const task = newTask(board);

    board.awaitSpec(task.boardTaskId, "human", { reason: "need a spec" });

    const parked = board.getTask(task.boardTaskId);
    assert.equal(parked?.status, "awaiting_spec");
    assert.equal(parked?.attempt, task.attempt);
    assert.equal(parked?.executionRef, undefined);
    assert.equal(parked?.leaseUntil, undefined);
    assert.equal(parked?.claimedAt, undefined);
    assert.deepEqual(
      board.list({ status: "awaiting_spec" }).map((item) => item.boardTaskId),
      [task.boardTaskId],
    );

    const events = board.events({ taskId: task.boardTaskId });
    assert.equal(events[events.length - 1].type, "task/awaiting-spec");
    assert.deepEqual(events[events.length - 1].payload, {
      previousStatus: "backlog",
      reason: "need a spec",
    });
  });

  void it("rejects await-spec from every non-backlog status and on repeat", () => {
    const board = newBoard();
    const make = () => newTask(board);

    const claimed = make();
    const claim = board.claim(claimed.boardTaskId, "main");
    assert.ok(claim);

    const running = make();
    const runningClaim = board.claim(running.boardTaskId, "main");
    assert.ok(runningClaim);
    board.start(running.boardTaskId, runningClaim.claimToken, `run-await/${running.boardTaskId}`);

    const review = make();
    const reviewClaim = board.claim(review.boardTaskId, "main");
    assert.ok(reviewClaim);
    board.start(review.boardTaskId, reviewClaim.claimToken, `run-await/${review.boardTaskId}`);
    board.submit(review.boardTaskId, reviewClaim.claimToken, { status: "passed" }, { summary: "ok" });

    const blocked = make();
    board.block(blocked.boardTaskId, "main", "stuck");

    const done = make();
    complete(board, done.boardTaskId);

    const cancelled = make();
    board.cancel(cancelled.boardTaskId, "main");

    const repeat = make();
    board.awaitSpec(repeat.boardTaskId, "main");

    for (const task of [claimed, running, review, blocked, done, cancelled, repeat]) {
      const before = board.getTask(task.boardTaskId)?.status;
      assert.throws(
        () => board.awaitSpec(task.boardTaskId, "main"),
        isBoardError("invalid_transition"),
        `await-spec should be rejected from ${before}`,
      );
      assert.equal(board.getTask(task.boardTaskId)?.status, before);
    }
  });

  void it("markSpecReady returns to backlog, keeping attempt and evidence", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    boards.push(board);
    const task = newTask(board);
    board.awaitSpec(task.boardTaskId, "human");

    // Simulate leftovers from a crash mid-transition: claim/lease/execution
    // plus a non-default attempt, summary and artifacts that must survive.
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(
      `UPDATE board_tasks
          SET attempt = 5, claim_token = 'stale:token', lease_until = ?,
              execution_ref = 'run/stale', result_summary = 'keep me',
              artifacts_json = '["artifact.log"]'
        WHERE board_task_id = ?`,
    ).run(new Date(Date.now() + 60_000).toISOString(), task.boardTaskId);
    const wakesBefore = (db.prepare(`SELECT COUNT(*) AS n FROM wake_events`).get() as { n: number }).n;
    db.close();

    board.markSpecReady(task.boardTaskId, "human");

    const ready = board.getTask(task.boardTaskId);
    assert.equal(ready?.status, "backlog");
    assert.equal(ready?.attempt, 5);
    assert.equal(ready?.executionRef, undefined);
    assert.equal(ready?.leaseUntil, undefined);
    assert.equal(ready?.resultSummary, "keep me");
    assert.deepEqual(ready?.artifacts, ["artifact.log"]);

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const row = check
      .prepare(`SELECT claim_token, execution_ref FROM board_tasks WHERE board_task_id = ?`)
      .get(task.boardTaskId) as { claim_token: string | null; execution_ref: string | null };
    const wakesAfter = (check.prepare(`SELECT COUNT(*) AS n FROM wake_events`).get() as { n: number }).n;
    check.close();
    assert.equal(row.claim_token, null);
    assert.equal(row.execution_ref, null);
    assert.equal(wakesAfter, wakesBefore, "spec-ready must not enqueue a wake");

    const events = board.events({ taskId: task.boardTaskId });
    assert.equal(events[events.length - 1].type, "task/spec-ready");
    assert.deepEqual(events[events.length - 1].payload, {
      previousStatus: "awaiting_spec",
    });
  });

  void it("rejects spec-ready outside awaiting_spec", () => {
    const board = newBoard();
    const task = newTask(board);

    assert.throws(
      () => board.markSpecReady(task.boardTaskId, "human"),
      isBoardError("invalid_transition"),
    );
    assert.equal(board.getTask(task.boardTaskId)?.status, "backlog");
  });

  void it("cancels an awaiting_spec task", () => {
    const board = newBoard();
    const task = newTask(board);
    board.awaitSpec(task.boardTaskId, "human");

    board.cancel(task.boardTaskId, "human");

    assert.equal(board.getTask(task.boardTaskId)?.status, "cancelled");
  });

  void it("forbids claim/start/submit/accept/rework/retry/block from awaiting_spec", () => {
    const board = newBoard();
    const task = newTask(board);
    board.awaitSpec(task.boardTaskId, "human");
    const token = "main:deadbeef";

    assert.throws(
      () => board.claim(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.start(task.boardTaskId, token, "run/x"),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.submit(task.boardTaskId, token, { status: "passed" }, { summary: "ok" }),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.accept(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.rework(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.retry(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.block(task.boardTaskId, "main", "why"),
      isBoardError("invalid_transition"),
    );
    assert.equal(board.getTask(task.boardTaskId)?.status, "awaiting_spec");
  });

  void it("keeps cancelled tasks immutable", () => {
    const board = newBoard();
    const task = newTask(board);
    board.cancel(task.boardTaskId, "main");

    assert.throws(
      () => board.accept(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
    assert.throws(
      () => board.rework(task.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
  });

  void it("records a message event without changing the status", () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);
    const before = board.events({ taskId: task.boardTaskId }).length;

    board.addMessage(task.boardTaskId, "main", "please review");

    const events = board.events({ taskId: task.boardTaskId });
    assert.equal(board.getTask(task.boardTaskId)?.status, "done");
    assert.equal(events.length, before + 1);
    assert.equal(events[events.length - 1].type, "task/message");
    assert.deepEqual(events[events.length - 1].payload, { text: "please review" });

    assert.throws(
      () => board.addMessage(task.boardTaskId, "main", "   "),
      isBoardError("invalid_transition"),
    );
  });

  void it("records a human message in any status without changing it", () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);
    const before = board.events({ taskId: task.boardTaskId }).length;

    board.addHumanMessage(task.boardTaskId, "me", "please fix the failing test");

    const events = board.events({ taskId: task.boardTaskId });
    assert.equal(board.getTask(task.boardTaskId)?.status, "done");
    assert.equal(events.length, before + 1);
    assert.equal(events[events.length - 1].type, "task/human-message");
    assert.equal(events[events.length - 1].actor, "me");
    assert.deepEqual(events[events.length - 1].payload, {
      text: "please fix the failing test",
    });
    // The runner's task/message stays a separate type.
    board.addMessage(task.boardTaskId, "runner", "gate failed: tests are red");
    const types = board
      .events({ taskId: task.boardTaskId })
      .map((event) => event.type)
      .filter((type) => type === "task/human-message" || type === "task/message");
    assert.deepEqual(types, ["task/human-message", "task/message"]);

    board.addHumanMessage(task.boardTaskId, "main", "second note");
    assert.deepEqual(
      board.humanMessages(task.boardTaskId).map((event) => event.payload),
      [{ text: "second note" }, { text: "please fix the failing test" }],
    );
    assert.deepEqual(
      board.humanMessages(task.boardTaskId, 1).map((event) => event.payload),
      [{ text: "second note" }],
    );

    assert.throws(
      () => board.addHumanMessage(task.boardTaskId, "me", "   "),
      isBoardError("invalid_input"),
    );
    assert.throws(
      () => board.addHumanMessage("bt-ghost", "me", "hello"),
      isBoardError("not_found"),
    );
  });

  void it("rejects a skipped verification on accept", () => {
    const board = newBoard();
    const task = newTask(board);
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-test/${task.boardTaskId}`);
    board.submit(task.boardTaskId, claim.claimToken, { status: "skipped" }, { summary: "x" });

    assert.throws(
      () => board.accept(task.boardTaskId, "main"),
      isBoardError("verification_required"),
    );
  });

  void it("rolls back status and event when a write fails inside the transaction", () => {
    const board = newBoard();
    const first = newTask(board);
    const second = newTask(board);
    const firstClaim = board.claim(first.boardTaskId, "main");
    const secondClaim = board.claim(second.boardTaskId, "main");
    assert.ok(firstClaim);
    assert.ok(secondClaim);
    board.start(first.boardTaskId, firstClaim.claimToken, "run/same");

    const statusBefore = board.getTask(second.boardTaskId)?.status;
    const eventsBefore = board.events({ taskId: second.boardTaskId }).length;

    assert.throws(
      () => board.start(second.boardTaskId, secondClaim.claimToken, "run/same"),
      isBoardError("execution_taken"),
    );

    assert.equal(board.getTask(second.boardTaskId)?.status, statusBefore);
    assert.equal(board.events({ taskId: second.boardTaskId }).length, eventsBefore);
  });

  void it("keeps events append-only across transitions", () => {
    const board = newBoard();
    const task = newTask(board);

    const before = board.events({ taskId: task.boardTaskId });
    board.block(task.boardTaskId, "main", "later");
    const after = board.events({ taskId: task.boardTaskId });

    assert.deepEqual(after.slice(0, before.length), before);
    assert.equal(after.length, before.length + 1);
  });

  void it("allows a comment on a task of a closed team", () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);
    const team = board.getTeamByName("main");
    assert.ok(team);
    board.closeTeam(team.teamId, "main");

    board.addMessage(task.boardTaskId, "main", "after the team was closed");

    const events = board.events({ taskId: task.boardTaskId });
    assert.equal(events[events.length - 1].type, "task/message");
  });

  void it("supports newest-first event ordering", () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);

    const ascending = board.events({ taskId: task.boardTaskId });
    const descending = board.events({ taskId: task.boardTaskId, order: "desc" });

    assert.equal(descending[0].type, ascending[ascending.length - 1].type);
  });

  void it("limits list results", () => {
    const board = newBoard();
    newTask(board);
    newTask(board);

    assert.equal(board.list({ limit: 1 }).length, 1);
  });

  void it("does not create a board in readonly mode", () => {
    const dir = tempDir();

    assert.throws(() => openBoard(dir, { readonly: true }), isBoardError("not_found"));
    assert.equal(fs.existsSync(path.join(dir, ".deus", "board.db")), false);
  });

  void it("lets exactly one of two processes win the claim", async () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board);
    board.close();

    const moduleUrl = new URL("../../v2/board.ts", import.meta.url).href;
    const script = `
      import(${JSON.stringify(moduleUrl)}).then((module) => {
        const board = module.openBoard(process.env.DEUS_DIR);
        const claim = board.claim(process.env.DEUS_TASK, process.env.DEUS_ACTOR);
        console.log(claim ? "WON" : "LOST");
        board.close();
      }).catch((error) => {
        console.error(error);
        process.exit(1);
      });
    `;

    const run = (actor: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "-e", script], {
          env: {
            ...process.env,
            DEUS_DIR: dir,
            DEUS_TASK: task.boardTaskId,
            DEUS_ACTOR: actor,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (err += chunk));
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(err || `worker exited with ${code}`));
        });
      });

    const results = await Promise.all([run("p1"), run("p2")]);

    assert.equal(results.filter((result) => result === "WON").length, 1);
    assert.equal(results.filter((result) => result === "LOST").length, 1);
  });

  void it("lets the team lead unstick a running task without a token", () => {
    const board = newBoard();
    const task = newTask(board);
    const claim = board.claim(task.boardTaskId, "alice");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-test/${task.boardTaskId}`);

    // The executor died and its token is gone; the lead can still recover.
    board.block(task.boardTaskId, "main", "executor died");
    assert.equal(board.getTask(task.boardTaskId)?.status, "blocked");

    board.retry(task.boardTaskId, "main");
    assert.equal(board.getTask(task.boardTaskId)?.status, "backlog");
  });

  void it("reseeds an active main after the previous main is closed", () => {
    const dir = tempDir();
    const first = openBoard(dir);
    const task = first.createTask({
      teamId: mainTeamId(first),
      title: "close me",
      goal: "g",
      actor: "main",
    });
    complete(first, task.boardTaskId);
    const main = first.getTeamByName("main");
    assert.ok(main);
    first.closeTeam(main.teamId, "main");
    first.close();

    const second = openBoard(dir);
    boards.push(second);
    const activeMain = second
      .listTeams()
      .filter((team) => team.name === "main" && team.status === "active");

    assert.equal(activeMain.length, 1);
  });

  void it("rolls back an applied update when the event insert fails", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board);
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.exec(
      `CREATE TRIGGER fail_events BEFORE INSERT ON board_events
       BEGIN SELECT RAISE(ABORT, 'boom'); END;`,
    );

    const eventsBefore = board.events({ taskId: task.boardTaskId }).length;
    try {
      assert.throws(() => board.block(task.boardTaskId, "main", "x"), /boom/);
    } finally {
      db.exec("DROP TRIGGER fail_events");
      db.close();
    }

    assert.equal(board.getTask(task.boardTaskId)?.status, "backlog");
    assert.equal(board.events({ taskId: task.boardTaskId }).length, eventsBefore);
  });

  void it("prunes events of removed tasks", async () => {
    const board = newBoard();
    const task = newTask(board);
    complete(board, task.boardTaskId);
    await sleep(5);

    const pruned = board.prune({ taskDays: 0, eventDays: 0 });

    assert.ok(pruned.tasks >= 1);
    assert.ok(pruned.events >= 1);
    assert.equal(board.events({ taskId: task.boardTaskId }).length, 0);
  });

  void it("clamps a negative list limit to zero", () => {
    const board = newBoard();
    newTask(board);

    assert.equal(board.list({ limit: -5 }).length, 0);
  });

  void it("reads an existing board in readonly mode", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board);
    board.close();

    const readonly = openBoard(dir, { readonly: true });
    boards.push(readonly);

    assert.equal(readonly.getTask(task.boardTaskId)?.title, task.title);
  });

  void it("migrates a v5 board to v7 preserving rows, indexes and events", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const dependency = newTask(board, { title: "dependency" });
    complete(board, dependency.boardTaskId);
    const modelled = newTask(board, {
      title: "modelled",
      model: "opencode-go/deepseek-v4.1-flash#low",
      dependsOn: [dependency.boardTaskId],
    });
    const running = newTask(board, { title: "running" });
    const claim = board.claim(running.boardTaskId, "main");
    assert.ok(claim);
    board.start(running.boardTaskId, claim.claimToken, `run-test/${running.boardTaskId}`);
    const eventsBefore = board.events().length;
    board.close();

    downgradeToV5(dir);

    const v5 = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(v5.pragma("user_version", { simple: true }), 5);
    v5.close();

    const migrated = newBoard(dir);
    assert.equal(SCHEMA_VERSION, 7);

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), 7);

    const columns = (check.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(columns.includes("model"));
    assert.ok(columns.includes("flow"));
    assert.ok(columns.includes("stack_run"));

    const indexes = (check.prepare(`PRAGMA index_list(board_tasks)`).all() as Array<{ name: string }>)
      .map((index) => index.name);
    assert.ok(indexes.includes("idx_board_tasks_team_status"));
    assert.ok(indexes.includes("idx_board_tasks_assignee"));
    assert.ok(indexes.includes("idx_board_tasks_execution"));
    assert.ok(indexes.includes("idx_board_tasks_lease"));
    assert.ok(indexes.includes("idx_board_tasks_stack_run"));

    const rows = check
      .prepare(`SELECT board_task_id, status, model, execution_ref, flow, stack_run FROM board_tasks`)
      .all() as Array<{
      board_task_id: string;
      status: string;
      model: string | null;
      execution_ref: string | null;
      flow: string;
      stack_run: string | null;
    }>;
    assert.equal(rows.length, 3);
    const byId = new Map(rows.map((row) => [row.board_task_id, row]));
    assert.equal(byId.get(dependency.boardTaskId)?.status, "done");
    assert.equal(byId.get(modelled.boardTaskId)?.status, "backlog");
    assert.equal(byId.get(modelled.boardTaskId)?.model, "opencode-go/deepseek-v4.1-flash#low");
    assert.equal(byId.get(running.boardTaskId)?.status, "running");
    assert.equal(byId.get(running.boardTaskId)?.execution_ref, `run-test/${running.boardTaskId}`);
    for (const row of rows) {
      assert.equal(row.flow, "session");
      assert.equal(row.stack_run, null);
    }

    const eventsAfter = (
      check.prepare(`SELECT COUNT(*) AS count FROM board_events`).get() as { count: number }
    ).count;
    assert.equal(eventsAfter, eventsBefore);
    check.close();

    assert.equal(migrated.getTask(dependency.boardTaskId)?.status, "done");
    assert.equal(
      migrated.getTask(modelled.boardTaskId)?.model,
      "opencode-go/deepseek-v4.1-flash#low",
    );
    assert.equal(migrated.getTask(modelled.boardTaskId)?.flow, "session");
  });

  void it("migrates a v6 board to v7 preserving rows, model, attempt, refs, events and indexes", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const dependency = newTask(board, { title: "dependency" });
    complete(board, dependency.boardTaskId);
    const modelled = newTask(board, {
      title: "modelled",
      model: "opencode-go/deepseek-v4.1-flash#low",
      dependsOn: [dependency.boardTaskId],
    });
    const running = newTask(board, { title: "running" });
    const claim = board.claim(running.boardTaskId, "main");
    assert.ok(claim);
    board.start(running.boardTaskId, claim.claimToken, `run-test/${running.boardTaskId}`);
    const eventsBefore = board.events().length;
    const attemptsBefore = board.list().map((task) => [task.boardTaskId, task.attempt]);
    board.close();

    downgradeToV6(dir);
    const v6 = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(v6.pragma("user_version", { simple: true }), 6);
    v6.close();

    const migrated = newBoard(dir);
    assert.equal(SCHEMA_VERSION, 7);

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), 7);

    const columns = (check.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(columns.includes("flow"));
    assert.ok(columns.includes("stack_run"));
    assert.ok(!columns.includes("spec_hash"));
    assert.ok(!columns.includes("phase"));
    assert.ok(!columns.includes("stack_status"));

    const indexes = (check.prepare(`PRAGMA index_list(board_tasks)`).all() as Array<{ name: string }>)
      .map((index) => index.name);
    for (const name of [
      "idx_board_tasks_team_status",
      "idx_board_tasks_assignee",
      "idx_board_tasks_execution",
      "idx_board_tasks_lease",
      "idx_board_tasks_stack_run",
    ]) {
      assert.ok(indexes.includes(name), `missing index ${name}`);
    }

    const rows = check
      .prepare(
        `SELECT board_task_id, status, model, attempt, execution_ref, flow, stack_run
           FROM board_tasks`,
      )
      .all() as Array<{
      board_task_id: string;
      status: string;
      model: string | null;
      attempt: number;
      execution_ref: string | null;
      flow: string;
      stack_run: string | null;
    }>;
    assert.equal(rows.length, 3);
    const byId = new Map(rows.map((row) => [row.board_task_id, row]));
    assert.equal(byId.get(dependency.boardTaskId)?.status, "done");
    assert.equal(byId.get(modelled.boardTaskId)?.status, "backlog");
    assert.equal(byId.get(modelled.boardTaskId)?.model, "opencode-go/deepseek-v4.1-flash#low");
    assert.equal(byId.get(running.boardTaskId)?.status, "running");
    assert.equal(byId.get(running.boardTaskId)?.execution_ref, `run-test/${running.boardTaskId}`);
    for (const row of rows) {
      assert.equal(row.flow, "session");
      assert.equal(row.stack_run, null);
      const expectedAttempt = attemptsBefore.find(([id]) => id === row.board_task_id)?.[1];
      assert.equal(row.attempt, expectedAttempt);
    }

    const eventsAfter = (
      check.prepare(`SELECT COUNT(*) AS count FROM board_events`).get() as { count: number }
    ).count;
    assert.equal(eventsAfter, eventsBefore);
    check.close();

    const writable = new Database(path.join(dir, ".deus", "board.db"));
    const now = new Date().toISOString();
    const teamId = mainTeamId(migrated);
    assert.throws(
      () =>
        writable
          .prepare(
            `INSERT INTO board_tasks
               (board_task_id, team_id, title, goal, status, flow, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("task-bogus-flow", teamId, "bogus", "x", "backlog", "bogus", "main", now, now),
      /CHECK constraint failed/,
    );
    writable
      .prepare(
        `INSERT INTO board_tasks
           (board_task_id, team_id, title, goal, status, flow, stack_run, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("task-null-stack", teamId, "nullable", "x", "backlog", "stack_strict", null, "main", now, now);
    writable.close();

    assert.equal(migrated.getTask(modelled.boardTaskId)?.model, "opencode-go/deepseek-v4.1-flash#low");
    assert.equal(migrated.getTask(modelled.boardTaskId)?.flow, "session");
    assert.equal(migrated.getTask(modelled.boardTaskId)?.stackRun, undefined);
  });

  void it("does not rebuild a fresh v7 table during migration", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const teamId = mainTeamId(board);
    board.close();

    // Recreate the in-migration state of a fresh database: version still 0
    // while `SCHEMA` already created v7 columns. A rebuild here would reset the
    // sentinel row to session/NULL.
    const raw = new Database(path.join(dir, ".deus", "board.db"));
    const now = new Date().toISOString();
    raw
      .prepare(
        `INSERT INTO board_tasks
           (board_task_id, team_id, title, goal, status, flow, stack_run, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("task-sentinel", teamId, "sentinel", "x", "backlog", "stack", "run-sentinel", "main", now, now);
    raw.pragma("user_version = 0");
    raw.close();

    const reopened = newBoard(dir);
    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const row = check
      .prepare(`SELECT flow, stack_run FROM board_tasks WHERE board_task_id = 'task-sentinel'`)
      .get() as { flow: string; stack_run: string | null };
    const columns = (check.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{ name: string }>)
      .map((column) => column.name);
    const version = check.pragma("user_version", { simple: true });
    check.close();
    assert.equal(version, 7);
    assert.ok(columns.includes("flow"));
    assert.ok(columns.includes("stack_run"));
    assert.equal(row.flow, "stack");
    assert.equal(row.stack_run, "run-sentinel");
    assert.equal(reopened.getTask("task-sentinel")?.flow, "stack");
    assert.equal(reopened.getTask("task-sentinel")?.stackRun, "run-sentinel");
  });

  void it("reopening a v7 board keeps the version and data unchanged", () => {
    const dir = tempDir();
    const first = newBoard(dir);
    const task = newTask(first, { model: "opencode-go/deepseek-v4.1-flash#low" });
    first.close();

    const second = newBoard(dir);
    const snapshot = second.list().map((item) => `${item.boardTaskId}:${item.status}:${item.model}`);
    second.close();

    const third = newBoard(dir);
    assert.deepEqual(
      third.list().map((item) => `${item.boardTaskId}:${item.status}:${item.model}`),
      snapshot,
    );
    assert.equal(third.getTask(task.boardTaskId)?.model, "opencode-go/deepseek-v4.1-flash#low");
    assert.equal(third.getTask(task.boardTaskId)?.flow, "session");

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), 7);
    check.close();
  });

  void it("v6 CHECK accepts awaiting_spec and rejects an unknown status", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const teamId = mainTeamId(board);
    board.close();

    const db = new Database(path.join(dir, ".deus", "board.db"));
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO board_tasks
         (board_task_id, team_id, title, goal, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("task-awaiting", teamId, "pending spec", "wait", "awaiting_spec", "main", now, now);
    assert.throws(
      () => insert.run("task-bogus", teamId, "bogus", "x", "bogus", "main", now, now),
      /CHECK constraint failed/,
    );
    db.close();
  });

  void it("opens a v5 board readonly without migrating it", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board, { model: "opencode-go/deepseek-v4.1-flash#low" });
    board.close();

    downgradeToV5(dir);
    const before = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const eventsBefore = (
      before.prepare(`SELECT COUNT(*) AS count FROM board_events`).get() as { count: number }
    ).count;
    before.close();

    const readonly = openBoard(dir, { readonly: true });
    assert.equal(readonly.getTask(task.boardTaskId)?.title, task.title);
    readonly.close();

    const after = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(after.pragma("user_version", { simple: true }), 5);
    const sql = (
      after.prepare(`SELECT sql FROM sqlite_master WHERE name = 'board_tasks'`).get() as {
        sql: string;
      }
    ).sql;
    assert.ok(!sql.includes("awaiting_spec"));
    const eventsAfter = (
      after.prepare(`SELECT COUNT(*) AS count FROM board_events`).get() as { count: number }
    ).count;
    assert.equal(eventsAfter, eventsBefore);
    after.close();
  });

  void it("opens a v6 board readonly without migrating and reads flow as session", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board, { model: "opencode-go/deepseek-v4.1-flash#low" });
    board.close();

    downgradeToV6(dir);
    const before = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const eventsBefore = (
      before.prepare(`SELECT COUNT(*) AS count FROM board_events`).get() as { count: number }
    ).count;
    before.close();

    const readonly = openBoard(dir, { readonly: true });
    const read = readonly.getTask(task.boardTaskId);
    assert.equal(read?.title, task.title);
    assert.equal(read?.flow, "session");
    assert.equal(read?.stackRun, undefined);
    readonly.close();

    const after = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(after.pragma("user_version", { simple: true }), 6);
    const columns = (after.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(!columns.includes("flow"));
    assert.ok(!columns.includes("stack_run"));
    const eventsAfter = (
      after.prepare(`SELECT COUNT(*) AS count FROM board_events`).get() as { count: number }
    ).count;
    assert.equal(eventsAfter, eventsBefore);
    after.close();
  });

  void it("rejects a newer schema version without migrating", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board);
    board.close();

    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.pragma("user_version = 8");
    raw.close();

    assert.throws(() => openBoard(dir), /newer than this build/);

    const after = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(after.pragma("user_version", { simple: true }), 8);
    const row = after
      .prepare(`SELECT title FROM board_tasks WHERE board_task_id = ?`)
      .get(task.boardTaskId) as { title: string };
    assert.equal(row.title, task.title);
    after.close();
  });

  void it("defaults flow to session, accepts stack flows and rejects an invalid one", () => {
    const board = newBoard();
    const plain = newTask(board);
    const stack = newTask(board, { flow: "stack" });
    const strict = newTask(board, { flow: "stack_strict" });

    assert.equal(plain.flow, "session");
    assert.equal(plain.stackRun, undefined);
    assert.equal(stack.flow, "stack");
    assert.equal(strict.flow, "stack_strict");
    assert.equal(board.getTask(stack.boardTaskId)?.flow, "stack");
    assert.equal(board.getTask(strict.boardTaskId)?.flow, "stack_strict");

    assert.throws(
      () => newTask(board, { flow: "bogus" as never }),
      isBoardError("invalid_input"),
    );
  });

  void it("attaches a stack run only to a running stack-flow task and stays idempotent", () => {
    const board = newBoard();
    const backlog = newTask(board, { flow: "stack" });
    assert.throws(
      () => board.attachStackRun(backlog.boardTaskId, "run-backlog1"),
      isBoardError("invalid_transition"),
    );

    const session = newTask(board);
    const sessionClaim = board.claim(session.boardTaskId, "main");
    assert.ok(sessionClaim);
    board.start(session.boardTaskId, sessionClaim.claimToken, `run-exec/${session.boardTaskId}`);
    assert.throws(
      () => board.attachStackRun(session.boardTaskId, "run-session1"),
      isBoardError("invalid_transition"),
    );

    const task = newTask(board, { flow: "stack" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);

    assert.throws(
      () => board.attachStackRun(task.boardTaskId, "not-a-run"),
      isBoardError("invalid_input"),
    );

    board.attachStackRun(task.boardTaskId, "run-alpha1", claim.claimToken);
    const attached = board.getTask(task.boardTaskId);
    assert.equal(attached?.status, "running");
    assert.equal(attached?.stackRun, "run-alpha1");

    const countAttached = () =>
      board
        .events({ taskId: task.boardTaskId, limit: 1000 })
        .filter((event) => event.type === "task/stack-attached").length;
    assert.equal(countAttached(), 1);

    board.attachStackRun(task.boardTaskId, "run-alpha1", claim.claimToken);
    assert.equal(board.getTask(task.boardTaskId)?.stackRun, "run-alpha1");
    assert.equal(countAttached(), 1, "same stack run must not add a second event");

    assert.throws(
      () => board.attachStackRun(task.boardTaskId, "run-beta2", claim.claimToken),
      isBoardError("invalid_transition"),
    );
    assert.equal(board.getTask(task.boardTaskId)?.stackRun, "run-alpha1");
  });

  void it("detaches a stack run on backlog/blocked only and keeps the flow", () => {
    const board = newBoard();
    const task = newTask(board, { flow: "stack" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);
    board.attachStackRun(task.boardTaskId, "run-detach1", claim.claimToken);

    assert.throws(
      () => board.detachStackRun(task.boardTaskId, "main", "too early"),
      isBoardError("invalid_transition"),
    );

    board.block(task.boardTaskId, "main", "stuck");
    board.detachStackRun(task.boardTaskId, "main", "old run is evidence");

    const detached = board.getTask(task.boardTaskId);
    assert.equal(detached?.status, "blocked");
    assert.equal(detached?.flow, "stack");
    assert.equal(detached?.stackRun, undefined);
    const events = board.events({ taskId: task.boardTaskId });
    assert.equal(events[events.length - 1].type, "task/stack-detached");
  });

  void it("changes flow only on a pristine backlog task", () => {
    const board = newBoard();
    const task = newTask(board);
    const countChanged = () =>
      board
        .events({ taskId: task.boardTaskId, limit: 1000 })
        .filter((event) => event.type === "task/flow-changed").length;

    board.setFlow(task.boardTaskId, "stack");
    assert.equal(board.getTask(task.boardTaskId)?.flow, "stack");
    assert.equal(countChanged(), 1);
    const changed = board.events({ taskId: task.boardTaskId, limit: 1000 }).find(
      (event) => event.type === "task/flow-changed",
    );
    assert.deepEqual(changed?.payload, { previousFlow: "session", flow: "stack" });

    board.setFlow(task.boardTaskId, "stack");
    assert.equal(countChanged(), 1, "same flow is a no-op without a second event");

    assert.throws(
      () => board.setFlow(task.boardTaskId, "bogus" as never),
      isBoardError("invalid_input"),
    );

    const running = newTask(board, { flow: "stack" });
    const claim = board.claim(running.boardTaskId, "main");
    assert.ok(claim);
    board.start(running.boardTaskId, claim.claimToken, `run-exec/${running.boardTaskId}`);
    assert.throws(
      () => board.setFlow(running.boardTaskId, "session"),
      isBoardError("invalid_transition"),
    );

    // Blocked with an attached run is rejected; after retry+detach the task is
    // back in backlog with stack_run=NULL, so changing flow is allowed again.
    board.attachStackRun(running.boardTaskId, "run-flow1", claim.claimToken);
    board.block(running.boardTaskId, "main", "stuck");
    assert.throws(
      () => board.setFlow(running.boardTaskId, "session"),
      isBoardError("invalid_transition"),
    );
    board.retry(running.boardTaskId, "main");
    assert.throws(
      () => board.setFlow(running.boardTaskId, "session"),
      isBoardError("invalid_transition"),
      "a backlog task with stack_run is still not pristine",
    );
    board.detachStackRun(running.boardTaskId, "main", "detach before flow change");
    board.setFlow(running.boardTaskId, "session");
    assert.equal(board.getTask(running.boardTaskId)?.flow, "session");
  });

  void it("parks a running stack-flow task in awaiting_spec only for its owner and run", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board, { flow: "stack" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);
    board.attachStackRun(task.boardTaskId, "run-await1", claim.claimToken);

    assert.throws(
      () => board.awaitSpec(task.boardTaskId, "worker", { stackRun: "run-await1" }),
      isBoardError("not_owner"),
    );
    assert.throws(
      () => board.awaitSpec(task.boardTaskId, "main", { stackRun: "run-other1" }),
      isBoardError("invalid_transition"),
    );
    assert.equal(board.getTask(task.boardTaskId)?.status, "running");

    board.awaitSpec(task.boardTaskId, "main", {
      reason: "questions",
      claimToken: claim.claimToken,
      stackRun: "run-await1",
    });

    const parked = board.getTask(task.boardTaskId);
    assert.equal(parked?.status, "awaiting_spec");
    assert.equal(parked?.attempt, task.attempt);
    assert.equal(parked?.leaseUntil, undefined);
    assert.equal(parked?.executionRef, undefined);
    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const raw = check
      .prepare(`SELECT claim_token FROM board_tasks WHERE board_task_id = ?`)
      .get(task.boardTaskId) as { claim_token: string | null };
    check.close();
    assert.equal(raw.claim_token, null);
    const events = board.events({ taskId: task.boardTaskId, limit: 1000 });
    const waiting = events.filter((event) => event.type === "task/awaiting-spec");
    assert.equal(waiting.length, 1);
    assert.equal((waiting[0].payload as { previousStatus?: string }).previousStatus, "running");
  });

  void it("rejects await-spec while claimed and for a running session-flow task", () => {
    const board = newBoard();
    const claimed = newTask(board, { flow: "stack" });
    assert.ok(board.claim(claimed.boardTaskId, "main"));
    assert.throws(
      () => board.awaitSpec(claimed.boardTaskId, "main", { stackRun: "run-claimed1" }),
      isBoardError("invalid_transition"),
    );

    const session = newTask(board);
    const sessionClaim = board.claim(session.boardTaskId, "main");
    assert.ok(sessionClaim);
    board.start(session.boardTaskId, sessionClaim.claimToken, `run-exec/${session.boardTaskId}`);
    assert.throws(
      () => board.awaitSpec(session.boardTaskId, "main"),
      isBoardError("invalid_transition"),
    );
  });

  void it("marks spec ready only with the matching stack run and audits hash/mode", () => {
    const board = newBoard();
    const task = newTask(board, { flow: "stack_strict" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);
    board.attachStackRun(task.boardTaskId, "run-spec1", claim.claimToken);
    board.awaitSpec(task.boardTaskId, "main", {
      claimToken: claim.claimToken,
      stackRun: "run-spec1",
    });

    assert.throws(
      () => board.markSpecReady(task.boardTaskId, "human", { stackRun: "run-other1" }),
      isBoardError("invalid_transition"),
    );
    assert.equal(board.getTask(task.boardTaskId)?.status, "awaiting_spec");

    board.markSpecReady(task.boardTaskId, "human", {
      stackRun: "run-spec1",
      specHash: "abc123",
      approvalMode: "human",
    });

    const ready = board.getTask(task.boardTaskId);
    assert.equal(ready?.status, "backlog");
    assert.equal(ready?.attempt, task.attempt);
    assert.equal(ready?.stackRun, "run-spec1");
    const events = board.events({ taskId: task.boardTaskId, limit: 1000 });
    const specReady = events.filter((event) => event.type === "task/spec-ready");
    assert.equal(specReady.length, 1);
    assert.deepEqual(specReady[0].payload, {
      previousStatus: "awaiting_spec",
      specHash: "abc123",
      approvalMode: "human",
    });
  });

  void it("resets a stack run from blocked/backlog without bumping the attempt", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board, { flow: "stack" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);
    board.attachStackRun(task.boardTaskId, "run-reset1", claim.claimToken);
    board.block(task.boardTaskId, "main", "stuck");

    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(
      `UPDATE board_tasks
          SET verification_json = '{"status":"failed"}', result_summary = 'leftover',
              execution_ref = 'run/stale-reset', blocked_reason = 'stuck'
        WHERE board_task_id = ?`,
    ).run(task.boardTaskId);
    db.close();

    const before = board.getTask(task.boardTaskId);
    assert.equal(before?.attempt, task.attempt);

    board.resetStack(task.boardTaskId, "human", "restart the run");

    const reset = board.getTask(task.boardTaskId);
    assert.equal(reset?.status, "backlog");
    assert.equal(reset?.stackRun, undefined);
    assert.equal(reset?.flow, "stack");
    assert.equal(reset?.attempt, task.attempt);
    assert.equal(reset?.blockedReason, undefined);
    assert.equal(reset?.verification, undefined);
    assert.equal(reset?.resultSummary, undefined);
    assert.equal(reset?.executionRef, undefined);
    const events = board.events({ taskId: task.boardTaskId, limit: 1000 });
    assert.equal(events[events.length - 1].type, "task/stack-reset");

    // From backlog with a preserved run: only the pointer is cleared.
    const second = newTask(board, { flow: "stack_strict" });
    const secondClaim = board.claim(second.boardTaskId, "main");
    assert.ok(secondClaim);
    board.start(second.boardTaskId, secondClaim.claimToken, `run-exec/${second.boardTaskId}`);
    board.attachStackRun(second.boardTaskId, "run-reset2", secondClaim.claimToken);
    board.block(second.boardTaskId, "main", "stuck again");
    board.retry(second.boardTaskId, "main");
    assert.equal(board.getTask(second.boardTaskId)?.stackRun, "run-reset2");

    board.resetStack(second.boardTaskId, "human", "drop the pointer");
    assert.equal(board.getTask(second.boardTaskId)?.status, "backlog");
    assert.equal(board.getTask(second.boardTaskId)?.stackRun, undefined);
  });

  void it("rejects reset-stack outside backlog/blocked and without a stack run", () => {
    const board = newBoard();
    const session = newTask(board);
    assert.throws(
      () => board.resetStack(session.boardTaskId, "human", "no run"),
      isBoardError("invalid_transition"),
    );

    const task = newTask(board, { flow: "stack" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);
    board.attachStackRun(task.boardTaskId, "run-live1", claim.claimToken);
    assert.throws(
      () => board.resetStack(task.boardTaskId, "human", "still running"),
      isBoardError("invalid_transition"),
    );

    board.awaitSpec(task.boardTaskId, "main", {
      claimToken: claim.claimToken,
      stackRun: "run-live1",
    });
    assert.throws(
      () => board.resetStack(task.boardTaskId, "human", "waiting for spec"),
      isBoardError("invalid_transition"),
    );
  });

  void it("recovers a running stack run in place without bumping the attempt", () => {
    const dir = tempDir();
    const board = newBoard(dir);
    const task = newTask(board, { flow: "stack" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);
    board.attachStackRun(task.boardTaskId, "run-recover1", claim.claimToken);

    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(
      `UPDATE board_tasks
          SET claim_token = 'stale:token', lease_until = ?,
              execution_ref = 'run/stale-recover',
              result_summary = 'leftover', blocked_reason = 'stale',
              artifacts_json = '["old.log"]'
        WHERE board_task_id = ?`,
    ).run(new Date(Date.now() + 60_000).toISOString(), task.boardTaskId);
    db.close();

    board.recoverStack(task.boardTaskId, "main", "missing card");

    const recovered = board.getTask(task.boardTaskId);
    assert.equal(recovered?.status, "backlog");
    assert.equal(recovered?.stackRun, "run-recover1");
    assert.equal(recovered?.attempt, task.attempt);
    assert.deepEqual(recovered?.artifacts, []);
    assert.equal(recovered?.leaseUntil, undefined);
    assert.equal(recovered?.executionRef, undefined);
    assert.equal(recovered?.blockedReason, undefined);
    assert.equal(recovered?.resultSummary, undefined);
    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const raw = check
      .prepare(`SELECT claim_token FROM board_tasks WHERE board_task_id = ?`)
      .get(task.boardTaskId) as { claim_token: string | null };
    check.close();
    assert.equal(raw.claim_token, null);
    const events = board.events({ taskId: task.boardTaskId, limit: 1000 });
    const recoveredEvents = events.filter((event) => event.type === "task/stack-recovered");
    assert.equal(recoveredEvents.length, 1);
    assert.equal(
      (recoveredEvents[0].payload as { stackRun?: string }).stackRun,
      "run-recover1",
    );

    board.recoverStack(task.boardTaskId, "main", "again");
    assert.equal(
      board
        .events({ taskId: task.boardTaskId, limit: 1000 })
        .filter((event) => event.type === "task/stack-recovered").length,
      1,
      "recovering a backlog task with the same run is a silent no-op",
    );
  });

  void it("recovers a blocked stack run keeping the same run and attempt", () => {
    const board = newBoard();
    const task = newTask(board, { flow: "stack_strict" });
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-exec/${task.boardTaskId}`);
    board.attachStackRun(task.boardTaskId, "run-blocked1", claim.claimToken);
    board.block(task.boardTaskId, "main", "missing card");
    const blocked = board.getTask(task.boardTaskId);
    assert.equal(blocked?.status, "blocked");

    board.recoverStack(task.boardTaskId, "main", "missing card");

    const recovered = board.getTask(task.boardTaskId);
    assert.equal(recovered?.status, "backlog");
    assert.equal(recovered?.flow, "stack_strict");
    assert.equal(recovered?.stackRun, "run-blocked1");
    assert.equal(recovered?.attempt, blocked?.attempt);
    assert.equal(recovered?.blockedReason, undefined);
    const events = board.events({ taskId: task.boardTaskId, limit: 1000 });
    assert.equal(events[events.length - 1].type, "task/stack-recovered");
  });

  void it("rejects recover-stack outside running/blocked and for session flow", () => {
    const board = newBoard();
    const session = newTask(board);
    assert.throws(
      () => board.recoverStack(session.boardTaskId, "main", "wrong flow"),
      isBoardError("invalid_transition"),
    );

    const awaiting = newTask(board, { flow: "stack" });
    const awaitingClaim = board.claim(awaiting.boardTaskId, "main");
    assert.ok(awaitingClaim);
    board.start(awaiting.boardTaskId, awaitingClaim.claimToken, `run-exec/${awaiting.boardTaskId}`);
    board.attachStackRun(awaiting.boardTaskId, "run-awaiting2", awaitingClaim.claimToken);
    board.awaitSpec(awaiting.boardTaskId, "main", {
      claimToken: awaitingClaim.claimToken,
      stackRun: "run-awaiting2",
    });
    assert.throws(
      () => board.recoverStack(awaiting.boardTaskId, "main", "not this phase"),
      isBoardError("invalid_transition"),
    );

    const review = newTask(board, { flow: "stack" });
    const reviewClaim = board.claim(review.boardTaskId, "main");
    assert.ok(reviewClaim);
    board.start(review.boardTaskId, reviewClaim.claimToken, `run-exec/${review.boardTaskId}`);
    board.attachStackRun(review.boardTaskId, "run-review1", reviewClaim.claimToken);
    board.submit(review.boardTaskId, reviewClaim.claimToken, { status: "passed" }, { summary: "ok" });
    assert.throws(
      () => board.recoverStack(review.boardTaskId, "main", "in review"),
      isBoardError("invalid_transition"),
    );

    const cancelled = newTask(board, { flow: "stack" });
    const cancelledClaim = board.claim(cancelled.boardTaskId, "main");
    assert.ok(cancelledClaim);
    board.start(cancelled.boardTaskId, cancelledClaim.claimToken, `run-exec/${cancelled.boardTaskId}`);
    board.attachStackRun(cancelled.boardTaskId, "run-cancel1", cancelledClaim.claimToken);
    board.cancel(cancelled.boardTaskId, "main");
    assert.throws(
      () => board.recoverStack(cancelled.boardTaskId, "main", "cancelled"),
      isBoardError("invalid_transition"),
    );

    const done = newTask(board, { flow: "stack" });
    const doneClaim = board.claim(done.boardTaskId, "main");
    assert.ok(doneClaim);
    board.start(done.boardTaskId, doneClaim.claimToken, `run-exec/${done.boardTaskId}`);
    board.attachStackRun(done.boardTaskId, "run-done1", doneClaim.claimToken);
    board.submit(done.boardTaskId, doneClaim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(done.boardTaskId, "main");
    assert.throws(
      () => board.recoverStack(done.boardTaskId, "main", "done"),
      isBoardError("invalid_transition"),
    );
  });

  void it("keeps flow and stack_run through retry, cancel and done", () => {
    const board = newBoard();

    const retried = newTask(board, { flow: "stack" });
    const retriedClaim = board.claim(retried.boardTaskId, "main");
    assert.ok(retriedClaim);
    board.start(retried.boardTaskId, retriedClaim.claimToken, `run-exec/${retried.boardTaskId}`);
    board.attachStackRun(retried.boardTaskId, "run-retry1", retriedClaim.claimToken);
    board.block(retried.boardTaskId, "main", "stuck");
    board.retry(retried.boardTaskId, "main");
    assert.equal(board.getTask(retried.boardTaskId)?.flow, "stack");
    assert.equal(board.getTask(retried.boardTaskId)?.stackRun, "run-retry1");

    const cancelled = newTask(board, { flow: "stack_strict" });
    const cancelledClaim = board.claim(cancelled.boardTaskId, "main");
    assert.ok(cancelledClaim);
    board.start(cancelled.boardTaskId, cancelledClaim.claimToken, `run-exec/${cancelled.boardTaskId}`);
    board.attachStackRun(cancelled.boardTaskId, "run-cancel2", cancelledClaim.claimToken);
    board.cancel(cancelled.boardTaskId, "main");
    assert.equal(board.getTask(cancelled.boardTaskId)?.flow, "stack_strict");
    assert.equal(board.getTask(cancelled.boardTaskId)?.stackRun, "run-cancel2");

    const done = newTask(board, { flow: "stack" });
    const doneClaim = board.claim(done.boardTaskId, "main");
    assert.ok(doneClaim);
    board.start(done.boardTaskId, doneClaim.claimToken, `run-exec/${done.boardTaskId}`);
    board.attachStackRun(done.boardTaskId, "run-done2", doneClaim.claimToken);
    board.submit(done.boardTaskId, doneClaim.claimToken, { status: "passed" }, { summary: "ok" });
    board.accept(done.boardTaskId, "main");
    assert.equal(board.getTask(done.boardTaskId)?.status, "done");
    assert.equal(board.getTask(done.boardTaskId)?.flow, "stack");
    assert.equal(board.getTask(done.boardTaskId)?.stackRun, "run-done2");
  });
});