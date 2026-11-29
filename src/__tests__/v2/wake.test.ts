import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import Database from "better-sqlite3";

import { openBoard, type Board, type CreateTaskInput } from "../../v2/board.ts";
import type { OpenCodeClient } from "../../v2/client.ts";
import { SCHEMA_VERSION } from "../../v2/store.ts";
import {
  openWake,
  openWakeReadonly,
  registerLeadSession,
  runWave,
  WakeClaimLostError,
  type WakeQueue,
} from "../../v2/wake.ts";

const tempDirs: string[] = [];
const boards: Board[] = [];
const queues: WakeQueue[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-wake-"));
  tempDirs.push(dir);
  return dir;
}

function newBoard(dir = tempDir()): { board: Board; dir: string } {
  const board = openBoard(dir);
  boards.push(board);
  return { board, dir };
}

function newWake(dir: string): WakeQueue {
  const queue = openWake(dir);
  queues.push(queue);
  return queue;
}

function mainTeamId(board: Board): string {
  const team = board.getTeamByName("main");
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

/** Drives a task to review and returns its id. */
function submitTask(
  board: Board,
  dir: string,
  executionRef?: string,
  artifacts: string[] = [],
): string {
  const task = newTask(board);
  const claim = board.claim(task.boardTaskId, "main");
  assert.ok(claim);
  board.start(task.boardTaskId, claim.claimToken, executionRef ?? `run-test/${task.boardTaskId}`);
  board.submit(task.boardTaskId, claim.claimToken, { status: "passed" }, {
    summary: "ok",
    artifacts,
  });
  return task.boardTaskId;
}


function writeRun(dir: string, runId: string, stepId: string, sessionID: string): string {
  const runDir = path.join(dir, ".deus", "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "run.json"),
    JSON.stringify({ version: 1, steps: [{ stepId, sessionID, agent: "build" }] }),
    "utf-8",
  );
  return `${runId}/${stepId}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FakeOptions {
  failPrompt?: boolean;
  hangPrompt?: boolean;
  hangPromptOnce?: boolean;
  onPrompt?: () => void;
  /** 1-based `session.get` call that should never answer. */
  hangGetOnCall?: number;
  cost?: number;
  /** Cost per `session.get` call; the last value repeats. */
  costSeq?: number[];
  /** Input tokens per `session.get` call; the last value repeats. */
  tokenSeq?: number[];
  model?: { providerID: string; id: string; variant?: string };
}

function fakeClient(options: FakeOptions = {}) {
  const calls = {
    prompt: [] as string[],
    promptIds: [] as string[],
    promptSessions: [] as string[],
    accepted: 0,
    get: 0,
  };
  const admitted = new Map<
    string,
    { id: string; sessionID: string; type: "user"; delivery: "queue"; payload: { text: string }; time: { created: number } }
  >();
  let cost = options.cost ?? 0.1;
  let model = options.model ?? {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    variant: "high",
  };

  const client = {
    session: {
      get: async () => {
        calls.get++;
        if (options.hangGetOnCall === calls.get) return new Promise<never>(() => undefined);
        const value = options.costSeq
          ? options.costSeq[Math.min(calls.get - 1, options.costSeq.length - 1)]
          : cost;
        const tokenValue = options.tokenSeq
          ? options.tokenSeq[Math.min(calls.get - 1, options.tokenSeq.length - 1)]
          : 0;
        return {
          cost: value,
          model,
          tokens: { input: tokenValue, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        };
      },
      prompt: async (input: { id?: string; text: string; sessionID: string }) => {
        if (options.failPrompt) throw new Error("prompt rejected");
        calls.prompt.push(input.text);
        calls.promptIds.push(input.id ?? "");
        calls.promptSessions.push(input.sessionID);
        if (input.id && admitted.has(input.id)) return admitted.get(input.id)!;

        const inbox = {
          id: input.id ?? `u-${calls.prompt.length}`,
          sessionID: input.sessionID,
          type: "user" as const,
          delivery: "queue" as const,
          payload: { text: input.text },
          time: { created: Date.now() },
        };
        if (input.id) admitted.set(input.id, inbox);
        calls.accepted++;
        options.onPrompt?.();
        if (options.hangPrompt || (options.hangPromptOnce && calls.prompt.length === 1)) {
          return new Promise<never>(() => undefined);
        }
        return inbox;
      },
    },
    message: {
      list: async () => ({ data: [] }),
    },
  } as unknown as OpenCodeClient;

  return {
    client,
    calls,
    setCost: (value: number) => {
      cost = value;
    },
    setModel: (value: { providerID: string; id: string; variant?: string }) => {
      model = value;
    },
  };
}

after(() => {
  for (const queue of queues) {
    try {
      queue.close();
    } catch {
      // already closed
    }
  }
  for (const board of boards) {
    try {
      board.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

void describe("wake outbox", () => {
  void it("is idempotent by dedup key", () => {
    const { dir } = newBoard();
    const queue = newWake(dir);

    const first = queue.enqueue({
      dedupKey: "task/review-ready:bt-1:1",
      teamId: "team-1",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const second = queue.enqueue({
      dedupKey: "task/review-ready:bt-1:1",
      teamId: "team-1",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    assert.equal(first.wakeEventId, second.wakeEventId);
    assert.equal(queue.stats().pending, 1);
  });

  void it("is written by submit in the same transaction as the status change", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const taskId = submitTask(board, dir);

    const queue = newWake(dir);
    const pending = queue.list({ status: "pending" });

    assert.equal(pending.length, 1);
    assert.equal(pending[0].eventType, "task/review-ready");
    assert.equal(pending[0].boardTaskId, taskId);
  });

  void it("sends review-ready to the lead even when the task has a session", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const runDir = path.join(dir, ".deus", "runs", "run-abc123");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run.json"),
      JSON.stringify({
        version: 1,
        steps: [{ stepId: "fix", sessionID: "ses-worker", agent: "build" }],
      }),
      "utf-8",
    );

    submitTask(board, dir, "run-abc123/fix");

    const [event] = newWake(dir).list({ limit: 1 });
    // Review is the lead's job; the worker session is for a rework message.
    assert.equal(event.recipient.sessionID, "ses-lead");
  });

  void it("rolls back both the status and the event when the outbox write fails", () => {
    const { board, dir } = newBoard();
    const task = newTask(board);
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.start(task.boardTaskId, claim.claimToken, `run-test/${task.boardTaskId}`);

    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.exec(
      `CREATE TRIGGER fail_wake BEFORE INSERT ON wake_events
       BEGIN SELECT RAISE(ABORT, 'wake boom'); END;`,
    );

    try {
      assert.throws(
        () =>
          board.submit(task.boardTaskId, claim.claimToken, { status: "passed" }, { summary: "x" }),
        /wake boom/,
      );
    } finally {
      raw.exec("DROP TRIGGER fail_wake");
      raw.close();
    }

    assert.equal(board.getTask(task.boardTaskId)?.status, "running");
    assert.equal(newWake(dir).stats().pending, 0);
  });

  void it("enqueues a block event for the lead", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const task = newTask(board);
    const claim = board.claim(task.boardTaskId, "main");
    assert.ok(claim);
    board.block(task.boardTaskId, "main", "needs a decision", claim.claimToken);

    const events = newWake(dir).list({ limit: 20 });
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, "task/blocked");
    assert.equal(events[0].recipient.sessionID, "ses-lead");
  });

  void it("claims exclusively across two connections", () => {
    const { dir } = newBoard();
    const a = newWake(dir);
    const b = newWake(dir);
    a.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const first = a.claim();
    const second = b.claim();

    assert.ok(first);
    assert.equal(second, null);
  });

  void it("lets another process take over an expired lease", async () => {
    const { dir } = newBoard();
    const a = newWake(dir);
    const b = newWake(dir);
    a.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const first = a.claim({ leaseMs: 1_000 });
    assert.ok(first);
    await sleep(1_100);

    const second = b.claim();
    assert.ok(second);
    assert.notEqual(second.claimToken, first.claimToken);
  });

  void it("rejects a foreign claim token", () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const claim = queue.claim();
    assert.ok(claim);

    assert.throws(() => queue.complete([claim.events[0].wakeEventId], "wake:deadbeef"));
  });

  void it("gives up after repeated failures and keeps the reason", () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    // Backoff is real time; move the retry time forward instead of waiting.
    const raw = new Database(path.join(dir, ".deus", "board.db"));
    try {
      for (let attempt = 1; attempt <= 5; attempt++) {
        raw.prepare(`UPDATE wake_events SET available_at = ? WHERE status = 'pending'`).run(
          new Date(Date.now() - 1_000).toISOString(),
        );

        const claim = queue.claim();
        assert.ok(claim, `attempt ${attempt} should be claimable`);
        queue.fail(
          claim.events.map((event) => event.wakeEventId),
          claim.claimToken,
          "prompt rejected",
        );
      }
    } finally {
      raw.close();
    }

    const [event] = queue.list({ limit: 5 });
    assert.equal(event.status, "failed");
    assert.equal(event.attempts, 5);
    assert.equal(event.outcome, "retries_exhausted");
    assert.equal(event.lastError, "prompt rejected");
  });

  void it("expires an overdue event instead of delivering it late", () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "old",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
      deadlineSeconds: -1,
    });

    assert.equal(queue.claim(), null);
    assert.equal(queue.stats().expired, 1);
  });

  void it("cancels a leftover rework wake from an older build", () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "legacy-rework",
      teamId: "t",
      eventType: "task/rework",
      recipient: { sessionID: "ses-old-worker" },
    });
    assert.equal(queue.stats().pending, 1);

    assert.equal(queue.claim(), null);
    const [event] = queue.list({ limit: 5 });
    assert.equal(event.status, "cancelled");
    assert.equal(event.outcome, "rework is runner-led");
  });

  void it("opens read-only only when the board exists", () => {
    const empty = tempDir();
    assert.equal(openWakeReadonly(empty), undefined);

    const { dir } = newBoard();
    const readonly = openWakeReadonly(dir);
    assert.ok(readonly);
    queues.push(readonly);
    assert.equal(readonly.stats().pending, 0);
  });

  void it("reads legacy v3 wake status without migrating the database", () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "legacy-readonly",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const claim = queue.claim({ coalesceMs: 0 });
    assert.ok(claim);
    queue.complete(claim.events.map((event) => event.wakeEventId), claim.claimToken);
    queue.close();

    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.exec(`DROP TABLE wake_batches`);
    raw.prepare(
      `UPDATE wake_events SET batch_id = NULL, cost_baseline = NULL, cost = NULL
        WHERE wake_event_id = ?`,
    ).run(claim.events[0].wakeEventId);
    raw.pragma("user_version = 3");
    raw.close();

    const readonly = openWakeReadonly(dir);
    assert.ok(readonly);
    queues.push(readonly);
    assert.equal(readonly.stats().unknownCostBatches, 1);
    assert.equal(readonly.list({ limit: 1 })[0].costState, "unknown");
    readonly.close();

    const check = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const version = check.pragma("user_version", { simple: true }) as number;
    const table = check
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wake_batches'`)
      .get();
    check.close();
    assert.equal(version, 3);
    assert.equal(table, undefined);
  });

  void it("adds batch_id when upgrading an intermediate outbox", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".deus"), { recursive: true });
    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.pragma("user_version = 2");
    // Shape of an unreleased build: wake_events exists, batch_id does not.
    raw.exec(`
      CREATE TABLE wake_events (
        wake_event_id TEXT PRIMARY KEY,
        dedup_key TEXT NOT NULL UNIQUE,
        team_id TEXT NOT NULL,
        board_task_id TEXT,
        event_type TEXT NOT NULL,
        recipient_json TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TEXT NOT NULL,
        lease_until TEXT,
        claim_token TEXT,
        deadline_at TEXT NOT NULL,
        cost_baseline REAL,
        cost REAL,
        last_error TEXT,
        outcome TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
    `);
    raw.close();

    const queue = newWake(dir);
    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const columns = (db.prepare(`PRAGMA table_info(wake_events)`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    const version = db.pragma("user_version", { simple: true }) as number;
    db.close();

    assert.ok(columns.includes("batch_id"));
    assert.equal(version, SCHEMA_VERSION);
    assert.equal(queue.stats().pending, 0);
    const batchDb = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const batchTable = batchDb
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wake_batches'`)
      .get();
    batchDb.close();
    assert.ok(batchTable, "wake_batches should exist after migration");
  });

  void it("backfills legacy delivered wakes into known, pending and unknown batches", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".deus"), { recursive: true });
    const file = path.join(dir, ".deus", "board.db");
    const raw = new Database(file);
    raw.pragma("user_version = 3");
    raw.exec(`
      CREATE TABLE wake_events (
        wake_event_id TEXT PRIMARY KEY,
        dedup_key TEXT NOT NULL UNIQUE,
        team_id TEXT NOT NULL,
        board_task_id TEXT,
        event_type TEXT NOT NULL,
        recipient_json TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TEXT NOT NULL,
        lease_until TEXT,
        claim_token TEXT,
        deadline_at TEXT NOT NULL,
        batch_id TEXT,
        cost_baseline REAL,
        tokens_baseline_json TEXT,
        cost REAL,
        last_error TEXT,
        outcome TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
    `);
    const insert = raw.prepare(`
      INSERT INTO wake_events (
        wake_event_id, dedup_key, team_id, event_type, recipient_json, status,
        available_at, deadline_at, batch_id, cost_baseline, cost, created_at, delivered_at
      ) VALUES (?, ?, 't', 'task/review-ready', '{"sessionID":"ses-1"}', ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    insert.run("known", "known", "delivered", now, now, null, 0.1, 0.2, now, now);
    insert.run("pending", "pending", "delivered", now, now, null, 0.1, null, now, now);
    insert.run("unknown", "unknown", "delivered", now, now, null, null, null, now, now);
    insert.run("stale", "stale", "pending", now, now, "stale-batch", null, null, now, null);
    raw.close();

    newWake(dir);
    const db = new Database(file, { readonly: true });
    const batches = db
      .prepare(`SELECT batch_id, prompt_id, cost_state, cost, cost_error FROM wake_batches ORDER BY batch_id`)
      .all() as Array<{
      batch_id: string;
      prompt_id: string;
      cost_state: string;
      cost: number | null;
      cost_error: string | null;
    }>;
    const stale = db.prepare(`SELECT batch_id FROM wake_events WHERE wake_event_id = 'stale'`).get() as {
      batch_id: string | null;
    };
    const version = db.pragma("user_version", { simple: true }) as number;
    db.close();

    assert.equal(version, SCHEMA_VERSION);
    assert.deepEqual(
      batches.map(({ batch_id, cost_state, cost }) => ({ batch_id, cost_state, cost })),
      [
        { batch_id: "known", cost_state: "known", cost: 0.2 },
        { batch_id: "pending", cost_state: "pending", cost: null },
        { batch_id: "unknown", cost_state: "unknown", cost: null },
      ],
    );
    assert.ok(batches.every((batch) => batch.prompt_id.startsWith("msg_legacy_")));
    assert.ok(batches.find((batch) => batch.batch_id === "unknown")?.cost_error);
    assert.equal(stale.batch_id, null);

    const count = () => {
      const again = new Database(file, { readonly: true });
      const value = (
        again.prepare(`SELECT COUNT(*) AS total FROM wake_batches`).get() as { total: number }
      ).total;
      again.close();
      return value;
    };
    assert.equal(count(), 3);
    newWake(dir);
    assert.equal(count(), 3, "migration must be idempotent");
  });

  void it("reports no outbox for a database created before wake existed", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".deus"), { recursive: true });
    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.pragma("user_version = 2");
    raw.exec(`CREATE TABLE teams (team_id TEXT PRIMARY KEY)`);
    raw.close();

    assert.equal(openWakeReadonly(dir), undefined);
  });

  void it("sends a reworked task back with its evidence and wakes nobody", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const ref = writeRun(dir, "run-rework", "fix", "ses-worker");
    const taskId = submitTask(board, dir, ref, [ref, "ses-worker"]);
    const queue = newWake(dir);

    board.rework(taskId, "main", "add line numbers");

    // Nobody is woken: the old worktree belongs to the previous attempt and the
    // next attempt starts in a fresh one.
    assert.equal(
      queue.list({ limit: 20 }).filter((event) => event.eventType === "task/rework").length,
      0,
    );
    const review = queue
      .list({ limit: 20 })
      .find((event) => event.eventType === "task/review-ready");
    assert.equal(review?.status, "cancelled");

    const task = board.getTask(taskId);
    assert.equal(task?.status, "backlog");
    assert.equal(task?.attempt, 2);
    // The evidence of the returned attempt survives.
    assert.equal(task?.resultSummary, "ok");
    assert.deepEqual(task?.artifacts, [ref, "ses-worker"]);
    assert.equal(task?.executionRef, undefined);

    const events = board.events({ taskId, limit: 50 }).filter((event) => event.type === "task/reworked");
    assert.equal(events.length, 1);
    assert.deepEqual((events[0].payload as { note?: string }).note, "add line numbers");
  });

  void it("drops a blank rework note instead of storing an empty one", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const taskId = submitTask(board, dir);

    board.rework(taskId, "main", "   ");

    const events = board.events({ taskId, limit: 50 }).filter((event) => event.type === "task/reworked");
    assert.equal(events.length, 1);
    assert.equal((events[0].payload as { note?: string }).note, undefined);
  });

  void it("cancels a pending wake when the task is accepted", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const taskId = submitTask(board, dir);

    const queue = newWake(dir);
    assert.equal(queue.stats().pending, 1);

    board.accept(taskId, "main");
    assert.equal(queue.stats().pending, 0);
    assert.equal(queue.stats().cancelled, 1);
  });

  void it("cancels a pending wake when the task is cancelled", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const taskId = submitTask(board, dir);

    const queue = newWake(dir);
    board.cancel(taskId, "main");
    assert.equal(queue.stats().cancelled, 1);
  });

  void it("does not cancel a wake that is being delivered right now", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const taskId = submitTask(board, dir);
    const queue = newWake(dir);

    const claim = queue.claim();
    assert.ok(claim);

    board.accept(taskId, "main");
    assert.equal(queue.stats().cancelled, 0);

    // The wave still owns the event and can finish its delivery.
    queue.complete(claim.events.map((event) => event.wakeEventId), claim.claimToken);
    assert.equal(queue.stats().delivered, 1);
  });

  void it("cancels a pending wake for a task that is already closed", () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const taskId = submitTask(board, dir);
    board.accept(taskId, "main");

    // A late event for the same task: enqueued after the decision was made.
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "late",
      teamId: "t",
      boardTaskId: taskId,
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-lead" },
    });
    assert.equal(queue.stats().pending, 1);

    assert.equal(queue.claim(), null);
    assert.equal(queue.stats().pending, 0);
    const late = queue.list({ limit: 5 }).find((event) => event.dedupKey === "late");
    assert.equal(late?.status, "cancelled");
    assert.equal(late?.outcome, "task closed");
  });

  void it("prunes terminal wake events", async () => {
    const { board, dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const taskId = submitTask(board, dir);
    board.accept(taskId, "main");
    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.prepare(`
      INSERT INTO wake_batches (
        batch_id, prompt_id, recipient_json, prompt_text, cost_state, created_at
      ) VALUES ('orphan', 'msg_orphan', '{"sessionID":"ses-1"}', 'orphan', 'pending', ?)
    `).run(new Date().toISOString());
    raw.close();
    await sleep(5);

    const pruned = board.prune({ taskDays: 90, eventDays: 0 });

    assert.ok(pruned.wakes >= 1);
    assert.equal(newWake(dir).stats().cancelled, 0);
    const db = new Database(path.join(dir, ".deus", "board.db"), { readonly: true });
    const orphanBatches = (
      db
        .prepare(
          `SELECT COUNT(*) AS total FROM wake_batches b
            WHERE NOT EXISTS (
              SELECT 1 FROM wake_events e WHERE e.batch_id = b.batch_id
            )`,
        )
        .get() as { total: number }
    ).total;
    db.close();
    assert.equal(orphanBatches, 0, "prune must not leave orphan wake batches");
  });
});

void describe("runWave", () => {
  void it("delivers a queued message and marks the event delivered", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      boardTaskId: "bt-1",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
      payload: { title: "write the report" },
    });

    const { client, calls } = fakeClient();
    const result = await runWave(client, queue, { maxSteps: 1 });

    assert.equal(result.outcome, "done");
    assert.equal(result.delivered, 1);
    assert.equal(result.pendingLeft, 0);
    assert.equal(calls.prompt.length, 1);
    assert.match(calls.prompt[0], /\[deus\]/);
    assert.match(calls.prompt[0], /write the report/);
    assert.equal(queue.stats().delivered, 1);
  });

  void it("stops at maxSteps and leaves the rest pending", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    for (const key of ["a", "b", "c"]) {
      queue.enqueue({
        dedupKey: key,
        teamId: "t",
        eventType: "task/review-ready",
        recipient: { sessionID: "ses-1" },
      });
    }

    const { client } = fakeClient();
    const result = await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });

    assert.equal(result.delivered, 1);
    assert.equal(result.outcome, "budget_exhausted");
    assert.equal(result.pendingLeft, 2);
  });

  void it("stops immediately when the kill-switch is on", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    fs.writeFileSync(path.join(dir, ".deus", "wake.disabled"), "", "utf-8");

    const { client, calls } = fakeClient();
    const result = await runWave(client, queue);

    assert.equal(result.outcome, "disabled");
    assert.equal(result.delivered, 0);
    assert.deepEqual(calls.prompt, []);
    assert.equal(queue.stats().pending, 1);
  });

  void it("coalesces a storm into one message without losing events", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    for (let index = 0; index < 12; index++) {
      queue.enqueue({
        dedupKey: `storm-${index}`,
        teamId: "t",
        eventType: "task/review-ready",
        recipient: { sessionID: "ses-1" },
        payload: { title: `task ${index}` },
      });
    }

    const { client, calls } = fakeClient();
    const result = await runWave(client, queue, { maxSteps: 1, coalesceMs: 60_000 });

    assert.equal(calls.prompt.length, 1);
    assert.equal(result.messages, 1);
    assert.equal(result.delivered, 10);
    assert.equal(result.pendingLeft, 2);
    assert.match(calls.prompt[0], /10 tasks need you/);
    assert.equal(queue.stats().delivered, 10);
  });

  void it("does not coalesce events outside the window", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    const first = queue.enqueue({
      dedupKey: "first",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    queue.enqueue({
      dedupKey: "second",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    // Pretend the first event is much older than the coalescing window.
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(`UPDATE wake_events SET created_at = ? WHERE wake_event_id = ?`).run(
      new Date(Date.parse(first.createdAt) - 5 * 60_000).toISOString(),
      first.wakeEventId,
    );
    db.close();

    const { client, calls } = fakeClient();
    await runWave(client, queue, { maxSteps: 2, coalesceMs: 30_000 });

    assert.equal(calls.prompt.length, 2);
  });

  void it("counts a coalesced batch's cost once", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    for (const key of ["a", "b", "c"]) {
      queue.enqueue({
        dedupKey: key,
        teamId: "t",
        eventType: "task/review-ready",
        recipient: { sessionID: "ses-1" },
      });
    }

    const { client, setCost } = fakeClient({ cost: 0.1 });
    const wave = await runWave(client, queue, { maxSteps: 1, coalesceMs: 60_000 });
    assert.equal(wave.messages, 1);
    assert.equal(wave.delivered, 3);

    setCost(0.25);
    await queue.reconcileCosts(client);
    // A second pass must not charge the same batch again through its other rows.
    await queue.reconcileCosts(client);
    // One message spent 0.15, not 0.45 for three events of that batch.
    assert.ok(Math.abs(queue.stats().knownCost - 0.15) < 1e-9);
  });

  void it("scopes the soft cost ceiling to the wave, not to lifetime spend", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "old",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client, setCost } = fakeClient({ cost: 0.1 });
    await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });
    setCost(5); // lifetime spend is now far above any cap
    await queue.reconcileCosts(client);

    // Two fresh events: the wave must deliver both despite the lifetime spend.
    for (const key of ["new-1", "new-2"]) {
      queue.enqueue({
        dedupKey: key,
        teamId: "t",
        eventType: "task/review-ready",
        recipient: { sessionID: "ses-1" },
      });
    }
    setCost(5.05);

    const wave = await runWave(client, queue, { maxSteps: 2, coalesceMs: 0, maxCost: 0.5 });
    assert.equal(wave.delivered, 2);
    assert.equal(wave.outcome, "done");
  });

  void it("stops a wave when its own reconciled cost passes the ceiling", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    for (const key of ["a", "b"]) {
      queue.enqueue({
        dedupKey: key,
        teamId: "t",
        eventType: "task/review-ready",
        recipient: { sessionID: "ses-1" },
      });
    }

    // Snapshot and baseline see 0; after the first delivery the session shows 5.
    const { client, calls } = fakeClient({ costSeq: [0, 0, 5, 5] });
    const wave = await runWave(client, queue, {
      maxSteps: 2,
      coalesceMs: 0,
      maxCost: 0.5,
    });

    assert.equal(calls.prompt.length, 1);
    assert.equal(wave.delivered, 1);
    assert.equal(wave.outcome, "budget_exhausted");
    assert.equal(wave.pendingLeft, 1);
  });

  void it("treats maxCost 0 as 'deliver nothing'", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client, calls } = fakeClient();
    const result = await runWave(client, queue, { maxCost: 0 });

    assert.equal(result.outcome, "budget_exhausted");
    assert.equal(result.delivered, 0);
    assert.deepEqual(calls.prompt, []);
  });

  void it("defers an event without a recipient instead of spending an attempt", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "" },
    });

    const { client, calls } = fakeClient();
    const result = await runWave(client, queue);

    assert.equal(result.failed, 0);
    assert.equal(result.skipped, 1);
    assert.deepEqual(calls.prompt, []);
    const [event] = queue.list({ limit: 1 });
    assert.equal(event.status, "pending");
    assert.equal(event.attempts, 0);
    assert.match(event.lastError ?? "", /no recipient session/);
  });

  void it("retargets a deferred event as soon as the lead registers", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "" },
    });

    // No lead yet: the event is deferred, not failed.
    const first = await runWave(fakeClient().client, queue, { maxSteps: 1 });
    assert.equal(first.delivered, 0);
    assert.equal(first.skipped, 1);
    assert.equal(queue.list({ limit: 1 })[0].attempts, 0);

    registerLeadSession(dir, "ses-late-lead");
    const { client, calls } = fakeClient();
    const second = await runWave(client, queue, { maxSteps: 1 });

    // Immediately, not after the defer delay.
    assert.equal(second.delivered, 1);
    assert.equal(calls.prompt.length, 1);
    assert.equal(queue.list({ limit: 1 })[0].recipient.sessionID, "ses-late-lead");
  });

  void it("does not count a rejected prompt as delivered", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client } = fakeClient({ failPrompt: true });
    const result = await runWave(client, queue, { maxSteps: 1 });

    assert.equal(result.delivered, 0);
    assert.equal(result.failed, 1);
    assert.equal(queue.stats().delivered, 0);
  });

  void it("reconciles the cost of a queued turn on the next pass", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client, setCost } = fakeClient({ cost: 0.1 });
    await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });
    assert.equal(queue.stats().knownCost, 0);

    setCost(0.25);
    const reconciled = await queue.reconcileCosts(client);

    assert.equal(reconciled, 1);
    assert.ok(Math.abs(queue.stats().knownCost - 0.15) < 1e-9);
  });

  void it("estimates cost from tokens when the provider reports zero", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    // A paid model that reports cost 0 but grows by 1M input tokens.
    const { client } = fakeClient({
      costSeq: [0, 0, 0, 0],
      tokenSeq: [0, 0, 1_000_000, 1_000_000],
    });
    await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });

    assert.ok(Math.abs(queue.stats().knownCost - 0.15) < 1e-9, `cost=${queue.stats().knownCost}`);
  });

  void it("keeps a paid batch pending while no spend is visible yet", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "pending-cost",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client } = fakeClient({ cost: 0.1 });
    const wave = await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });

    assert.equal(wave.delivered, 1);
    assert.equal(wave.costState, "pending");
    assert.deepEqual(wave.warnings, []);
    assert.equal(queue.stats().knownCost, 0);
    assert.equal(queue.stats().pendingCostBatches, 1);
    assert.equal(queue.stats().unknownCostBatches, 0);
  });

  void it("records a known free zero instead of leaving cost pending", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "free-zero",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client } = fakeClient({
      cost: 0,
      model: { providerID: "opencode-go", id: "hungerg-free" },
    });
    const wave = await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });

    assert.equal(wave.delivered, 1);
    assert.equal(wave.costState, "known");
    assert.equal(wave.cost, 0);
    assert.equal(queue.stats().knownCost, 0);
    assert.equal(queue.stats().pendingCostBatches, 0);
    assert.equal(queue.stats().unknownCostBatches, 0);
    assert.equal(queue.list({ limit: 1 })[0].costState, "known");
  });

  void it("marks invalid session numerics unknown instead of zero", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "invalid-cost",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client } = fakeClient({ cost: Number.NaN });
    const wave = await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });

    assert.equal(wave.delivered, 1);
    assert.equal(wave.costState, "unknown");
    assert.equal(wave.warnings.length, 1);
    assert.equal(queue.stats().knownCost, 0);
    assert.equal(queue.stats().unknownCostBatches, 1);
  });

  void it("continues with an explicit warning when cost is unknown", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    for (const key of ["unknown-a", "unknown-b"]) {
      queue.enqueue({
        dedupKey: key,
        teamId: "t",
        eventType: "task/review-ready",
        recipient: { sessionID: "ses-1" },
      });
    }

    const { client, calls } = fakeClient({
      cost: 0,
      model: { providerID: "unknown", id: "model" },
    });
    const wave = await runWave(client, queue, { maxSteps: 2, coalesceMs: 0, maxCost: 1 });

    assert.equal(wave.delivered, 2);
    assert.equal(calls.prompt.length, 2);
    assert.equal(wave.costState, "unknown");
    assert.equal(wave.cost, 0);
    assert.equal(wave.warnings.length, 1);
    assert.match(wave.warnings[0], /cost is unknown/);
    assert.equal(queue.stats().knownCost, 0);
    assert.equal(queue.stats().unknownCostBatches, 2);
    assert.equal(queue.list({ limit: 2 }).every((event) => event.costState === "unknown"), true);
  });

  void it("can refine an unknown batch later when the session becomes readable", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "unknown-later-known",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const fake = fakeClient({
      cost: 0,
      model: { providerID: "unknown", id: "model" },
    });
    const first = await runWave(fake.client, queue, { maxSteps: 1, coalesceMs: 0 });
    assert.equal(first.costState, "unknown");
    const [event] = queue.list({ limit: 1 });

    fake.setModel({ providerID: "opencode-go", id: "deepseek-v4.1-flash" });
    fake.setCost(0.2);
    const reconciled = await queue.reconcileCosts(fake.client);
    const summary = queue.costSummaryOf([event.wakeEventId]);

    assert.equal(reconciled, 1);
    assert.equal(summary.state, "known");
    assert.ok(Math.abs(summary.cost - 0.2) < 1e-9);
    assert.equal(queue.stats().unknownCostBatches, 0);
    assert.equal(queue.list({ limit: 1 })[0].costState, "known");
  });

  void it("does not count a prepared but unsent batch as wake spend", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "prepared-not-delivered",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const claim = queue.claim({ coalesceMs: 0 });
    assert.ok(claim);
    queue.prepareDelivery({
      eventIds: claim.events.map((event) => event.wakeEventId),
      claimToken: claim.claimToken,
      recipient: { sessionID: "ses-1" },
      text: "not sent",
    });

    const stats = queue.stats();
    assert.equal(stats.delivered, 0);
    assert.equal(stats.knownCost, 0);
    assert.equal(stats.pendingCostBatches, 0);
    assert.equal(stats.unknownCostBatches, 0);
  });

  void it("keeps the decision footer for a mixed batch", async () => {
    const { dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "review",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-lead" },
      payload: { title: "review me" },
    });
    queue.enqueue({
      dedupKey: "blocked",
      teamId: "t",
      eventType: "task/blocked",
      recipient: { sessionID: "ses-lead" },
      payload: { title: "blocked one" },
    });

    const { client, calls } = fakeClient();
    await runWave(client, queue, { maxSteps: 1, coalesceMs: 60_000 });

    assert.equal(calls.prompt.length, 1);
    assert.match(calls.prompt[0], /Reply with a decision/);
    assert.doesNotMatch(calls.prompt[0], /Do the requested work/);
  });

  void it("does not retarget or claim after a pre-aborted wave", async () => {
    const { dir } = newBoard();
    registerLeadSession(dir, "ses-lead");
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "pre-aborted",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "" },
    });
    const controller = new AbortController();
    controller.abort();
    const { client, calls } = fakeClient();

    const result = await runWave(client, queue, { signal: controller.signal });
    assert.equal(result.outcome, "aborted");
    assert.deepEqual(calls.prompt, []);
    assert.equal(queue.list({ limit: 1 })[0].recipient.sessionID, "");
    assert.equal(queue.list({ limit: 1 })[0].attempts, 0);
  });

  void it("bounds a silent baseline inside the wave deadline", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "silent-baseline",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client, calls } = fakeClient({ hangGetOnCall: 1 });
    const started = Date.now();
    const result = await runWave(client, queue, {
      maxWallMs: 50,
      httpTimeoutMs: 1_000,
      coalesceMs: 0,
    });
    assert.ok(Date.now() - started < 400);
    assert.deepEqual(calls.prompt, []);
    assert.equal(queue.list({ limit: 1 })[0].status, "pending");
    assert.equal(fs.existsSync(path.join(dir, ".deus", "wake.disabled")), false);
  });

  void it("bounds final reconciliation by the same wave deadline", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "silent-reconcile",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    // Baseline and followUp snapshot answer; the first reconciliation hangs.
    const { client, calls } = fakeClient({ hangGetOnCall: 3 });
    const started = Date.now();
    const result = await runWave(client, queue, {
      maxWallMs: 80,
      httpTimeoutMs: 1_000,
      coalesceMs: 0,
    });
    assert.ok(Date.now() - started < 400);
    assert.equal(calls.prompt.length, 1);
    assert.equal(result.delivered, 1);
    assert.equal(queue.stats().delivered, 1);
  });

  void it("retries deliveryUnknown with the same prompt id and text", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "unknown-delivery",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const fake = fakeClient({ hangPromptOnce: true });
    const first = await runWave(fake.client, queue, {
      maxWallMs: 500,
      httpTimeoutMs: 20,
      coalesceMs: 0,
    });
    assert.equal(first.failed, 1);
    assert.equal(first.messages, 0);
    const [event] = queue.list({ limit: 1 });
    assert.equal(event.status, "pending");
    assert.equal(event.attempts, 1);
    assert.match(event.lastError ?? "", /delivery unknown/);
    assert.ok(fake.calls.promptIds[0]?.startsWith("msg_"));
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(`UPDATE wake_events SET available_at = ? WHERE status = 'pending'`).run(
      new Date(Date.now() - 1_000).toISOString(),
    );
    db.close();

    const second = await runWave(fake.client, queue, { maxSteps: 1, coalesceMs: 0 });
    assert.equal(second.delivered, 1);
    assert.equal(fake.calls.prompt.length, 2);
    assert.equal(fake.calls.promptIds[1], fake.calls.promptIds[0]);
    assert.equal(fake.calls.prompt[1], fake.calls.prompt[0]);
    assert.equal(fake.calls.accepted, 1, "the service must admit the stable id only once");
    assert.equal(queue.list({ limit: 1 })[0].status, "delivered");
  });

  void it("resumes an accepted prompt after a crash without creating a duplicate", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "crash-after-prompt",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const fake = fakeClient();
    const claim = queue.claim({ leaseMs: 1_000, coalesceMs: 0 });
    assert.ok(claim);
    const delivery = queue.prepareDelivery({
      eventIds: claim.events.map((event) => event.wakeEventId),
      claimToken: claim.claimToken,
      recipient: { sessionID: "ses-1" },
      text: "persisted wake text",
      baseline: { cost: 0, model: "opencode-go/deepseek-v4.1-flash" },
    });
    await fake.client.session.prompt({
      sessionID: "ses-1",
      id: delivery.promptId,
      text: delivery.text,
      delivery: "queue",
    });
    assert.equal(fake.calls.accepted, 1);
    await sleep(1_100);

    const result = await runWave(fake.client, queue, { maxSteps: 1, coalesceMs: 0 });
    assert.equal(result.delivered, 1);
    assert.equal(fake.calls.prompt.length, 2);
    assert.equal(fake.calls.promptIds[1], delivery.promptId);
    assert.equal(fake.calls.prompt[1], delivery.text);
    assert.equal(fake.calls.accepted, 1);
    assert.equal(queue.list({ limit: 1 })[0].status, "delivered");
  });

  void it("resumes a prepared but unsent prompt after a crash", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "crash-before-prompt",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const fake = fakeClient();
    const claim = queue.claim({ leaseMs: 1_000, coalesceMs: 0 });
    assert.ok(claim);
    const delivery = queue.prepareDelivery({
      eventIds: claim.events.map((event) => event.wakeEventId),
      claimToken: claim.claimToken,
      recipient: { sessionID: "ses-1" },
      text: "prepared but unsent",
      baseline: { cost: 0, model: "opencode-go/deepseek-v4.1-flash" },
    });
    assert.equal(fake.calls.accepted, 0);
    await sleep(1_100);

    const result = await runWave(fake.client, queue, { maxSteps: 1, coalesceMs: 0 });
    assert.equal(result.delivered, 1);
    assert.equal(fake.calls.promptIds[0], delivery.promptId);
    assert.equal(fake.calls.prompt[0], delivery.text);
    assert.equal(fake.calls.accepted, 1);
  });

  void it("keeps the persisted prompt text when part of a batch is cancelled", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "batch-cancel-a",
      teamId: "t",
      boardTaskId: "bt-a",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    queue.enqueue({
      dedupKey: "batch-cancel-b",
      teamId: "t",
      boardTaskId: "bt-b",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const claim = queue.claim({ leaseMs: 1_000, coalesceMs: 60_000 });
    assert.ok(claim);
    assert.equal(claim.events.length, 2);
    const ids = claim.events.map((event) => event.wakeEventId);
    const delivery = queue.prepareDelivery({
      eventIds: ids,
      claimToken: claim.claimToken,
      recipient: { sessionID: "ses-1" },
      text: "original two-task prompt",
      baseline: { cost: 0 },
    });
    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(
      `UPDATE wake_events
          SET status = 'cancelled', claim_token = NULL, lease_until = NULL
        WHERE wake_event_id = ?`,
    ).run(ids[0]);
    db.close();
    await sleep(1_100);

    const fake = fakeClient();
    const result = await runWave(fake.client, queue, { maxSteps: 1, coalesceMs: 0 });
    assert.equal(result.delivered, 1);
    assert.equal(fake.calls.prompt[0], delivery.text);
    assert.equal(fake.calls.promptIds[0], delivery.promptId);
  });

  void it("does not disable wake when a stale worker loses its claim", async () => {
    const { dir } = newBoard();
    const firstQueue = newWake(dir);
    const secondQueue = newWake(dir);
    firstQueue.enqueue({
      dedupKey: "stale-worker",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const first = firstQueue.claim({ leaseMs: 1_000, coalesceMs: 0 });
    assert.ok(first);
    const ids = first.events.map((event) => event.wakeEventId);
    const delivery = firstQueue.prepareDelivery({
      eventIds: ids,
      claimToken: first.claimToken,
      recipient: { sessionID: "ses-1" },
      text: "same batch",
      baseline: { cost: 0 },
    });
    await sleep(1_100);

    const second = secondQueue.claim({ coalesceMs: 0 });
    assert.ok(second);
    assert.equal(second.delivery?.promptId, delivery.promptId);
    assert.throws(() => firstQueue.complete(ids, first.claimToken), WakeClaimLostError);
    assert.equal(fs.existsSync(path.join(dir, ".deus", "wake.disabled")), false);
    secondQueue.complete(ids, second.claimToken);
    assert.equal(secondQueue.stats().delivered, 1);
  });

  void it("disables wake when a delivered prompt cannot be committed to the outbox", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "commit-failed",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.exec(
      `CREATE TRIGGER fail_complete BEFORE UPDATE OF status ON wake_events
       WHEN NEW.status = 'delivered'
       BEGIN SELECT RAISE(ABORT, 'complete boom'); END;`,
    );

    try {
      const { client, calls } = fakeClient();
      const result = await runWave(client, queue, { maxWallMs: 500, coalesceMs: 0 });
      assert.equal(result.outcome, "disabled");
      assert.equal(result.messages, 1);
      assert.equal(result.delivered, 0);
      assert.match(result.error ?? "", /delivery may have happened, outbox commit failed/);
      assert.equal(calls.prompt.length, 1);
      assert.equal(queue.stats().pending, 1);
      assert.equal(fs.existsSync(path.join(dir, ".deus", "wake.disabled")), true);

      const second = fakeClient();
      await runWave(second.client, queue, { maxSteps: 1, coalesceMs: 0 });
      assert.deepEqual(second.calls.prompt, []);
    } finally {
      raw.exec("DROP TRIGGER IF EXISTS fail_complete");
      raw.close();
    }
  });

  void it("disables wake when a deliveryUnknown retry transition cannot be written", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "retry-transition-failed",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    const raw = new Database(path.join(dir, ".deus", "board.db"));
    raw.exec(
      `CREATE TRIGGER fail_retry BEFORE UPDATE ON wake_events
       WHEN NEW.status = 'pending' AND NEW.attempts = 1
       BEGIN SELECT RAISE(ABORT, 'retry boom'); END;`,
    );

    try {
      const { client, calls } = fakeClient({ hangPrompt: true });
      const result = await runWave(client, queue, {
        maxWallMs: 500,
        httpTimeoutMs: 20,
        coalesceMs: 0,
      });
      assert.equal(result.outcome, "disabled");
      assert.equal(result.failed, 0);
      assert.match(result.error ?? "", /delivery unknown, retry outbox transition failed/);
      assert.equal(calls.prompt.length, 1);
      assert.equal(queue.stats().pending, 1);
      assert.equal(fs.existsSync(path.join(dir, ".deus", "wake.disabled")), true);
    } finally {
      raw.exec("DROP TRIGGER IF EXISTS fail_retry");
      raw.close();
    }
  });

  void it("keeps the claim leased for the whole prompt delivery", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "lease-delivery",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });
    let competingClaim: ReturnType<WakeQueue["claim"]> | undefined = undefined;
    const { client } = fakeClient({
      onPrompt: () => {
        const competing = newWake(dir);
        competingClaim = competing.claim({ coalesceMs: 0 });
      },
    });

    await runWave(client, queue, { maxSteps: 1, coalesceMs: 0 });
    assert.equal(competingClaim, null);
    assert.equal(queue.stats().delivered, 1);
  });

  void it("reports a dry run without sending anything", async () => {
    const { dir } = newBoard();
    const queue = newWake(dir);
    queue.enqueue({
      dedupKey: "one",
      teamId: "t",
      eventType: "task/review-ready",
      recipient: { sessionID: "ses-1" },
    });

    const { client, calls } = fakeClient();
    const result = await runWave(client, queue, { dryRun: true });

    assert.equal(result.skipped, 1);
    assert.equal(result.pendingLeft, 1);
    assert.deepEqual(calls.prompt, []);
  });
});
