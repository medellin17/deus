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

  void it("migrates a v4 board with a nullable model column", () => {
    const dir = tempDir();
    const first = newBoard(dir);
    const old = newTask(first);
    first.close();

    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.exec(`ALTER TABLE board_tasks DROP COLUMN model`);
    raw.pragma("user_version = 4");
    raw.close();

    const migrated = newBoard(dir);
    assert.equal(migrated.getTask(old.boardTaskId)?.model, undefined);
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
    check.close();
    assert.equal(version, SCHEMA_VERSION);
    assert.equal(migratedModel.model, null);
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

  void it("migrates a v5 board to v6 preserving rows, indexes and events", () => {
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
    assert.equal(SCHEMA_VERSION, 6);

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), 6);

    const columns = (check.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(columns.includes("model"));
    assert.ok(!columns.includes("flow"));
    assert.ok(!columns.includes("stack_run"));

    const indexes = (check.prepare(`PRAGMA index_list(board_tasks)`).all() as Array<{ name: string }>)
      .map((index) => index.name);
    assert.ok(indexes.includes("idx_board_tasks_team_status"));
    assert.ok(indexes.includes("idx_board_tasks_assignee"));
    assert.ok(indexes.includes("idx_board_tasks_execution"));
    assert.ok(indexes.includes("idx_board_tasks_lease"));

    const rows = check
      .prepare(`SELECT board_task_id, status, model, execution_ref FROM board_tasks`)
      .all() as Array<{
      board_task_id: string;
      status: string;
      model: string | null;
      execution_ref: string | null;
    }>;
    assert.equal(rows.length, 3);
    const byId = new Map(rows.map((row) => [row.board_task_id, row]));
    assert.equal(byId.get(dependency.boardTaskId)?.status, "done");
    assert.equal(byId.get(modelled.boardTaskId)?.status, "backlog");
    assert.equal(byId.get(modelled.boardTaskId)?.model, "opencode-go/deepseek-v4.1-flash#low");
    assert.equal(byId.get(running.boardTaskId)?.status, "running");
    assert.equal(byId.get(running.boardTaskId)?.execution_ref, `run-test/${running.boardTaskId}`);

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
  });

  void it("reopening a v6 board keeps the version and data unchanged", () => {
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

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), 6);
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
});