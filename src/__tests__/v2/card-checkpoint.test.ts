import assert from "node:assert";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  approveSpec,
  cardDirFor,
  cardFile,
  CardBusyError,
  CardCheckpointError,
  CardConflictError,
  cardLockPath,
  completeUsage,
  initCard,
  readCard,
  reserveUsage,
  updateCard,
  validateCard,
  withCardLock,
  writeCard,
  type CardCheckpoint,
  type CardPhase,
  type CardStatus,
  type CardSnapshot,
  type CardUsage,
} from "../../v2/card-checkpoint.ts";

const STACK_RUN = "run-abc123";
const TASK_ID = "bt-abc123";

const tempDirs: string[] = [];

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-card-"));
  tempDirs.push(dir);
  return dir;
}

function sha(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf-8");
}

function writeRawCard(dir: string, value: unknown, stackRun = STACK_RUN, taskId = TASK_ID): string {
  const file = cardFile(dir, stackRun, taskId);
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function snapshotFile(dir: string, stackRun = STACK_RUN, taskId = TASK_ID): string {
  return cardFile(dir, stackRun, taskId);
}

/** A schema-valid card with approval and plan; phases can be swapped per test. */
function validCard(overrides: Partial<CardCheckpoint> = {}): CardCheckpoint {
  const specHash = sha("spec");
  const planHash = sha("plan");
  const at = new Date(0).toISOString();
  return {
    version: 1,
    taskId: TASK_ID,
    stackRun: STACK_RUN,
    flow: "stack",
    phase: "implementing",
    status: "running",
    attempt: 1,
    worktree: ".deus/worktrees/t-bt-abc123",
    spec: { path: "SPEC.md", hash: specHash },
    questions: [],
    approval: { hash: specHash, approvedAt: at, mode: "human" },
    plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: planHash },
    planRework: 0,
    planLimitRework: false,
    currentCard: 0,
    cardRework: 0,
    cardPlanRework: 0,
    gateAttempt: 0,
    usage: [],
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

/**
 * The exact shape a 2a writer produced (SPEC §7.2): no 2b optional progress
 * fields. It must load and resume without a migration.
 */
function card2aFixture(): Record<string, unknown> {
  const at = new Date(0).toISOString();
  return {
    version: 1,
    taskId: TASK_ID,
    stackRun: STACK_RUN,
    flow: "stack",
    phase: "awaiting_spec",
    status: "waiting",
    attempt: 1,
    worktree: ".deus/worktrees/t-bt-abc123-a1",
    spec: { path: "SPEC.md", hash: sha("spec") },
    questions: ["What is the goal?"],
    planRework: 0,
    planLimitRework: false,
    currentCard: 0,
    cardRework: 0,
    cardPlanRework: 0,
    gateAttempt: 0,
    usage: [
      {
        usageKey: `${STACK_RUN}/${TASK_ID}/1`,
        sessionId: "ses_1",
        role: "architect",
        agent: "architect",
        model: "provider/model#variant",
        attempt: 1,
        phase: "discover",
        cost: 0.0123,
        costKnown: true,
        state: "complete",
        recordedAt: at,
      },
    ],
    createdAt: at,
    updatedAt: at,
  };
}

/** A schema-valid pending entry; complete fields are added per test. */
function pendingEntry(overrides: Partial<CardUsage> = {}): CardUsage {
  return {
    usageKey: `${STACK_RUN}/${TASK_ID}/1`,
    role: "architect",
    agent: "architect",
    model: "provider/model",
    attempt: 1,
    phase: "discover",
    costKnown: false,
    state: "pending",
    recordedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

/** A discover card: no approval/plan/spec required, so usage rules stand alone. */
function discoverCard(overrides: Partial<CardCheckpoint> = {}): CardCheckpoint {
  return validCard({
    phase: "discover",
    status: "running",
    approval: undefined,
    plan: undefined,
    spec: undefined,
    ...overrides,
  });
}

function expectInvalidCheckpoint(fn: () => unknown): void {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof CardCheckpointError && error.code === "invalid_checkpoint",
  );
}

function expectInvalidInput(fn: () => unknown): void {
  assert.throws(
    fn,
    (error: unknown) => error instanceof CardCheckpointError && error.code === "invalid_input",
  );
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("card paths", () => {
  it("builds .deus/runs/<stackRun>/<taskId>/card.json", () => {
    const dir = project();
    assert.strictEqual(
      cardDirFor(dir, STACK_RUN, TASK_ID),
      path.join(dir, ".deus", "runs", STACK_RUN, TASK_ID),
    );
    assert.strictEqual(
      cardFile(dir, STACK_RUN, TASK_ID),
      path.join(dir, ".deus", "runs", STACK_RUN, TASK_ID, "card.json"),
    );
  });

  it("rejects traversal and malformed identifiers without creating directories", () => {
    const dir = project();
    const cases: Array<[string, string]> = [
      ["run-a/b", TASK_ID],
      ["run-..", TASK_ID],
      ["run-a", "bt-x/../y"],
      ["run-a", "../bt-x"],
      ["run a", TASK_ID],
      ["run-a", "tel-1"],
      ["stack-1", TASK_ID],
      ["run-a", ""],
    ];
    for (const [stackRun, taskId] of cases) {
      expectInvalidInput(() => cardDirFor(dir, stackRun, taskId));
      expectInvalidInput(() => readCard(dir, stackRun, taskId));
    }
    assert.strictEqual(fs.existsSync(path.join(dir, ".deus")), false);
  });
});

describe("readCard", () => {
  it("returns undefined for a missing card without creating anything", () => {
    const dir = project();
    assert.strictEqual(readCard(dir, STACK_RUN, TASK_ID), undefined);
    assert.strictEqual(fs.existsSync(path.join(dir, ".deus")), false);
    assert.strictEqual(fs.readdirSync(dir).length, 0);
  });

  it("rejects broken JSON", () => {
    const dir = project();
    writeFile(snapshotFile(dir), "{ nope");
    expectInvalidCheckpoint(() => readCard(dir, STACK_RUN, TASK_ID));
  });

  it("rejects a schema mismatch", () => {
    const dir = project();
    writeRawCard(dir, { version: 1 });
    expectInvalidCheckpoint(() => readCard(dir, STACK_RUN, TASK_ID));
  });

  it("rejects an unsupported version", () => {
    const dir = project();
    writeRawCard(dir, { ...validCard(), version: 2 });
    expectInvalidCheckpoint(() => readCard(dir, STACK_RUN, TASK_ID));
  });

  it("rejects a card with a foreign taskId", () => {
    const dir = project();
    const file = writeRawCard(dir, validCard());
    const other = path.join(dir, ".deus", "runs", STACK_RUN, "bt-other");
    fs.mkdirSync(other, { recursive: true });
    fs.copyFileSync(file, path.join(other, "card.json"));
    expectInvalidCheckpoint(() => readCard(dir, STACK_RUN, "bt-other"));
  });

  it("rejects a card with a foreign stackRun", () => {
    const dir = project();
    const file = writeRawCard(dir, validCard());
    const other = path.join(dir, ".deus", "runs", "run-other", TASK_ID);
    fs.mkdirSync(other, { recursive: true });
    fs.copyFileSync(file, path.join(other, "card.json"));
    expectInvalidCheckpoint(() => readCard(dir, "run-other", TASK_ID));
  });

  it("returns the SHA-256 of the exact bytes", () => {
    const dir = project();
    const text = `${JSON.stringify(validCard(), null, 2)}\n`;
    writeFile(snapshotFile(dir), text);
    const snapshot = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(snapshot);
    assert.strictEqual(snapshot.fileHash, sha(text));
  });
});

describe("initCard", () => {
  it("writes discover/running defaults atomically", () => {
    const dir = project();
    const snapshot = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
      worktree: ".deus/worktrees/t-bt-abc123",
    });
    assert.strictEqual(snapshot.card.version, 1);
    assert.strictEqual(snapshot.card.phase, "discover");
    assert.strictEqual(snapshot.card.status, "running");
    assert.deepStrictEqual(snapshot.card.questions, []);
    assert.deepStrictEqual(snapshot.card.usage, []);
    assert.strictEqual(snapshot.card.planRework, 0);
    assert.strictEqual(snapshot.card.planLimitRework, false);
    assert.strictEqual(snapshot.card.currentCard, 0);
    assert.strictEqual(snapshot.card.cardRework, 0);
    assert.strictEqual(snapshot.card.cardPlanRework, 0);
    assert.strictEqual(snapshot.card.gateAttempt, 0);
    assert.ok(snapshot.card.createdAt.length > 0);
    assert.ok(snapshot.card.updatedAt.length > 0);
    assert.strictEqual(snapshot.card.worktree, ".deus/worktrees/t-bt-abc123");

    const file = snapshotFile(dir);
    assert.ok(fs.existsSync(file));
    assert.strictEqual(fs.existsSync(`${file}.tmp`), false);
    const read = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(read);
    assert.deepStrictEqual(read.card, snapshot.card);
  });

  it("conflicts on a second init instead of overwriting", () => {
    const dir = project();
    initCard(dir, { taskId: TASK_ID, stackRun: STACK_RUN, flow: "stack", attempt: 1 });
    const file = snapshotFile(dir);
    const before = fs.readFileSync(file);
    assert.throws(
      () => initCard(dir, { taskId: TASK_ID, stackRun: STACK_RUN, flow: "stack", attempt: 2 }),
      (error: unknown) => error instanceof CardConflictError,
    );
    assert.deepStrictEqual(fs.readFileSync(file), before);
  });

  it("rejects flow=session and malformed ids", () => {
    const dir = project();
    expectInvalidCheckpoint(() =>
      initCard(dir, { taskId: TASK_ID, stackRun: STACK_RUN, flow: "session", attempt: 1 }),
    );
    expectInvalidInput(() =>
      initCard(dir, { taskId: "../bt-1", stackRun: STACK_RUN, flow: "stack", attempt: 1 }),
    );
  });
});

describe("writeCard CAS", () => {
  it("updates through the expected hash and returns a new fileHash", () => {
    const dir = project();
    const first = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    const second = writeCard(
      dir,
      { ...first.card, planRework: 2 },
      { expectFileHash: first.fileHash },
    );
    assert.strictEqual(second.card.planRework, 2);
    assert.notStrictEqual(second.fileHash, first.fileHash);
    assert.strictEqual(fs.existsSync(`${snapshotFile(dir)}.tmp`), false);
    assert.strictEqual(readCard(dir, STACK_RUN, TASK_ID)?.card.planRework, 2);
  });

  it("rejects a stale hash without changing the file", () => {
    const dir = project();
    const first = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    writeCard(dir, { ...first.card, planRework: 1 }, { expectFileHash: first.fileHash });
    const file = snapshotFile(dir);
    const before = fs.readFileSync(file);
    assert.throws(
      () =>
        writeCard(dir, { ...first.card, planRework: 2 }, { expectFileHash: first.fileHash }),
      (error: unknown) => error instanceof CardConflictError,
    );
    assert.deepStrictEqual(fs.readFileSync(file), before);
  });

  it("requires an absent file when expectFileHash is undefined", () => {
    const dir = project();
    const card = validCard();
    writeCard(dir, card, { expectFileHash: undefined });
    assert.throws(
      () => writeCard(dir, card, { expectFileHash: undefined }),
      (error: unknown) => error instanceof CardConflictError,
    );
  });

  it("requires the file to exist when a hash is expected", () => {
    const dir = project();
    assert.throws(
      () => writeCard(dir, validCard(), { expectFileHash: sha("missing") }),
      (error: unknown) => error instanceof CardConflictError,
    );
    assert.strictEqual(fs.existsSync(snapshotFile(dir)), false);
  });

  it("validates before writing", () => {
    const dir = project();
    expectInvalidCheckpoint(() =>
      writeCard(dir, { ...validCard(), version: 2 } as unknown as CardCheckpoint),
    );
    assert.strictEqual(fs.existsSync(snapshotFile(dir)), false);
  });

  it("preserves unknown top-level keys on update", () => {
    const dir = project();
    const first = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    const file = snapshotFile(dir);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    raw.pendingUsage = { usageKey: `${STACK_RUN}/${TASK_ID}/1`, state: "pending" };
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");

    const snapshot = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(snapshot);
    assert.deepStrictEqual(snapshot.card.pendingUsage, raw.pendingUsage);
    const withoutExtra = { ...snapshot.card } as Record<string, unknown>;
    delete withoutExtra.pendingUsage;

    const updated = writeCard(dir, withoutExtra as CardCheckpoint, {
      expectFileHash: snapshot.fileHash,
    });
    assert.deepStrictEqual(updated.card.pendingUsage, raw.pendingUsage);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    assert.deepStrictEqual(onDisk.pendingUsage, raw.pendingUsage);
  });
});

describe("updateCard", () => {
  function seed(): { dir: string; snapshot: CardSnapshot } {
    const dir = project();
    const snapshot = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    return { dir, snapshot };
  }

  it("mutates the snapshot read inside the lock and returns the written one", () => {
    const { dir, snapshot } = seed();
    const written = updateCard(
      dir,
      STACK_RUN,
      TASK_ID,
      (card) => ({ ...card, planRework: 3 }),
      { expectedFileHash: snapshot.fileHash },
    );
    assert.ok(written);
    assert.strictEqual(written.card.planRework, 3);
    assert.notStrictEqual(written.fileHash, snapshot.fileHash);
    assert.strictEqual(readCard(dir, STACK_RUN, TASK_ID)?.card.planRework, 3);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("rejects a stale caller hash without changing the file", () => {
    const { dir, snapshot } = seed();
    updateCard(
      dir,
      STACK_RUN,
      TASK_ID,
      (card) => ({ ...card, planRework: 3 }),
      { expectedFileHash: snapshot.fileHash },
    );
    const file = snapshotFile(dir);
    const before = fs.readFileSync(file);
    assert.throws(
      () =>
        updateCard(
          dir,
          STACK_RUN,
          TASK_ID,
          (card) => ({ ...card, planRework: 4 }),
          { expectedFileHash: snapshot.fileHash },
        ),
      CardConflictError,
    );
    assert.deepStrictEqual(fs.readFileSync(file), before);
    assert.strictEqual(readCard(dir, STACK_RUN, TASK_ID)?.card.planRework, 3);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("applies exactly one of two updates that share a pre-lock hash", () => {
    const { dir, snapshot } = seed();
    const outcomes = [
      () =>
        updateCard(dir, STACK_RUN, TASK_ID, (card) => ({ ...card, currentCard: 1 }), {
          expectedFileHash: snapshot.fileHash,
        }),
      () =>
        updateCard(dir, STACK_RUN, TASK_ID, (card) => ({ ...card, currentCard: 2 }), {
          expectedFileHash: snapshot.fileHash,
        }),
    ].map((run) => {
      try {
        return { ok: true as const, snapshot: run() };
      } catch (error) {
        return { ok: false as const, error };
      }
    });
    assert.strictEqual(outcomes.filter((outcome) => outcome.ok).length, 1);
    const failed = outcomes.find((outcome) => !outcome.ok);
    assert.ok(failed && !failed.ok && failed.error instanceof CardConflictError);
    const onDisk = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(onDisk);
    assert.ok(onDisk.card.currentCard === 1 || onDisk.card.currentCard === 2);
  });

  it("skips the write when mutate returns undefined", () => {
    const { dir, snapshot } = seed();
    const file = snapshotFile(dir);
    const before = fs.readFileSync(file);
    const result = updateCard(dir, STACK_RUN, TASK_ID, () => undefined, {
      expectedFileHash: snapshot.fileHash,
    });
    assert.strictEqual(result, undefined);
    assert.deepStrictEqual(fs.readFileSync(file), before);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("conflicts when the card is missing", () => {
    const dir = project();
    assert.throws(
      () =>
        updateCard(dir, STACK_RUN, TASK_ID, (card) => card, {
          expectedFileHash: sha("missing"),
        }),
      CardConflictError,
    );
    assert.strictEqual(fs.existsSync(snapshotFile(dir)), false);
  });
});

describe("validateCard", () => {
  it("accepts a fully populated card", () => {
    validateCard(validCard());
  });

  it("allows waiting only in awaiting_spec", () => {
    validateCard(validCard({ phase: "awaiting_spec", status: "waiting", approval: undefined, plan: undefined, spec: undefined }));
    expectInvalidCheckpoint(() => validateCard(validCard({ phase: "planning", status: "waiting" })));
  });

  it("allows awaiting_spec only with waiting, except the cancelled tombstone", () => {
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ phase: "awaiting_spec", status: "running", approval: undefined, plan: undefined, spec: undefined })),
    );
    validateCard(
      validCard({ phase: "awaiting_spec", status: "cancelled", approval: undefined, plan: undefined, spec: undefined }),
    );
  });

  it("allows succeeded only in closing", () => {
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ phase: "implementing", status: "succeeded" })),
    );
    validateCard(validCard({ phase: "closing", status: "succeeded" }));
  });

  it("allows blocked/failed/interrupted with any non-awaiting phase", () => {
    for (const status of ["blocked", "failed", "interrupted"] as CardStatus[]) {
      validateCard(validCard({ phase: "discover", status, approval: undefined, plan: undefined, spec: undefined }));
      validateCard(validCard({ phase: "implementing", status }));
    }
  });

  it("allows cancelled with any phase as a terminal tombstone", () => {
    validateCard(
      validCard({ phase: "discover", status: "cancelled", approval: undefined, plan: undefined, spec: undefined }),
    );
    validateCard(validCard({ phase: "implementing", status: "cancelled" }));
  });

  it("requires approval for every post-discover phase", () => {
    for (const phase of [
      "planning",
      "plan_review",
      "implementing",
      "verifying",
      "closing",
    ] as CardPhase[]) {
      validateCard(validCard({ phase }));
      expectInvalidCheckpoint(() => validateCard(validCard({ phase, approval: undefined })));
    }
  });

  it("requires spec.hash === approval.hash", () => {
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ spec: { path: "SPEC.md", hash: sha("other") } })),
    );
  });

  it("requires plan for plan_review and later", () => {
    for (const phase of ["plan_review", "implementing", "verifying", "closing"] as CardPhase[]) {
      validateCard(validCard({ phase }));
      expectInvalidCheckpoint(() => validateCard(validCard({ phase, plan: undefined })));
    }
    validateCard(validCard({ phase: "planning", plan: undefined }));
  });

  it("enforces question limits", () => {
    validateCard(
      validCard({ questions: Array.from({ length: 20 }, () => "q".repeat(2000)) }),
    );
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ questions: Array.from({ length: 21 }, () => "q") })),
    );
    expectInvalidCheckpoint(() => validateCard(validCard({ questions: ["q".repeat(2001)] })));
  });

  it("rejects unknown phase/status and a session flow", () => {
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ phase: "replanning" as CardPhase })),
    );
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ status: "paused" as CardStatus })),
    );
    expectInvalidCheckpoint(() => validateCard(validCard({ flow: "session" })));
  });

  it("enforces ordered, unique usage keys", () => {
    const entry = {
      usageKey: `${STACK_RUN}/${TASK_ID}/1`,
      sessionId: "ses_1",
      role: "architect",
      agent: "architect",
      model: "provider/model",
      attempt: 1,
      phase: "discover" as CardPhase,
      costKnown: false,
      state: "complete" as const,
      recordedAt: new Date(0).toISOString(),
    };
    validateCard(validCard({ usage: [{ ...entry }] }));
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ usage: [{ ...entry, usageKey: `${STACK_RUN}/${TASK_ID}/2` }] })),
    );
    expectInvalidCheckpoint(() =>
      validateCard(
        validCard({
          usage: [
            { ...entry },
            { ...entry, usageKey: `${STACK_RUN}/${TASK_ID}/1` },
          ],
        }),
      ),
    );
  });

  it("bounds currentCard to 0..7", () => {
    validateCard(validCard({ currentCard: 0 }));
    validateCard(validCard({ currentCard: 7 }));
    expectInvalidCheckpoint(() => validateCard(validCard({ currentCard: 8 })));
    expectInvalidCheckpoint(() => validateCard(validCard({ currentCard: -1 })));
    expectInvalidCheckpoint(() => validateCard(validCard({ currentCard: 1.5 })));
  });

  it("bounds cardRework and cardPlanRework to 0..1", () => {
    for (const field of ["cardRework", "cardPlanRework"] as const) {
      validateCard(validCard({ [field]: 0 }));
      validateCard(validCard({ [field]: 1 }));
      expectInvalidCheckpoint(() => validateCard(validCard({ [field]: 2 })));
      expectInvalidCheckpoint(() => validateCard(validCard({ [field]: -1 })));
    }
  });

  it("requires gateAttempt to be a non-negative integer", () => {
    validateCard(validCard({ gateAttempt: 0 }));
    validateCard(validCard({ gateAttempt: 42 }));
    expectInvalidCheckpoint(() => validateCard(validCard({ gateAttempt: -1 })));
    expectInvalidCheckpoint(() => validateCard(validCard({ gateAttempt: 1.5 })));
  });

  it("requires cardEscalated to be boolean when present", () => {
    validateCard(validCard({ cardEscalated: true }));
    validateCard(validCard({ cardEscalated: false }));
    expectInvalidCheckpoint(() =>
      validateCard(validCard({ cardEscalated: "yes" as unknown as boolean })),
    );
  });

  it("requires optional feedback/worktree fields to be non-empty strings when present", () => {
    const fields = [
      "escalationFeedback",
      "verifiedPlanHash",
      "preCardFingerprint",
      "reworkFeedback",
      "gateFeedback",
      "worktreeBranch",
      "worktreeBaseCommit",
      "worktreeBaseBranch",
    ] as const;
    for (const field of fields) {
      validateCard(validCard({ [field]: "value" }));
      expectInvalidCheckpoint(() => validateCard(validCard({ [field]: "" })));
      expectInvalidCheckpoint(() =>
        validateCard(validCard({ [field]: 42 as unknown as string })),
      );
    }
  });

  it("keeps approval/plan invariants with the new fields present", () => {
    const extended = validCard({
      cardEscalated: true,
      worktreeBranch: "deus/t-bt-abc123",
      verifiedPlanHash: sha("plan"),
    });
    validateCard(extended);
    expectInvalidCheckpoint(() => validateCard({ ...extended, approval: undefined }));
    expectInvalidCheckpoint(() =>
      validateCard({ ...extended, phase: "plan_review", plan: undefined }),
    );
  });
});

