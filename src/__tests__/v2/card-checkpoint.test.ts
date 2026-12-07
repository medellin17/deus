import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  appendUsage,
  approveSpec,
  cardDirFor,
  cardFile,
  CardCheckpointError,
  CardConflictError,
  initCard,
  readCard,
  validateCard,
  writeCard,
  type CardCheckpoint,
  type CardPhase,
  type CardStatus,
  type CardSnapshot,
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
});

describe("appendUsage", () => {
  it("appends with a derived sequential key and never mutates the input", () => {
    const card = validCard({ phase: "discover", status: "running", approval: undefined, plan: undefined, spec: undefined });
    const first = appendUsage(card, {
      role: "architect",
      agent: "architect",
      model: "provider/model",
      sessionId: "ses_1",
      cost: 0.5,
      costKnown: true,
      attempt: 1,
      phase: "discover",
    });
    const second = appendUsage(first, {
      role: "planner",
      agent: "planner",
      model: "provider/model",
      sessionId: "ses_2",
      costKnown: false,
      attempt: 1,
      phase: "discover",
    });
    assert.strictEqual(card.usage.length, 0);
    assert.deepStrictEqual(
      second.usage.map((entry) => entry.usageKey),
      [`${STACK_RUN}/${TASK_ID}/1`, `${STACK_RUN}/${TASK_ID}/2`],
    );
    assert.strictEqual(second.usage[0]?.cost, 0.5);
    assert.strictEqual(second.usage[0]?.costKnown, true);
    assert.strictEqual(second.usage[1]?.cost, undefined);
    assert.strictEqual(second.usage[1]?.costKnown, false);
    assert.strictEqual(second.usage[1]?.state, "complete");
    validateCard(second);
  });

  it("does not turn an unknown cost into zero", () => {
    const card = validCard({ phase: "discover", status: "running", approval: undefined, plan: undefined, spec: undefined });
    const next = appendUsage(card, {
      role: "architect",
      agent: "architect",
      model: "provider/model",
      sessionId: "ses_1",
      cost: 0.25,
      costKnown: false,
      attempt: 1,
      phase: "discover",
    });
    assert.strictEqual(next.usage[0]?.cost, undefined);
    assert.ok(!("cost" in (next.usage[0] as object)));
    assert.strictEqual(next.usage[0]?.costKnown, false);
  });

  it("rejects costKnown=true without a finite non-negative cost", () => {
    const card = validCard({ phase: "discover", status: "running", approval: undefined, plan: undefined, spec: undefined });
    const base = {
      role: "architect",
      agent: "architect",
      model: "provider/model",
      sessionId: "ses_1",
      costKnown: true,
      attempt: 1,
      phase: "discover" as CardPhase,
    };
    for (const cost of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectInvalidInput(() => appendUsage(card, { ...base, cost }));
    }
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
