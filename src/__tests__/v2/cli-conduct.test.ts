import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { ConductorState } from "../../v2/conduct.ts";
import {
  finalizeConductRun,
  hashContract,
  type ConductBoard,
  type ConductChild,
} from "../../v2/conduct.ts";
import type { CheckCommand, GateResult, RunState } from "../../v2/types.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-conduct-"));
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
    timeout: 10_000,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function assertNoService(stderr: string): void {
  assert.doesNotMatch(stderr, /service|session/i, stderr);
}

function conductState(overrides: Partial<ConductorState> = {}): ConductorState {
  return {
    version: 1,
    phase: "waiting",
    agent: "deus-conductor",
    model: "opencode-go/deepseek-v4.1-flash#max",
    autonomy: "auto",
    children: [],
    events: [],
    waitingSeq: 1,
    childrenSeq: 0,
    turns: 2,
    closeAttempt: 0,
    waiting: {
      id: "wait-1",
      question: "Which database?",
      klass: 1,
      origin: "conductor",
      requestedAt: "2026-12-20T00:00:00.000Z",
    },
    ...overrides,
  };
}

function runState(dir: string, overrides: Partial<RunState> = {}): RunState {
  return {
    version: 1,
    runId: "run-conduct1",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    pipeline: "conduct",
    task: "task",
    model: "opencode-go/deepseek-v4.1-flash#max",
    status: "waiting",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    steps: [],
    conductor: conductState(),
    ...overrides,
  };
}

function writeRun(dir: string, state: RunState): void {
  const runDir = path.join(dir, ".deus", "runs", state.runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(state), "utf-8");
}