describe("2b progress fields and 2a compatibility", () => {
  it("reads a 2a card that carries no 2b optional fields", () => {
    const dir = project();
    writeRawCard(dir, card2aFixture());
    const snapshot = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(snapshot);
    assert.strictEqual(snapshot.card.version, 1);
    assert.strictEqual(snapshot.card.phase, "awaiting_spec");
    for (const field of [
      "cardEscalated",
      "escalationFeedback",
      "verifiedPlanHash",
      "preCardFingerprint",
      "reworkFeedback",
      "gateFeedback",
      "worktreeBranch",
      "worktreeBaseCommit",
      "worktreeBaseBranch",
    ]) {
      assert.ok(!(field in snapshot.card), `${field} must stay absent`);
    }
  });

  it("continues a 2a card through RMW without a migration or version bump", () => {
    const dir = project();
    writeRawCard(dir, card2aFixture());
    const snapshot = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(snapshot);
    const written = updateCard(
      dir,
      STACK_RUN,
      TASK_ID,
      (card) => ({ ...card, planRework: 1 }),
      { expectedFileHash: snapshot.fileHash },
    );
    assert.ok(written);
    assert.strictEqual(written.card.version, 1);
    assert.strictEqual(written.card.planRework, 1);
    const onDisk = JSON.parse(fs.readFileSync(snapshotFile(dir), "utf-8")) as Record<string, unknown>;
    assert.strictEqual(onDisk.version, 1);
    assert.strictEqual(onDisk.currentCard, 0);
    assert.ok(!("worktreeBranch" in onDisk));
  });

  it("preserves worktree fields and unknown keys across RMW", () => {
    const dir = project();
    const seeded = writeCard(dir, validCard(), { expectFileHash: undefined });
    const file = snapshotFile(dir);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    raw.worktreeBranch = "deus/t-bt-abc123";
    raw.worktreeBaseCommit = "0123456789abcdef";
    raw.worktreeBaseBranch = "main";
    raw.futureField = { keep: true };
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");

    const snapshot = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(snapshot);
    const written = updateCard(
      dir,
      STACK_RUN,
      TASK_ID,
      (card) => ({ ...card, currentCard: 3 }),
      { expectedFileHash: snapshot.fileHash },
    );
    assert.ok(written);
    assert.strictEqual(written.card.currentCard, 3);
    assert.strictEqual(written.card.worktreeBranch, "deus/t-bt-abc123");
    assert.strictEqual(written.card.worktreeBaseCommit, "0123456789abcdef");
    assert.strictEqual(written.card.worktreeBaseBranch, "main");
    assert.deepStrictEqual(written.card.futureField, { keep: true });
    assert.ok(seeded.fileHash.length > 0);
  });
});

