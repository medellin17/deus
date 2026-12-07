import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

/**
 * Single owner of the project database at `<project>/.deus/board.db`:
 * directory creation, WAL, busy timeout and idempotent migrations.
 *
 * Both the board and the wake outbox live in this file because a status change
 * and the event it produces must be committed in one transaction.
 */
export const SCHEMA_VERSION = 7;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS teams (
    team_id       TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    goal          TEXT NOT NULL,
    lead_agent    TEXT NOT NULL,
    status        TEXT NOT NULL CHECK(status IN ('active', 'done', 'archived')),
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    closed_at     TEXT,
    last_event_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_name
    ON teams(name) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS board_tasks (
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
    flow            TEXT NOT NULL DEFAULT 'session'
                    CHECK(flow IN ('session', 'stack', 'stack_strict')),
    stack_run       TEXT,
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
CREATE INDEX IF NOT EXISTS idx_board_tasks_team_status
    ON board_tasks(team_id, status, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS idx_board_tasks_assignee
    ON board_tasks(assignee, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_board_tasks_execution
    ON board_tasks(execution_ref) WHERE execution_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_board_tasks_lease
    ON board_tasks(status, lease_until);

CREATE TABLE IF NOT EXISTS board_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id      TEXT NOT NULL UNIQUE,
    team_id       TEXT NOT NULL,
    board_task_id TEXT,
    event_type    TEXT NOT NULL,
    actor         TEXT NOT NULL,
    payload_json  TEXT NOT NULL DEFAULT '{}',
    created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_events_team ON board_events(team_id, id);
CREATE INDEX IF NOT EXISTS idx_board_events_task ON board_events(board_task_id, id);
CREATE INDEX IF NOT EXISTS idx_board_events_type ON board_events(event_type, id);

CREATE TABLE IF NOT EXISTS wake_events (
    wake_event_id   TEXT PRIMARY KEY,
    dedup_key       TEXT NOT NULL,
    team_id         TEXT NOT NULL,
    board_task_id   TEXT,
    event_type      TEXT NOT NULL,
    recipient_json  TEXT NOT NULL,
    payload_json    TEXT NOT NULL DEFAULT '{}',
    status          TEXT NOT NULL CHECK(status IN (
        'pending', 'delivered', 'failed', 'expired', 'cancelled'
    )),
    attempts        INTEGER NOT NULL DEFAULT 0,
    available_at    TEXT NOT NULL,
    lease_until     TEXT,
    claim_token     TEXT,
    deadline_at     TEXT NOT NULL,
    batch_id        TEXT,
    cost_baseline   REAL,
    tokens_baseline_json TEXT,
    cost            REAL,
    last_error      TEXT,
    outcome         TEXT,
    created_at      TEXT NOT NULL,
    delivered_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wake_dedup ON wake_events(dedup_key);
CREATE INDEX IF NOT EXISTS idx_wake_pending ON wake_events(status, available_at);

CREATE TABLE IF NOT EXISTS wake_batches (
    batch_id        TEXT PRIMARY KEY,
    prompt_id       TEXT NOT NULL UNIQUE,
    recipient_json  TEXT NOT NULL,
    prompt_text     TEXT NOT NULL,
    cost_baseline   REAL,
    tokens_baseline_json TEXT,
    model_ref       TEXT,
    cost_state      TEXT NOT NULL CHECK(cost_state IN ('pending', 'known', 'unknown')),
    cost            REAL,
    cost_error      TEXT,
    created_at      TEXT NOT NULL,
    delivered_at    TEXT,
    CHECK (
        (cost_state = 'pending' AND cost IS NULL AND cost_error IS NULL)
        OR
        (cost_state = 'known' AND cost IS NOT NULL AND cost >= 0 AND cost_error IS NULL)
        OR
        (cost_state = 'unknown' AND cost IS NULL AND cost_error IS NOT NULL AND length(cost_error) > 0)
    )
);
CREATE INDEX IF NOT EXISTS idx_wake_batches_cost ON wake_batches(cost_state, created_at);
`;

function ensureWakeColumns(db: Database.Database): void {
  const columns = db.prepare(`PRAGMA table_info(wake_events)`).all() as Array<{ name: string }>;
  if (columns.length === 0) return;

  const names = new Set(columns.map((column) => column.name));
  if (!names.has("batch_id")) {
    db.exec(`ALTER TABLE wake_events ADD COLUMN batch_id TEXT`);
  }
  if (!names.has("tokens_baseline_json")) {
    db.exec(`ALTER TABLE wake_events ADD COLUMN tokens_baseline_json TEXT`);
  }
}

/** v5 adds an optional per-task model override; existing tasks keep NULL. */
function ensureBoardTaskColumns(db: Database.Database): void {
  const columns = db.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{ name: string }>;
  if (columns.length === 0) return;

  if (!new Set(columns.map((column) => column.name)).has("model")) {
    db.exec(`ALTER TABLE board_tasks ADD COLUMN model TEXT`);
  }
}

/**
 * v6 adds the `awaiting_spec` status. SQLite cannot change an existing CHECK, so
 * the table is rebuilt in place. Runs after `ensureBoardTaskColumns`: by then
 * `model` always exists, so the copy can list it directly (NULL on the v4 path).
 */
function migrateBoardTasksV6(db: Database.Database): void {
  db.exec(`
    CREATE TABLE board_tasks_new (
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
    INSERT INTO board_tasks_new (
        board_task_id, team_id, title, goal, done_when, assignee, workspace, model,
        status, priority, depends_on_json, execution_ref, result_summary,
        blocked_reason, artifacts_json, verification_json, created_by, claim_token,
        lease_until, attempt, created_at, updated_at, claimed_at, finished_at,
        last_event_id
    )
    SELECT
        board_task_id, team_id, title, goal, done_when, assignee, workspace, model,
        status, priority, depends_on_json, execution_ref, result_summary,
        blocked_reason, artifacts_json, verification_json, created_by, claim_token,
        lease_until, attempt, created_at, updated_at, claimed_at, finished_at,
        last_event_id
      FROM board_tasks;
    DROP TABLE board_tasks;
    ALTER TABLE board_tasks_new RENAME TO board_tasks;
    CREATE INDEX IF NOT EXISTS idx_board_tasks_team_status
        ON board_tasks(team_id, status, priority DESC, created_at);
    CREATE INDEX IF NOT EXISTS idx_board_tasks_assignee
        ON board_tasks(assignee, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_board_tasks_execution
        ON board_tasks(execution_ref) WHERE execution_ref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_board_tasks_lease
        ON board_tasks(status, lease_until);
  `);
}

/**
 * v7 adds `flow` and `stack_run`. SQLite cannot change an existing table's CHECK,
 * so the table is rebuilt like v6. Every existing row becomes `flow='session'`
 * with `stack_run=NULL`; the column list is explicit so a missing intermediate
 * column cannot silently shift values.
 */
function migrateBoardTasksV7(db: Database.Database): void {
  db.exec(`
    CREATE TABLE board_tasks_new (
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
        flow            TEXT NOT NULL DEFAULT 'session'
                        CHECK(flow IN ('session', 'stack', 'stack_strict')),
        stack_run       TEXT,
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
    INSERT INTO board_tasks_new (
        board_task_id, team_id, title, goal, done_when, assignee, workspace, model,
        status, flow, stack_run, priority, depends_on_json, execution_ref,
        result_summary, blocked_reason, artifacts_json, verification_json, created_by,
        claim_token, lease_until, attempt, created_at, updated_at, claimed_at,
        finished_at, last_event_id
    )
    SELECT
        board_task_id, team_id, title, goal, done_when, assignee, workspace, model,
        status, 'session', NULL, priority, depends_on_json, execution_ref,
        result_summary, blocked_reason, artifacts_json, verification_json, created_by,
        claim_token, lease_until, attempt, created_at, updated_at, claimed_at,
        finished_at, last_event_id
      FROM board_tasks;
    DROP TABLE board_tasks;
    ALTER TABLE board_tasks_new RENAME TO board_tasks;
    CREATE INDEX IF NOT EXISTS idx_board_tasks_team_status
        ON board_tasks(team_id, status, priority DESC, created_at);
    CREATE INDEX IF NOT EXISTS idx_board_tasks_assignee
        ON board_tasks(assignee, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_board_tasks_execution
        ON board_tasks(execution_ref) WHERE execution_ref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_board_tasks_lease
        ON board_tasks(status, lease_until);
    CREATE INDEX IF NOT EXISTS idx_board_tasks_stack_run
        ON board_tasks(stack_run) WHERE stack_run IS NOT NULL;
  `);
}

interface LegacyWakeBatch {
  batch_id: string;
  recipient_json: string;
  cost_baseline: number | null;
  tokens_baseline_json: string | null;
  cost: number | null;
  created_at: string;
  delivered_at: string | null;
}

/** Adds one durable batch per legacy delivered message/batch without rewriting history. */
function backfillWakeBatches(db: Database.Database): void {
  const rows = db
    .prepare(
      `SELECT COALESCE(w.batch_id, w.wake_event_id) AS batch_id,
              MIN(w.recipient_json) AS recipient_json,
              MIN(w.cost_baseline) AS cost_baseline,
              MIN(w.tokens_baseline_json) AS tokens_baseline_json,
              MIN(w.cost) AS cost,
              MIN(w.created_at) AS created_at,
              MIN(w.delivered_at) AS delivered_at
         FROM wake_events w
        WHERE w.status = 'delivered'
        GROUP BY COALESCE(w.batch_id, w.wake_event_id)`,
    )
    .all() as LegacyWakeBatch[];

  const insert = db.prepare(
    `INSERT OR IGNORE INTO wake_batches (
       batch_id, prompt_id, recipient_json, prompt_text, cost_baseline,
       tokens_baseline_json, model_ref, cost_state, cost, cost_error, created_at, delivered_at
     ) VALUES (?, ?, ?, '', ?, ?, NULL, ?, ?, ?, ?, ?)`,
  );

  for (const row of rows) {
    const known = typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost >= 0;
    const costState = known ? "known" : row.cost_baseline === null ? "unknown" : "pending";
    const costError =
      costState === "unknown"
        ? row.cost !== null
          ? "legacy delivered wake has invalid cost"
          : "legacy delivered wake has no cost baseline"
        : null;
    insert.run(
      row.batch_id,
      `msg_legacy_${row.batch_id}`,
      row.recipient_json,
      row.cost_baseline,
      row.tokens_baseline_json,
      costState,
      known ? row.cost : null,
      costError,
      row.created_at,
      row.delivered_at ?? row.created_at,
    );
  }

  // Older builds only assigned batch_id atomically with delivered status. A stale
  // non-delivered reference therefore cannot be a valid delivery intent.
  db.prepare(
    `UPDATE wake_events SET batch_id = NULL
      WHERE status != 'delivered' AND batch_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM wake_batches b WHERE b.batch_id = wake_events.batch_id
        )`,
  ).run();
}

function migrate(db: Database.Database): void {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `board: database schema v${version} is newer than this build (v${SCHEMA_VERSION})`,
    );
  }
  if (version === SCHEMA_VERSION) return;

  db.transaction(() => {
    db.exec(SCHEMA);
    // `CREATE TABLE IF NOT EXISTS` cannot add a column to an existing table, and
    // the version bump would hide that forever. Intermediate builds of the wake
    // outbox predate `batch_id`.
    ensureWakeColumns(db);
    ensureBoardTaskColumns(db);
    // A fresh database is already v7 because `SCHEMA` contains the new columns;
    // rebuilding it would be a needless copy. The same check makes a partially
    // migrated database skip the rebuilds once `flow` is present.
    const boardColumns = db.prepare(`PRAGMA table_info(board_tasks)`).all() as Array<{
      name: string;
    }>;
    if (!new Set(boardColumns.map((column) => column.name)).has("flow")) {
      if (version > 0 && version < 6) migrateBoardTasksV6(db);
      if (version < 7) migrateBoardTasksV7(db);
    }
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_board_tasks_stack_run
         ON board_tasks(stack_run) WHERE stack_run IS NOT NULL`,
    );
    db.exec(`CREATE INDEX IF NOT EXISTS idx_wake_events_batch ON wake_events(batch_id)`);
    backfillWakeBatches(db);
    if (version < 2) {
      // v1 made every non-archived name unique, so a closed team kept its name
      // forever and a fresh active `main` could not be seeded. Names are unique
      // among active teams only.
      db.exec(
        `DROP INDEX IF EXISTS idx_teams_name;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_name
           ON teams(name) WHERE status = 'active';`,
      );
    }
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

export function storeFile(projectDir: string): string {
  return path.join(projectDir, ".deus", "board.db");
}

/** Synchronous pause: `openStore` is called from sync code paths. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Opens an existing database without creating, migrating or writing anything.
 * Returns `undefined` when the project has no board yet.
 */
export function openStoreReadonly(projectDir: string): Database.Database | undefined {
  const file = storeFile(projectDir);
  if (!fs.existsSync(file)) return undefined;

  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  return db;
}

/**
 * Opens (and creates on first use) the project database. WAL and a busy timeout
 * keep several processes from corrupting or deadlocking each other; the schema
 * is applied idempotently through `PRAGMA user_version`.
 */
export function openStore(projectDir: string): Database.Database {
  const dir = path.join(projectDir, ".deus");
  fs.mkdirSync(dir, { recursive: true });

  const gitignore = path.join(dir, ".gitignore");
  if (!fs.existsSync(gitignore)) {
    fs.writeFileSync(gitignore, "*\n", "utf-8");
  }

  const db = new Database(storeFile(projectDir));
  // Set the busy timeout first: converting a fresh database to WAL takes an
  // exclusive lock that SQLite does not retry through the busy handler, so two
  // processes opening a new project at once can fail with SQLITE_BUSY.
  db.pragma("busy_timeout = 5000");

  let journalMode = "";
  for (let attempt = 0; ; attempt++) {
    try {
      journalMode = String(db.pragma("journal_mode = WAL", { simple: true }));
      break;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "SQLITE_BUSY" || attempt >= 20) {
        db.close();
        throw error;
      }
      sleepSync(50);
    }
  }
  if (journalMode.toLowerCase() !== "wal") {
    db.close();
    throw new Error(
      `board: WAL is unavailable (journal_mode=${journalMode}); a long-lived team cannot share this database`,
    );
  }
  db.pragma("foreign_keys = OFF");
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }

  return db;
}