void describe("conduct CLI flags", () => {
  void it("rejects every mode flag combined with --conduct", () => {
    const cases: string[][] = [
      ["--conduct", "--pipeline", "build", "task"],
      ["--conduct", "--direct", "task"],
      ["--conduct", "--agent", "build", "task"],
      ["--conduct", "--from-plan", "plan.json", "task"],
      ["--conduct", "--plan-only", "task"],
      ["--conduct", "--team-run", "--team-name", "team-one"],
      ["--conduct", "--swarm", "task"],
      ["--conduct", "--board"],
      ["--conduct", "--board-graph"],
      ["--conduct", "--board-task", "add"],
      ["--conduct", "--board-message", "hi", "--board-id", "bt-1"],
      ["--conduct", "--board-from-plan", "plan.json", "--team-name", "team-one"],
      ["--conduct", "--wake"],
      ["--conduct", "--wake-status"],
      ["--conduct", "--wake-register", "run-x"],
      ["--conduct", "--smoke"],
      ["--conduct", "--prune"],
      ["--conduct", "--mission", "mission.json", "task"],
    ];
    for (const args of cases) {
      const result = cli(args);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, /--conduct cannot be combined with/, args.join(" "));
    }
  });

  void it("requires --conduct or a conduct resume for --autonomy", () => {
    const dir = tempDir();
    const result = cli(["--cwd", dir, "--autonomy", "strict", "task"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--autonomy requires --conduct or a conduct resume/);
    assertNoService(result.stderr);
  });

  void it("accepts --autonomy on a waiting conduct resume and prints the question", () => {
    const dir = tempDir();
    writeRun(dir, runState(dir));

    const result = cli(["--cwd", dir, "--resume", "run-conduct1", "--autonomy", "strict"]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /Which database\?/);
    assert.match(result.stderr, /resume:.*--conduct --resume 'run-conduct1'/);
    assert.match(result.stderr, /answer:.*--answer/);
    assertNoService(result.stderr);
    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, ".deus", "runs", "run-conduct1", "run.json"), "utf-8"),
    ) as { conductor?: { autonomy?: string } };
    assert.equal(saved.conductor?.autonomy, "strict", "the explicit override is persisted");
  });

  void it("prints a shell-ask question on resume without an answer and keeps the waiting", () => {
    const dir = tempDir();
    writeRun(
      dir,
      runState(dir, {
        conductor: conductState({
          waiting: {
            id: "wait-1",
            question:
              'Shell-команда ждёт разрешения: npm test (request perm-1). Ответь --answer "разрешить" или "отклонить".',
            klass: 2,
            origin: "runner",
            reason: "shell-ask",
            requestId: "perm-1",
            command: "npm test",
            options: ["разрешить", "отклонить"],
            requestedAt: "2026-12-20T00:00:00.000Z",
          },
          pendingTurn: { promptId: "msg-turn-1", baseline: { cost: 0 } },
        }),
      }),
    );

    const result = cli(["--cwd", dir, "--resume", "run-conduct1"]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /npm test/);
    assert.match(result.stderr, /options:\s*разрешить \| отклонить/);
    assert.match(result.stderr, /answer:.*--answer/);
    assertNoService(result.stderr);
    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, ".deus", "runs", "run-conduct1", "run.json"), "utf-8"),
    ) as RunState;
    assert.equal(saved.conductor?.waiting?.requestId, "perm-1");
    assert.deepEqual(saved.conductor?.pendingTurn, {
      promptId: "msg-turn-1",
      baseline: { cost: 0 },
    });
  });

  void it("prints a spec-approval question on resume without an answer and keeps the waiting", () => {
    const dir = tempDir();
    writeRun(
      dir,
      runState(dir, {
        conductor: conductState({
          waiting: {
            id: "wait-1",
            question:
              "SPEC.md изменён дирижёром: принять? (hash-a → hash-b). " +
              "Внимание: «отклонить» откатит файл к последней принятой версии.",
            klass: 1,
            options: ["принять", "отклонить"],
            origin: "runner",
            reason: "spec-approval",
            file: "SPEC.md",
            hashBefore: "hash-a",
            hashAfter: "hash-b",
            requestedAt: "2026-12-20T00:00:00.000Z",
          },
        }),
      }),
    );

    const result = cli(["--cwd", dir, "--resume", "run-conduct1"]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /SPEC\.md изменён дирижёром/);
    assert.match(result.stderr, /options:\s*принять \| отклонить/);
    assert.match(result.stderr, /answer:.*--answer/);
    assertNoService(result.stderr);
    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, ".deus", "runs", "run-conduct1", "run.json"), "utf-8"),
    ) as RunState;
    assert.equal(saved.conductor?.waiting?.id, "wait-1");
    assert.equal(saved.conductor?.waiting?.hashAfter, "hash-b");
  });

  void it("refuses --answer after the spec-approval waiting was cleared", () => {
    const dir = tempDir();
    writeRun(
      dir,
      runState(dir, {
        status: "running",
        conductor: conductState({
          phase: "active",
          waiting: undefined,
          contractHashes: { spec: "hash-b", plan: "absent" },
        }),
      }),
    );

    const result = cli(["--cwd", dir, "--answer", "принять", "--run", "run-conduct1"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /run run-conduct1 is not waiting for an answer/);
    assertNoService(result.stderr);
  });

  void it("refuses a spec-approval checkpoint without hashes before the service", () => {
    const dir = tempDir();
    writeRun(
      dir,
      runState(dir, {
        conductor: conductState({
          waiting: {
            id: "wait-1",
            question: "SPEC.md changed: accept?",
            klass: 1,
            options: ["принять", "отклонить"],
            origin: "runner",
            reason: "spec-approval",
            file: "SPEC.md",
            requestedAt: "2026-12-20T00:00:00.000Z",
          },
        }),
      }),
    );

    const result = cli(["--cwd", dir, "--conduct", "--resume", "run-conduct1"]);

    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /invalid_checkpoint: waiting spec-approval requires hashBefore and hashAfter/,
    );
    assertNoService(result.stderr);
  });

  void it("refuses a shell-ask checkpoint without a command before the service", () => {
    const dir = tempDir();
    writeRun(
      dir,
      runState(dir, {
        conductor: conductState({
          waiting: {
            id: "wait-1",
            question: "Shell-команда ждёт разрешения: npm test (request perm-1)",
            klass: 2,
            origin: "runner",
            reason: "shell-ask",
            requestId: "perm-1",
            requestedAt: "2026-12-20T00:00:00.000Z",
          },
        }),
      }),
    );

    const result = cli(["--cwd", dir, "--conduct", "--resume", "run-conduct1"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /invalid_checkpoint: waiting shell-ask must carry a command/);
    assertNoService(result.stderr);
  });

  void it("refuses a pendingTurn without a prompt id before the service", () => {
    const dir = tempDir();
    writeRun(
      dir,
      runState(dir, {
        conductor: conductState({ pendingTurn: { promptId: "" } }),
      }),
    );

    const result = cli(["--cwd", dir, "--conduct", "--resume", "run-conduct1"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /invalid_checkpoint: pendingTurn must carry a non-empty promptId/);
    assertNoService(result.stderr);
  });

  void it("treats --run as the --resume alias", () => {
    const dir = tempDir();
    writeRun(dir, runState(dir));

    const same = cli(["--cwd", dir, "--run", "run-conduct1", "--resume", "run-conduct1"]);
    assert.equal(same.code, 2);

    const different = cli(["--cwd", dir, "--run", "run-conduct1", "--resume", "run-other"]);
    assert.equal(different.code, 1);
    assert.match(different.stderr, /--run and --resume must name the same run/);
  });

  void it("requires a run id for --answer", () => {
    const result = cli(["--conduct", "--answer", "yes"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--answer requires --run <runId>/);
  });

  void it("refuses --conduct/--answer on a non-conduct run", () => {
    const dir = tempDir();
    writeRun(dir, runState(dir, { runId: "run-build1", pipeline: "build", conductor: undefined }));

    for (const args of [
      ["--conduct", "--resume", "run-build1"],
      ["--answer", "yes", "--run", "run-build1"],
    ]) {
      const result = cli(["--cwd", dir, ...args]);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, /run run-build1 is not a conduct run/);
      assertNoService(result.stderr);
    }
  });

  void it("refuses --answer when the conduct checkpoint is not waiting", () => {
    const dir = tempDir();
    writeRun(
      dir,
      runState(dir, {
        status: "running",
        conductor: conductState({ phase: "active", waiting: undefined }),
      }),
    );

    const result = cli(["--cwd", dir, "--answer", "yes", "--run", "run-conduct1"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /run run-conduct1 is not waiting for an answer/);
    assertNoService(result.stderr);
  });

  void it("refuses a conduct checkpoint with a broken conductor state", () => {
    const dir = tempDir();
    writeRun(dir, runState(dir, { conductor: conductState({ version: 2 as never }) }));

    const result = cli(["--cwd", dir, "--conduct", "--resume", "run-conduct1"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /invalid_checkpoint: unsupported conductor version: 2/);
    assertNoService(result.stderr);
  });

  void it("refuses --max-cost for an unpriced conductor model before lock and worktree", () => {
    const dir = tempDir();
    const result = cli([
      "--cwd",
      dir,
      "--conduct",
      "--max-cost",
      "1",
      "--model",
      "subq/subq-savant-1.4#max",
      "task",
    ]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /subq\/subq-savant-1\.4#max/);
    assert.match(result.stderr, /drop --max-cost/);
    assertNoService(result.stderr);
    assert.equal(
      fs.existsSync(path.join(dir, ".deus", "worktrees")),
      false,
      "no worktree is prepared for a capped run that cannot be priced",
    );
  });
});

// ---------------------------------------------------------------------------
// finalization: apply/merge outcome, final gate and the run card
// ---------------------------------------------------------------------------

interface BoardOp {
  op: string;
  args: unknown[];
}

interface FinalBoard extends ConductBoard {
  ops: BoardOp[];
  statuses: Map<string, string>;
}

/** A board that applies its own transitions, so the finalizer sees real states. */
function finalBoard(initial: Record<string, string> = {}): FinalBoard {
  const ops: BoardOp[] = [];
  const statuses = new Map(Object.entries(initial));
  let seq = 0;
  const board: FinalBoard = {
    ops,
    statuses,
    getTeamByName: (name) => {
      ops.push({ op: "getTeamByName", args: [name] });
      return { teamId: "team-1", status: "active" };
    },
    createTeam: (input) => {
      ops.push({ op: "createTeam", args: [input] });
      return { teamId: "team-1" };
    },
    createTask: (input) => {
      ops.push({ op: "createTask", args: [input] });
      seq += 1;
      const id = `bt-run-${seq}`;
      statuses.set(id, "backlog");
      return { boardTaskId: id };
    },
    claim: (taskId, actor) => {
      ops.push({ op: "claim", args: [taskId, actor] });
      statuses.set(taskId, "claimed");
      return { claimToken: "tok" };
    },
    start: (taskId, claimToken, executionRef) => {
      ops.push({ op: "start", args: [taskId, claimToken, executionRef] });
      statuses.set(taskId, "running");
    },
    submit: (taskId, claimToken, verification, result) => {
      ops.push({ op: "submit", args: [taskId, claimToken, verification, result] });
      statuses.set(taskId, "review");
    },
    accept: (taskId, actor) => {
      ops.push({ op: "accept", args: [taskId, actor] });
      statuses.set(taskId, "done");
    },
    block: (taskId, actor, reason, claimToken) => {
      ops.push({ op: "block", args: [taskId, actor, reason, claimToken] });
      statuses.set(taskId, "blocked");
    },
    cancel: (taskId, actor, claimToken) => {
      ops.push({ op: "cancel", args: [taskId, actor, claimToken] });
      statuses.set(taskId, "cancelled");
    },
    addMessage: (taskId, actor, text) => {
      ops.push({ op: "addMessage", args: [taskId, actor, text] });
    },
    retry: (taskId, actor) => {
      ops.push({ op: "retry", args: [taskId, actor] });
      statuses.set(taskId, "backlog");
    },
    getTask: (taskId) => {
      const status = statuses.get(taskId);
      return status === undefined ? undefined : { boardTaskId: taskId, status };
    },
    closeTeam: (teamId, actor) => {
      ops.push({ op: "closeTeam", args: [teamId, actor] });
      return { teamId };
    },
  };
  return board;
}

function childState(id: string, status: ConductChild["status"]): ConductChild {
  return {
    id,
    boardTaskId: `bt-${id}`,
    agent: "build",
    mode: "change",
    status,
    generation: 1,
    sessionID: `ses-${id}`,
  };
}

function gate(
  status: GateResult["status"],
  overrides: Partial<GateResult> = {},
): GateResult {
  return { status, checks: [], durationMs: 1, ...overrides };
}

const mergedApply = { status: "merged" as const, branch: "deus/run-conduct1", commit: "abc123" };

/** A succeeded conduct state that already went through apply. */
function finalState(
  dir: string,
  state: Partial<RunState> = {},
  conductor: Partial<ConductorState> = {},
): RunState {
  return runState(dir, {
    status: "succeeded",
    worktree: true,
    baseCommit: "base-commit",
    baseline: gate("passed"),
    apply: mergedApply,
    conductor: conductState({ phase: "done", waiting: undefined, ...conductor }),
    ...state,
  });
}

interface FinalizeOutcome {
  exitCode: number;
  board: FinalBoard;
  gateCalls: number;
  runDir: string;
  state: RunState;
}

async function finalize(options: {
  dir: string;
  state: RunState;
  board?: FinalBoard;
  gate?: GateResult | (() => Promise<GateResult>);
  head?: string | undefined;
  checks?: CheckCommand[];
}): Promise<FinalizeOutcome> {
  const board = options.board ?? finalBoard();
  const runDir = path.join(options.dir, ".deus", "runs", options.state.runId);
  fs.mkdirSync(runDir, { recursive: true });
  let gateCalls = 0;
  const gateValue = options.gate;
  const gateFn: () => Promise<GateResult> =
    typeof gateValue === "function" ? gateValue : async () => gateValue ?? gate("passed");
  const result = await finalizeConductRun({
    runId: options.state.runId,
    projectDir: options.dir,
    runDir,
    state: options.state,
    checks: options.checks ?? [{ name: "test", command: "true" }],
    timeoutMs: 5_000,
    board,
    mergeCommand: options.state.apply?.mergeCommand,
    gate: async () => {
      gateCalls += 1;
      return gateFn();
    },
    head: () => ("head" in options ? options.head : "merged-head"),
    log: () => undefined,
  });
  return { exitCode: result.exitCode, board, gateCalls, runDir, state: options.state };
}

void describe("conduct finalization", () => {
  void it("merged run with a passed final gate exits 0, accepts the run card and closes the team", async () => {
    const dir = tempDir();
    const board = finalBoard();
    const state = finalState(dir, {}, { children: [childState("child-1", "done")] });

    const out = await finalize({ dir, state, board, gate: gate("passed") });

    assert.equal(out.exitCode, 0);
    assert.equal(out.gateCalls, 1);
    assert.equal(state.conductor?.finalGate?.status, "passed");
    const runCard = state.conductor?.runCardId;
    assert.ok(runCard);
    assert.equal(board.statuses.get(runCard), "done");
    assert.ok(board.ops.some((op) => op.op === "accept" && op.args[0] === runCard));
    assert.ok(
      board.ops.some((op) => op.op === "start" && op.args[2] === `conduct/${state.runId}`),
      "the run card execution ref is unique per run, not a shared constant",
    );
    assert.ok(board.ops.some((op) => op.op === "closeTeam"));
    // The verdict is durable: run.json keeps it and the report exists.
    const saved = JSON.parse(
      fs.readFileSync(path.join(out.runDir, "run.json"), "utf-8"),
    ) as RunState;
    const savedGate = saved.conductor?.finalGate;
    assert.ok(savedGate && savedGate.status === "passed");
    assert.ok(savedGate.report);
    assert.ok(fs.existsSync(path.join(dir, savedGate.report)));
  });

  void it("masks a pre-existing failure with the baseline", async () => {
    const dir = tempDir();
    const failedCheck = {
      name: "test",
      command: "npm test",
      status: "failed" as const,
      exitCode: 1,
      durationMs: 1,
      output: "boom",
    };
    const state = finalState(dir, { baseline: gate("failed", { checks: [failedCheck] }) });

    const out = await finalize({
      dir,
      state,
      gate: gate("failed", { checks: [failedCheck] }),
    });

    assert.equal(out.state.conductor?.finalGate?.status, "passed");
    assert.equal(out.exitCode, 0);
  });

  void it("a failed final gate exits 1, writes the report and does not accept the run card", async () => {
    const dir = tempDir();
    const board = finalBoard();

    const out = await finalize({ dir, state: finalState(dir), board, gate: gate("failed") });

    assert.equal(out.exitCode, 1);
    const runCard = out.state.conductor?.runCardId;
    assert.ok(runCard);
    assert.equal(board.statuses.get(runCard), "cancelled");
    assert.equal(board.ops.some((op) => op.op === "accept"), false);
    assert.ok(board.ops.some((op) => op.op === "closeTeam"));
    const finalGate = out.state.conductor?.finalGate;
    assert.ok(finalGate && finalGate.status === "failed");
    assert.ok(finalGate.report);
    assert.ok(fs.existsSync(path.join(dir, finalGate.report)));
  });

  void it("skips the final gate when HEAD did not move and still exits 0", async () => {
    const dir = tempDir();
    const board = finalBoard();

    const out = await finalize({ dir, state: finalState(dir), board, head: "base-commit" });

    assert.equal(out.gateCalls, 0);
    assert.equal(out.state.conductor?.finalGate?.status, "skipped");
    assert.equal(out.exitCode, 0);
    const runCard = out.state.conductor?.runCardId;
    assert.ok(runCard);
    assert.equal(board.statuses.get(runCard), "done");
  });

  void it("skips the final gate without a recorded baseline and still exits 0", async () => {
    const dir = tempDir();
    const board = finalBoard();

    const out = await finalize({
      dir,
      state: finalState(dir, { baseline: undefined }),
      board,
    });

    assert.equal(out.gateCalls, 0);
    const finalGate = out.state.conductor?.finalGate;
    assert.equal(finalGate?.status, "skipped");
    assert.equal(
      finalGate?.status === "skipped" ? finalGate.reason : undefined,
      "no run baseline",
    );
    assert.equal(out.exitCode, 0);
  });

  void it("stops before the final gate when SPEC.md changed after apply", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v1");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
    const hashes = hashContract(dir);
    const board = finalBoard();
    const state = finalState(dir, {}, { contractHashes: hashes });
    // The contract moves between apply and the final gate.
    fs.writeFileSync(path.join(dir, "SPEC.md"), "v2");

    const out = await finalize({ dir, state, board, gate: gate("passed") });

    assert.equal(out.gateCalls, 0, "the final gate does not run on a changed contract");
    assert.equal(out.exitCode, 2);
    assert.equal(state.status, "waiting");
    assert.equal(state.conductor?.finalGate, undefined);
    const waiting = state.conductor?.waiting;
    assert.equal(waiting?.origin, "runner");
    assert.equal(waiting?.reason, "contract-changed");
    assert.match(waiting?.question ?? "", /SPEC\.md/);
    assert.equal(board.ops.some((op) => op.op === "accept"), false);
    assert.equal(board.ops.some((op) => op.op === "closeTeam"), false);
    const saved = JSON.parse(
      fs.readFileSync(path.join(out.runDir, "run.json"), "utf-8"),
    ) as RunState;
    assert.equal(saved.status, "waiting");
    assert.equal(saved.conductor?.waiting?.reason, "contract-changed");
  });

  void it("a pending merge exits 2, blocks the run card and keeps the team active", async () => {
    const dir = tempDir();
    const board = finalBoard();
    const command = 'git -C "/p" merge --no-ff deus/run-conduct1';
    const state = finalState(dir, {
      apply: { status: "branch", branch: "deus/run-conduct1", mergeCommand: command },
    });

    const out = await finalize({ dir, state, board });

    assert.equal(out.exitCode, 2);
    assert.equal(out.gateCalls, 0);
    const runCard = out.state.conductor?.runCardId;
    assert.ok(runCard);
    assert.equal(board.statuses.get(runCard), "blocked");
    assert.equal(board.ops.some((op) => op.op === "closeTeam"), false);
    const note = board.ops.find((op) => op.op === "addMessage");
    assert.match(String(note?.args[2]), /merge pending/);
    assert.match(String(note?.args[2]), /merge --no-ff deus\/run-conduct1/);
  });

  void it("a waiting checkpoint notes the question and keeps the team active", async () => {
    const dir = tempDir();
    const board = finalBoard();
    const state = runState(dir, {
      status: "waiting",
      conductor: conductState(),
    });

    const out = await finalize({ dir, state, board });

    assert.equal(out.exitCode, 2);
    assert.equal(out.gateCalls, 0);
    assert.equal(board.ops.some((op) => op.op === "closeTeam"), false);
    assert.equal(board.ops.some((op) => op.op === "block"), false);
    const note = board.ops.find((op) => op.op === "addMessage");
    assert.match(String(note?.args[2]), /waiting: Which database\?/);
  });

  void it("a failed run cancels the run card and the parked child card, then closes the team", async () => {
    const dir = tempDir();
    const board = finalBoard({ "bt-child-1": "review", "bt-child-2": "done" });
    const state = finalState(
      dir,
      { status: "failed", error: "boom", apply: undefined },
      {
        phase: "failed",
        children: [childState("child-1", "idle"), childState("child-2", "done")],
      },
    );

    const out = await finalize({ dir, state, board });

    assert.equal(out.exitCode, 1);
    const runCard = out.state.conductor?.runCardId;
    assert.ok(runCard);
    assert.equal(board.statuses.get(runCard), "cancelled");
    assert.equal(board.statuses.get("bt-child-1"), "cancelled");
    assert.equal(board.statuses.get("bt-child-2"), "done", "a done child card stays done");
    assert.ok(board.ops.some((op) => op.op === "closeTeam"));
    const note = board.ops.find((op) => op.op === "addMessage");
    assert.match(String(note?.args[2]), /run failed: boom/);
  });

  void it("an in-place run skips apply and the final gate, and still closes the run card", async () => {
    const dir = tempDir();
    const board = finalBoard();
    const state = finalState(dir, { worktree: false, apply: undefined, baseCommit: undefined });

    const out = await finalize({ dir, state, board });

    assert.equal(out.exitCode, 0);
    assert.equal(out.gateCalls, 0);
    const runCard = out.state.conductor?.runCardId;
    assert.ok(runCard);
    assert.equal(board.statuses.get(runCard), "done");
    assert.ok(board.ops.some((op) => op.op === "closeTeam"));
  });

  void it("refuses exit 0 while a child is still open (no accept, no team close)", async () => {
    const dir = tempDir();
    const board = finalBoard({ "bt-child-1": "running" });
    const state = finalState(dir, {}, { children: [childState("child-1", "running")] });

    const out = await finalize({ dir, state, board, gate: gate("passed") });

    assert.equal(out.exitCode, 1);
    assert.equal(board.ops.some((op) => op.op === "accept"), false);
    assert.equal(board.ops.some((op) => op.op === "closeTeam"), false);
  });
});