describe("pending/complete ledger", () => {
  const reserveInput = {
    role: "architect",
    agent: "architect",
    model: "provider/model",
    attempt: 1,
    phase: "discover" as CardPhase,
  };

  it("accepts a pending usage entry without sessionId", () => {
    const card = discoverCard({ usage: [pendingEntry()] });
    validateCard(card);
    assert.strictEqual(card.usage[0]?.state, "pending");
    assert.strictEqual(card.usage[0]?.sessionId, undefined);
    assert.strictEqual(card.usage[0]?.costKnown, false);
  });

  it("rejects a complete entry without sessionId", () => {
    expectInvalidCheckpoint(() =>
      validateCard(
        discoverCard({
          usage: [pendingEntry({ state: "complete", costKnown: false })],
        }),
      ),
    );
    // An empty string is not a session either.
    expectInvalidCheckpoint(() =>
      validateCard(
        discoverCard({
          usage: [pendingEntry({ state: "complete", costKnown: false, sessionId: "" })],
        }),
      ),
    );
  });

  it("rejects a pending entry that carries cost", () => {
    expectInvalidCheckpoint(() =>
      validateCard(discoverCard({ usage: [pendingEntry({ cost: 0 })] })),
    );
  });

  it("rejects costKnown=true without cost", () => {
    expectInvalidCheckpoint(() =>
      validateCard(
        discoverCard({
          usage: [
            pendingEntry({ state: "complete", costKnown: true, sessionId: "ses_1" }),
          ],
        }),
      ),
    );
  });

  it("completes the same key exactly once", () => {
    const reserved = reserveUsage(discoverCard(), reserveInput);
    assert.strictEqual(reserved.usageKey, `${STACK_RUN}/${TASK_ID}/1`);
    const pending = reserved.card.usage[0];
    assert.ok(pending);
    assert.strictEqual(pending.state, "pending");
    assert.ok(!("sessionId" in pending));
    assert.ok(!("cost" in pending));

    const completed = completeUsage(reserved.card, reserved.usageKey, {
      sessionId: "ses_1",
      cost: 0.5,
      costKnown: true,
    });
    validateCard(completed);
    assert.strictEqual(completed.usage.length, 1);
    const entry = completed.usage[0];
    assert.ok(entry);
    assert.strictEqual(entry.state, "complete");
    assert.strictEqual(entry.sessionId, "ses_1");
    assert.strictEqual(entry.cost, 0.5);
    assert.strictEqual(entry.costKnown, true);
    assert.strictEqual(entry.recordedAt, pending.recordedAt);

    expectInvalidCheckpoint(() =>
      completeUsage(completed, reserved.usageKey, {
        sessionId: "ses_2",
        cost: 0.5,
        costKnown: true,
      }),
    );
    expectInvalidInput(() =>
      completeUsage(completed, `${STACK_RUN}/${TASK_ID}/9`, {
        sessionId: "ses_2",
        cost: 0.5,
        costKnown: true,
      }),
    );
  });

  it("does not append usage without a reservation", () => {
    const card = discoverCard();
    assert.strictEqual(card.usage.length, 0);

    expectInvalidInput(() =>
      completeUsage(card, `${STACK_RUN}/${TASK_ID}/1`, {
        sessionId: "ses_1",
        cost: 0.5,
        costKnown: true,
      }),
    );
    assert.strictEqual(card.usage.length, 0);

    const reserved = reserveUsage(card, reserveInput);
    assert.strictEqual(reserved.card.usage.length, 1);
    assert.strictEqual(reserved.card.usage[0]?.state, "pending");
    assert.strictEqual(card.usage.length, 0);
  });

  it("allocates a new key after a pending retry", () => {
    const first = reserveUsage(discoverCard(), reserveInput);
    const retry = reserveUsage(first.card, reserveInput);
    assert.strictEqual(first.usageKey, `${STACK_RUN}/${TASK_ID}/1`);
    assert.strictEqual(retry.usageKey, `${STACK_RUN}/${TASK_ID}/2`);
    assert.deepStrictEqual(
      retry.card.usage.map((entry) => entry.usageKey),
      [`${STACK_RUN}/${TASK_ID}/1`, `${STACK_RUN}/${TASK_ID}/2`],
    );
    assert.ok(retry.card.usage.every((entry) => entry.state === "pending"));
    validateCard(retry.card);
  });

  it("keeps the 2a fixture readable", () => {
    const dir = project();
    writeRawCard(dir, card2aFixture());
    const snapshot = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(snapshot);
    assert.strictEqual(snapshot.card.usage.length, 1);
    assert.strictEqual(snapshot.card.usage[0]?.state, "complete");
    assert.strictEqual(snapshot.card.usage[0]?.sessionId, "ses_1");
    assert.strictEqual(snapshot.card.usage[0]?.cost, 0.0123);
    assert.strictEqual(snapshot.card.version, 1);
  });

  it("preserves unknown fields across reserve/complete", () => {
    const dir = project();
    writeCard(dir, discoverCard(), { expectFileHash: undefined });
    const file = snapshotFile(dir);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    raw.futureField = { keep: true };
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");

    const snapshot = readCard(dir, STACK_RUN, TASK_ID);
    assert.ok(snapshot);
    const written = updateCard(
      dir,
      STACK_RUN,
      TASK_ID,
      (card) => {
        const reserved = reserveUsage(card, reserveInput);
        return completeUsage(reserved.card, reserved.usageKey, {
          sessionId: "ses_1",
          costKnown: false,
        });
      },
      { expectedFileHash: snapshot.fileHash },
    );
    assert.ok(written);
    assert.deepStrictEqual(written.card.futureField, { keep: true });
    assert.strictEqual(written.card.usage[0]?.state, "complete");
    assert.strictEqual(written.card.usage[0]?.costKnown, false);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    assert.deepStrictEqual(onDisk.futureField, { keep: true });
    assert.strictEqual(onDisk.version, 1);
  });
});

