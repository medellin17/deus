import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";

import { printHumanResult, printStackProgress, stackExitCode, stackResumeCommand } from "../../v2/cli.ts";
import { PLAN_FANOUT_ACCENTS } from "../../v2/plan-fanout.ts";
import type { RunState, StepExecution } from "../../v2/types.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-stack-"));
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

function state(status: RunState["status"], projectDir = tempDir()): RunState {
  return {
    version: 1,
    runId: "run-stack",
    projectDir,
    workDir: projectDir,
    worktree: false,
    pipeline: "stack",
    task: "Build it",
    model: "opencode-go/deepseek-v4.1-flash#max",
    status,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    steps: [],
  };
}

void describe("stack CLI", () => {
  void it("prints plan fan-out progress through printStackProgress", () => {
    const lines: string[] = [];
    const mocked = mock.method(console, "error", (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const okResult = {
      status: "succeeded" as const,
      durationMs: 12_000,
      cost: 0.0042,
      costEstimated: true,
      costKnown: true,
    };
    try {
      printStackProgress({
        type: "plan-fanout-node-start",
        index: 0,
        n: 3,
        accent: "",
        stepId: "plan-g1-node-0",
      });
      printStackProgress({
        type: "plan-fanout-node-end",
        index: 0,
        n: 3,
        accent: "",
        valid: true,
        result: okResult,
      });
      printStackProgress({
        type: "plan-fanout-node-end",
        index: 1,
        n: 3,
        accent: PLAN_FANOUT_ACCENTS[1],
        valid: false,
        invalidReason: "not json",
        result: okResult,
      });
      printStackProgress({
        type: "plan-fanout-node-end",
        index: 2,
        n: 3,
        accent: PLAN_FANOUT_ACCENTS[2],
        valid: false,
        result: { status: "failed", error: "boom", durationMs: 12_000, costKnown: false },
      });
      printStackProgress({ type: "plan-fanout-judge", result: okResult });
      printStackProgress({
        type: "plan-fanout-selected",
        winner: 1,
        n: 3,
        score: 17,
        maxScore: 20,
        tieBreak: "unique",
      });
    } finally {
      mocked.mock.restore();
    }
    assert.deepEqual(lines, [
      "[stack] plan candidate 1/3 — accent: none",
      "[stack] plan candidate 1/3 — ok (12s, ~$0.0042)",
      "[stack] plan candidate 2/3 — invalid: not json (12s, ~$0.0042)",
      "[stack] plan candidate 3/3 — failed: boom (12s, unknown)",
      "[stack] plan judge — ok (12s, ~$0.0042)",
      "[stack] plan selected — candidate 2 (score 17/20, tie-break unique)",
    ]);
  });

  void it("returns exit 2 for waiting or blocked human checkpoints", () => {
    assert.equal(stackExitCode(state("waiting")), 2);
    assert.equal(stackExitCode(state("blocked")), 2);
    assert.equal(stackExitCode(state("succeeded")), 0);
    assert.equal(stackExitCode(state("succeeded"), true), 2);
    assert.equal(stackExitCode(state("failed")), 1);
    assert.equal(stackExitCode(state("interrupted")), 1);
  });

  void it("rejects stack modes that cannot honor the stack contract", () => {
    for (const args of [
      ["--pipeline", "stack", "--plan-only", "task"],
      ["--pipeline", "stack", "--from-plan", "plan.json", "task"],
      ["--pipeline", "stack", "--direct", "--agent", "build", "task"],
      ["--pipeline", "stack", "--agent", "build", "task"],
    ]) {
      const result = cli(args);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /--pipeline stack cannot be combined with/);
      assert.doesNotMatch(result.stderr, /service|session/i);
    }
  });

  void it("rejects incompatible flags when deus.json selects stack", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ pipeline: "stack" }),
      "utf-8",
    );

    const planOnly = cli(["--cwd", dir, "--plan-only", "task"]);
    assert.equal(planOnly.code, 1);
    assert.match(
      planOnly.stderr,
      /--plan-only cannot be used when deus\.json selects the stack pipeline/,
    );
    assert.doesNotMatch(planOnly.stderr, /service|session/i);

    const agent = cli(["--cwd", dir, "--agent", "build", "task"]);
    assert.equal(agent.code, 1);
    assert.match(agent.stderr, /--pipeline stack cannot be combined with --agent/);
    assert.doesNotMatch(agent.stderr, /service|session/i);
  });

  void it("prints an executable approve/resume command with quoted paths", () => {
    const projectDir = path.join(tempDir(), "project with 'quote'");
    const checkpoint = state("waiting", projectDir);
    checkpoint.modelExplicit = true;
    checkpoint.stack = {
      version: 1,
      phase: "awaiting_spec",
      agents: {
        architect: "architect",
        planner: "planner",
        reviewer: "reviewer",
        implementer: "implementer",
        verifier: "verifier",
      },
      spec: { path: "SPEC.md", hash: "a".repeat(64) },
      questions: [],
    };
    const command = stackResumeCommand(checkpoint, "/tmp/deus cli.ts");

    assert.match(command, /--import tsx/);
    assert.match(command, /--pipeline stack/);
    assert.match(
      command,
      /--resume 'run-stack' --model 'opencode-go\/deepseek-v4\.1-flash#max' --approve-spec/,
    );
    assert.match(command, /project with '"'"'quote'"'"'/);
    assert.match(command, /\/tmp\/deus cli\.ts/);
  });

  void it("omits --approve-spec after the SPEC was already approved", () => {
    const dir = tempDir();
    const checkpoint = state("blocked", dir);
    checkpoint.modelExplicit = true;
    checkpoint.stack = {
      version: 1,
      phase: "planning",
      agents: {
        architect: "architect",
        planner: "planner",
        reviewer: "reviewer",
        implementer: "implementer",
        verifier: "verifier",
      },
      spec: { path: "SPEC.md", hash: "a".repeat(64) },
      questions: [],
      approval: { hash: "a".repeat(64), approvedAt: "2026-11-29T00:00:00.000Z" },
      planRework: 0,
    };

    const command = stackResumeCommand(checkpoint, "/tmp/deus cli.ts");
    assert.match(command, /--resume 'run-stack' --model 'opencode-go\/deepseek-v4\.1-flash#max'/);
    assert.doesNotMatch(command, /--approve-spec/);
  });

  void it("rejects --approve-spec without --resume before service discovery", () => {
    const result = cli(["--approve-spec", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--approve-spec requires --resume/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("rejects approval for a non-stack checkpoint before service discovery", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-build");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run.json"),
      JSON.stringify({ ...state("waiting", dir), runId: "run-build", pipeline: "build" }),
      "utf-8",
    );

    const result = cli(["--cwd", dir, "--resume", "run-build", "--approve-spec"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /only valid for a stack pipeline/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("rejects dynamic stepModels for stack before service discovery", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ stepModels: { discover: "provider/model" } }),
      "utf-8",
    );

    const result = cli(["--cwd", dir, "--pipeline", "stack", "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /stepModels is not supported for pipeline "stack"/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("prints status, structured verdict and the exact resume command", () => {
    const capture = (result: { runDir: string; state: RunState }): string => {
      const lines: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      };
      try {
        printHumanResult(result);
      } finally {
        console.error = original;
      }
      return lines.join("\n");
    };

    const waiting = state("waiting");
    waiting.stack = {
      version: 1,
      phase: "awaiting_spec",
      agents: {
        architect: "architect",
        planner: "planner",
        reviewer: "reviewer",
        implementer: "implementer",
        verifier: "verifier",
      },
      spec: { path: "SPEC.md", hash: "a".repeat(64) },
      questions: ["Which contract?"],
    };
    const waitingOutput = capture({ runDir: "/tmp/run-waiting", state: waiting });
    assert.match(waitingOutput, /status:   waiting/);
    assert.match(waitingOutput, /stack:    awaiting_spec/);
    assert.match(waitingOutput, /questions: 1/);
    assert.match(waitingOutput, /Which contract\?/);
    assert.match(waitingOutput, /resume:.*--resume 'run-stack' --approve-spec/);
    assert.match(waitingOutput, /artifacts: \/tmp\/run-waiting/);

    const now = "2026-11-29T00:00:00.000Z";
    const verified: StepExecution = {
      stepId: "verify-card-one",
      agent: "verifier",
      role: "verifier",
      sessionID: "ses-verify",
      status: "succeeded",
      text: "verified",
      transcript: "verified",
      verdict: { verdict: "pass", defect: "none", findings: [], evidence: ["gate passed"] },
      startedAt: now,
      endedAt: now,
      durationMs: 1,
      permissionDecisions: [],
    };
    const succeeded = state("succeeded");
    succeeded.plan = [{ id: "card-one", agent: "implementer", mode: "change", task: "do it" }];
    succeeded.steps = [verified];
    succeeded.stack = {
      version: 1,
      phase: "implementing",
      agents: {
        architect: "architect",
        planner: "planner",
        reviewer: "reviewer",
        implementer: "implementer",
        verifier: "verifier",
      },
      spec: { path: "SPEC.md", hash: "a".repeat(64) },
      questions: [],
      approval: { hash: "a".repeat(64), approvedAt: now },
      plan: { path: "PLAN.md", hash: "b".repeat(64) },
      planRework: 0,
      acceptedAt: now,
      currentCard: 0,
      cardRework: 0,
      gateAttempt: 0,
    };
    const succeededOutput = capture({ runDir: "/tmp/run-done", state: succeeded });
    assert.match(succeededOutput, /status:   succeeded/);
    assert.match(succeededOutput, /verdict:  pass \(0 finding\(s\)\)/);
    assert.match(succeededOutput, /card:     1\/1/);
    assert.match(succeededOutput, /resume:.*--resume 'run-stack'/);
    assert.doesNotMatch(succeededOutput, /--approve-spec/);
  });

  void it("documents stack and approval flags in help", () => {
    const result = cli(["--help"]);

    assert.equal(result.code, 0);
    assert.match(result.stdout, /build, fix, audit, auto, stack/);
    assert.match(result.stdout, /--approve-spec/);
    assert.match(result.stdout, /--pipeline stack --resume <runId>/);
    assert.match(result.stdout, /0  success/);
    assert.match(result.stdout, /2  human checkpoint/);
    assert.match(result.stdout, /1  failed or interrupted/);
  });
});