describe("approveSpec", () => {
  const draftSpec = "# SPEC\n\n> Status: draft\n\nBody stays.\n";

  function setup(spec = draftSpec): { dir: string; cardDir: string; snapshot: CardSnapshot } {
    const dir = project();
    const cardDir = cardDirFor(dir, STACK_RUN, TASK_ID);
    writeFile(path.join(cardDir, "SPEC.md"), spec);
    const snapshot = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    return { dir, cardDir, snapshot };
  }

  it("confirms the status line, hashes exact bytes and records the approval", () => {
    const { dir, cardDir, snapshot } = setup();
    const approved = approveSpec(snapshot, cardDir, "human");
    const specText = fs.readFileSync(path.join(cardDir, "SPEC.md"), "utf-8");
    assert.match(specText, /Status: confirmed/);
    assert.ok(specText.endsWith("Body stays.\n"));
    assert.strictEqual(approved.card.phase, "planning");
    assert.strictEqual(approved.card.status, "running");
    assert.deepStrictEqual(approved.card.spec, { path: "SPEC.md", hash: sha(specText) });
    assert.strictEqual(approved.card.approval?.hash, sha(specText));
    assert.strictEqual(approved.card.approval?.mode, "human");
    assert.strictEqual(approved.card.spec?.hash, approved.card.approval?.hash);
    assert.strictEqual(approved.fileHash, sha(fs.readFileSync(snapshotFile(dir), "utf-8")));
    const onDisk = readCard(dir, STACK_RUN, TASK_ID);
    assert.deepStrictEqual(onDisk?.card.approval, approved.card.approval);
  });

  it("keeps the mode and hashes already-confirmed bytes without rewriting", () => {
    const { cardDir, snapshot } = setup("# SPEC\n\n> Status: confirmed\n\nBody.\n");
    const approved = approveSpec(snapshot, cardDir, "auto");
    assert.strictEqual(approved.card.approval?.mode, "auto");
    assert.strictEqual(approved.card.approval?.hash, sha(fs.readFileSync(path.join(cardDir, "SPEC.md"), "utf-8")));
  });

  it("is a no-op without a write when approval already exists", () => {
    const { dir, cardDir, snapshot } = setup();
    const approved = approveSpec(snapshot, cardDir, "human");
    const fileBefore = fs.readFileSync(snapshotFile(dir));
    const specBefore = fs.readFileSync(path.join(cardDir, "SPEC.md"));
    const again = approveSpec(approved, cardDir, "auto");
    assert.strictEqual(again, approved);
    assert.deepStrictEqual(fs.readFileSync(snapshotFile(dir)), fileBefore);
    assert.deepStrictEqual(fs.readFileSync(path.join(cardDir, "SPEC.md")), specBefore);
  });

  it("is a no-op in implementing, keeping phase/status", () => {
    const { dir, cardDir, snapshot } = setup();
    const approved = approveSpec(snapshot, cardDir, "human");
    const implementing: CardCheckpoint = {
      ...approved.card,
      phase: "implementing",
      status: "running",
      plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: sha("plan") },
    };
    const written = writeCard(dir, implementing, { expectFileHash: approved.fileHash });
    const fileBefore = fs.readFileSync(snapshotFile(dir));
    const again = approveSpec(written, cardDir, "auto");
    assert.strictEqual(again.card.phase, "implementing");
    assert.strictEqual(again.card.status, "running");
    assert.deepStrictEqual(fs.readFileSync(snapshotFile(dir)), fileBefore);
  });

  it("rejects SPEC bytes changed after approval", () => {
    const { cardDir, snapshot } = setup();
    const approved = approveSpec(snapshot, cardDir, "human");
    fs.appendFileSync(path.join(cardDir, "SPEC.md"), "\nlate edit\n");
    expectInvalidCheckpoint(() => approveSpec(approved, cardDir, "human"));
  });

  it("rejects a cancelled card before writing", () => {
    const { dir, cardDir, snapshot } = setup();
    const approved = approveSpec(snapshot, cardDir, "human");
    const cancelled: CardCheckpoint = { ...approved.card, status: "cancelled" };
    const written = writeCard(dir, cancelled, { expectFileHash: approved.fileHash });
    const before = fs.readFileSync(snapshotFile(dir));
    expectInvalidCheckpoint(() => approveSpec(written, cardDir, "human"));
    assert.deepStrictEqual(fs.readFileSync(snapshotFile(dir)), before);
  });

  it("rejects a stale CAS snapshot without writing or losing the on-disk card", () => {
    const { dir, cardDir, snapshot } = setup();
    writeCard(dir, { ...snapshot.card, planRework: 1 }, { expectFileHash: snapshot.fileHash });
    const before = fs.readFileSync(snapshotFile(dir));
    assert.throws(
      () => approveSpec(snapshot, cardDir, "human"),
      (error: unknown) => error instanceof CardConflictError,
    );
    assert.deepStrictEqual(fs.readFileSync(snapshotFile(dir)), before);
    assert.strictEqual(readCard(dir, STACK_RUN, TASK_ID)?.card.planRework, 1);
  });

  it("rejects a missing or empty SPEC", () => {
    const dir = project();
    const cardDir = cardDirFor(dir, STACK_RUN, TASK_ID);
    const snapshot = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    expectInvalidCheckpoint(() => approveSpec(snapshot, cardDir, "human"));
    writeFile(path.join(cardDir, "SPEC.md"), "   \n\n");
    expectInvalidCheckpoint(() => approveSpec(snapshot, cardDir, "auto"));
  });
});

describe("card lock", () => {
  function deadPid(): number {
    const child = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(typeof child.pid, "number");
    return child.pid as number;
  }

  function cardOwner(
    pid: number,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      pid,
      runId: STACK_RUN,
      kind: "card",
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      acquiredAt: new Date(0).toISOString(),
      ...overrides,
    };
  }

  function writeCardLock(
    dir: string,
    owner: Record<string, unknown>,
    stackRun = STACK_RUN,
    taskId = TASK_ID,
  ): string {
    const file = cardLockPath(dir, stackRun, taskId);
    writeFile(file, `${JSON.stringify(owner)}\n`);
    return file;
  }

  it("builds card.lock next to the card and rejects traversal without creating .deus", () => {
    const dir = project();
    assert.strictEqual(
      cardLockPath(dir, STACK_RUN, TASK_ID),
      path.join(dir, ".deus", "runs", STACK_RUN, TASK_ID, "card.lock"),
    );
    // The lock lives beside card.json, not inside the card's worktree.
    assert.strictEqual(
      path.dirname(cardLockPath(dir, STACK_RUN, TASK_ID)),
      path.dirname(cardFile(dir, STACK_RUN, TASK_ID)),
    );
    expectInvalidInput(() => cardLockPath(dir, "run-a/b", TASK_ID));
    assert.strictEqual(fs.existsSync(path.join(dir, ".deus")), false);
  });

  it("holds the lock while reading the snapshot and releases it after the callback", () => {
    const dir = project();
    const observed: string[] = [];
    const result = withCardLock(dir, STACK_RUN, TASK_ID, (snapshot) => {
      assert.strictEqual(snapshot, undefined);
      observed.push(fs.readFileSync(cardLockPath(dir, STACK_RUN, TASK_ID), "utf-8"));
      return 42;
    });
    assert.strictEqual(result, 42);
    assert.strictEqual(observed.length, 1);
    const owner = JSON.parse(observed[0]!) as Record<string, unknown>;
    assert.strictEqual(owner.pid, process.pid);
    assert.strictEqual(owner.kind, "card");
    assert.strictEqual(owner.taskId, TASK_ID);
    assert.strictEqual(owner.stackRun, STACK_RUN);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("takes over a dead owner and only one contender proceeds", () => {
    const dir = project();
    writeCardLock(dir, cardOwner(deadPid()));

    let nestedBusy = false;
    const winner = withCardLock(dir, STACK_RUN, TASK_ID, () => {
      assert.throws(
        () => withCardLock(dir, STACK_RUN, TASK_ID, () => "second"),
        CardBusyError,
      );
      nestedBusy = true;
      return "first";
    });

    assert.strictEqual(winner, "first");
    assert.strictEqual(nestedBusy, true);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("does not steal a live owner and leaves the lock file untouched", () => {
    const dir = project();
    const file = writeCardLock(dir, cardOwner(process.ppid));
    const before = fs.readFileSync(file);

    assert.throws(
      () =>
        withCardLock(dir, STACK_RUN, TASK_ID, () => "no", { waitMs: 100, pollMs: 10 }),
      (error: unknown) =>
        error instanceof CardBusyError && new RegExp(`pid ${process.ppid}`).test(error.message),
    );
    assert.deepStrictEqual(fs.readFileSync(file), before);
  });

  it("fails fast on a fresh unreadable owner instead of waiting out the grace period", () => {
    const dir = project();
    const file = writeCardLock(dir, {});
    fs.writeFileSync(file, "not json", "utf-8");

    const started = Date.now();
    assert.throws(
      () => withCardLock(dir, STACK_RUN, TASK_ID, () => "no"),
      CardBusyError,
    );
    assert.ok(Date.now() - started < 1000, "must not wait the 60 s grace period");
    assert.strictEqual(fs.readFileSync(file, "utf-8"), "not json");
  });

  it("takes over an unreadable owner past the grace period using mtime", () => {
    const dir = project();
    const file = writeCardLock(dir, {});
    fs.writeFileSync(file, "not json", "utf-8");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(file, old, old);

    const owner = withCardLock(dir, STACK_RUN, TASK_ID, () => {
      const text = fs.readFileSync(cardLockPath(dir, STACK_RUN, TASK_ID), "utf-8");
      return JSON.parse(text) as Record<string, unknown>;
    });
    assert.strictEqual(owner.pid, process.pid);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("fails closed on an ambiguous owner without changing the file", () => {
    const dir = project();
    const file = writeCardLock(dir, cardOwner(deadPid(), { taskId: "bt-other" }));
    const before = fs.readFileSync(file);

    assert.throws(
      () => withCardLock(dir, STACK_RUN, TASK_ID, () => "no"),
      (error: unknown) =>
        error instanceof CardBusyError && /cannot attribute/.test(error.message),
    );
    assert.deepStrictEqual(fs.readFileSync(file), before);
  });

  it("rejects a stale expectedFileHash under the lock", () => {
    const dir = project();
    const first = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    writeCard(dir, { ...first.card, planRework: 1 }, { expectFileHash: first.fileHash });
    const file = cardFile(dir, STACK_RUN, TASK_ID);
    const before = fs.readFileSync(file);

    assert.throws(
      () =>
        withCardLock(dir, STACK_RUN, TASK_ID, () => "no", {
          expectedFileHash: first.fileHash,
        }),
      CardConflictError,
    );
    assert.deepStrictEqual(fs.readFileSync(file), before);
    assert.strictEqual(readCard(dir, STACK_RUN, TASK_ID)?.card.planRework, 1);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("treats expectedFileHash: undefined as 'no file may exist'", () => {
    const dir = project();
    const created = withCardLock(
      dir,
      STACK_RUN,
      TASK_ID,
      (snapshot) => {
        assert.strictEqual(snapshot, undefined);
        return writeCard(dir, validCard(), { expectFileHash: undefined });
      },
      { expectedFileHash: undefined },
    );
    assert.strictEqual(created.card.taskId, TASK_ID);

    assert.throws(
      () => withCardLock(dir, STACK_RUN, TASK_ID, () => "no", { expectedFileHash: undefined }),
      CardConflictError,
    );
  });

  it("treats an omitted expectedFileHash like 'no file may exist'", () => {
    const dir = project();
    const first = initCard(dir, {
      taskId: TASK_ID,
      stackRun: STACK_RUN,
      flow: "stack",
      attempt: 1,
    });
    assert.ok(first.fileHash.length > 0);
    assert.throws(
      () => withCardLock(dir, STACK_RUN, TASK_ID, () => "no"),
      CardConflictError,
    );
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("is not reentrant: a nested acquire is busy, not a wait", () => {
    const dir = project();
    const started = Date.now();
    withCardLock(dir, STACK_RUN, TASK_ID, () => {
      assert.throws(
        () => withCardLock(dir, STACK_RUN, TASK_ID, () => "inner"),
        CardBusyError,
      );
    });
    assert.ok(Date.now() - started < 1000);
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("releases the lock when the callback throws", () => {
    const dir = project();
    assert.throws(
      () =>
        withCardLock(dir, STACK_RUN, TASK_ID, () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.strictEqual(fs.existsSync(cardLockPath(dir, STACK_RUN, TASK_ID)), false);
  });

  it("does not release a lock rewritten by another owner", () => {
    const dir = project();
    const file = cardLockPath(dir, STACK_RUN, TASK_ID);
    withCardLock(dir, STACK_RUN, TASK_ID, () => {
      writeCardLock(dir, cardOwner(4242));
    });
    assert.ok(fs.existsSync(file));
    const owner = JSON.parse(fs.readFileSync(file, "utf-8")) as { pid: number };
    assert.strictEqual(owner.pid, 4242);
  });

  it("never turns a held live lock into an unbounded wait", () => {
    const dir = project();
    writeCardLock(dir, cardOwner(process.ppid));
    const started = Date.now();
    assert.throws(
      () => withCardLock(dir, STACK_RUN, TASK_ID, () => "no", { waitMs: 60, pollMs: 10 }),
      CardBusyError,
    );
    assert.ok(Date.now() - started < 3000);
  });
});
