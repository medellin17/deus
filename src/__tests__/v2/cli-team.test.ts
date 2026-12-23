import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  discoverTeamAgentsWithRetry,
  finalGateLine,
  formatCost,
  teamResumeCommand,
  teamRunFlags,
  teamRunIdFor,
  teamSummaryLine,
} from "../../v2/cli.ts";
import { openBoard } from "../../v2/board.ts";
import type { FinalGateVerdict } from "../../v2/final-gate.ts";
import { teamExitCode, type TeamRunResult } from "../../v2/team.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-team-"));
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

function git(cwd: string, ...args: string[]): string {
  return spawnSync("git", args, { cwd, encoding: "utf-8" }).stdout.trim();
}

function makeRepo(): string {
  const dir = tempDir();
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "deus-test");
  git(dir, "config", "user.email", "deus@example.com");
  fs.writeFileSync(path.join(dir, "readme.md"), "base\n", "utf-8");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function summary(overrides: Partial<TeamRunResult>): TeamRunResult {
  return {
    runId: "run-test",
    tasks: [],
    merged: 0,
    review: 0,
    blocked: 0,
    errors: 0,
    skipped: 0,
    waiting: 0,
    awaitingSpec: 0,
    rounds: 0,
    leadCost: 0,
    leadCostKnown: true,
    costKnown: true,
    costCapped: false,
    cost: 0,
    ...overrides,
  };
}

void describe("teamExitCode", () => {
  void it("returns 0 when everything merged or there was nothing to do", () => {
    assert.equal(teamExitCode(summary({ merged: 2 })), 0);
    assert.equal(teamExitCode(summary({ skipped: 3 })), 0);
  });

  void it("treats an interrupted run as work left, not as success", () => {
    const interrupted = summary({
      skipped: 1,
      tasks: [
        {
          boardTaskId: "bt-1",
          title: "left over",
          status: "skipped",
          reason: "interrupted",
        },
      ],
    });
    assert.equal(teamExitCode(interrupted), 2);
  });

  void it("returns 2 when work is left for a human", () => {
    assert.equal(teamExitCode(summary({ merged: 1, review: 1 })), 2);
    assert.equal(teamExitCode(summary({ blocked: 1 })), 2);
  });

  void it("returns 1 when the runner itself failed", () => {
    assert.equal(teamExitCode(summary({ errors: 1, review: 1 })), 1);
  });

  void it("returns exit 2 for an unverified final gate and 1 for errors", () => {
    const failed: FinalGateVerdict = {
      status: "failed",
      baselineHead: "abc123",
      head: "def456",
      error: "boom",
      failedChecks: ["test"],
    };
    assert.equal(teamExitCode(summary({ merged: 1, review: 0, finalGate: failed })), 1);
    assert.equal(teamExitCode(summary({ errors: 1, finalGate: failed })), 1);

    assert.equal(
      teamExitCode(summary({ finalGate: { status: "skipped", reason: "no run baseline" } })),
      2,
    );
    assert.equal(
      teamExitCode(
        summary({ merged: 1, finalGate: { status: "skipped", reason: "run interrupted" } }),
      ),
      2,
    );
    // Runner errors still win over an unverified tree.
    assert.equal(
      teamExitCode(
        summary({ errors: 1, finalGate: { status: "skipped", reason: "run interrupted" } }),
      ),
      1,
    );
    assert.equal(
      teamExitCode(summary({ merged: 0, finalGate: { status: "skipped", reason: "head unchanged" } })),
      0,
    );
    assert.equal(
      teamExitCode(
        summary({ finalGate: { status: "passed", baselineHead: "abc123", head: "def456" } }),
      ),
      0,
    );
  });

  void it("returns 2 when a task waits for a human spec", () => {
    assert.equal(teamExitCode(summary({ awaitingSpec: 1 })), 2);
    // A pause must not mask a runner error or the cost cap.
    assert.equal(teamExitCode(summary({ awaitingSpec: 1, errors: 1 })), 1);
    assert.equal(teamExitCode(summary({ awaitingSpec: 1, costCapped: true })), 1);
  });
});

void describe("finalGateLine", () => {
  void it("formats the final gate line with and without a report", () => {
    const report = ".deus/runs/run-test/final-gate.json";
    const passed: FinalGateVerdict = {
      status: "passed",
      baselineHead: "abc1234567890",
      head: "def4567890abc",
      report,
    };
    assert.equal(
      finalGateLine(passed),
      `final-gate: pass baseline=abc1234 head=def4567 report=${report}`,
    );
    assert.equal(
      finalGateLine({ status: "passed", baselineHead: "abc1234567890", head: "def4567890abc" }),
      "final-gate: pass baseline=abc1234 head=def4567",
    );

    const failed: FinalGateVerdict = {
      status: "failed",
      baselineHead: "abc1234567890",
      head: "def4567890abc",
      error: "readme check failed",
      failedChecks: ["readme", "lint"],
      report,
    };
    assert.equal(
      finalGateLine(failed),
      `final-gate: fail — readme check failed; failed=readme,lint; report=${report}`,
    );
    const { report: _dropped, ...failedWithoutReport } = failed;
    assert.equal(
      finalGateLine(failedWithoutReport),
      "final-gate: fail — readme check failed; failed=readme,lint",
    );
    assert.equal(finalGateLine(failed).includes(report), true);
  });

  void it("prints no final gate line for a skipped gate", () => {
    assert.equal(finalGateLine({ status: "skipped", reason: "head unchanged" }), "");
    assert.equal(finalGateLine(undefined), "");
  });
});

void describe("teamSummaryLine", () => {
  void it("prints the awaiting_spec count on stdout", () => {
    const line = teamSummaryLine(summary({ awaitingSpec: 2, waiting: 1, merged: 1 }));
    assert.match(line, /awaiting_spec=2/);
    assert.match(line, /waiting=1/);
  });
});

void describe("formatCost", () => {
  void it("prints unknown instead of a fabricated zero", () => {
    assert.equal(formatCost(undefined, false, false), "unknown");
    assert.equal(formatCost(0, false, false), "unknown");
    assert.equal(formatCost(undefined, false, true), "unknown");
    assert.equal(formatCost(0, false, true), "$0.0000");
    assert.equal(formatCost(0.1, true, true), "~$0.1000");
  });
});

void describe("teamRunFlags", () => {
  const base = {
    teamAutoLead: true,
    teamMaxRounds: 4,
    maxCostExplicit: false,
    maxCost: undefined,
    noMaxCost: false,
    teamParallel: 2,
    teamMaxAttempts: 5,
    teamKeepWorktrees: true,
    teamTasks: "bt-1, bt-2",
    agent: "fixer",
    boardActor: "lead",
    modelExplicit: false,
  };

  void it("passes the auto-lead flags to the runner instead of dropping them", () => {
    assert.deepEqual(teamRunFlags(base, { maxCost: 1.5 }), {
      autoLead: true,
      maxRounds: 4,
      maxCost: 1.5,
      maxParallel: 2,
      maxAttempts: 5,
      keepWorktrees: true,
      taskIds: ["bt-1", "bt-2"],
      agent: "fixer",
      actor: "lead",
      modelExplicit: false,
    });
  });

  void it("forwards the explicit-model marker so task overrides cannot win", () => {
    assert.equal(teamRunFlags({ ...base, modelExplicit: true }, {}).modelExplicit, true);
  });

  void it("lets an explicit --max-cost win over deus.json", () => {
    const flags = teamRunFlags({ ...base, maxCostExplicit: true, maxCost: 0.25 }, { maxCost: 9 });
    assert.equal(flags.maxCost, 0.25);
  });

  void it("lets --no-max-cost override both CLI and deus.json caps", () => {
    const flags = teamRunFlags(
      { ...base, noMaxCost: true, maxCostExplicit: true, maxCost: 0 },
      { maxCost: 9 },
    );
    assert.equal(flags.maxCost, undefined);
  });

  void it("leaves the task list undefined when the flag is absent", () => {
    assert.equal(teamRunFlags({ ...base, teamTasks: undefined }, {}).taskIds, undefined);
  });
});

void describe("cost cap CLI preflight", () => {
  void it("rejects an unknown model before service discovery or a session", () => {
    const result = cli([
      "--cwd",
      tempDir(),
      "--model",
      "unknown/model",
      "--max-cost",
      "0.1",
      "--no-worktree",
      "task",
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /cost is unknown for model unknown\/model/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("starts no work for --max-cost 0 even with a free model", () => {
    const result = cli([
      "--cwd",
      tempDir(),
      "--model",
      "opencode-go/hungerg-free",
      "--max-cost",
      "0",
      "--no-worktree",
      "task",
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--max-cost 0 starts no work/);
  });

  void it("documents --no-max-cost", () => {
    const result = cli(["--help"]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /--no-max-cost/);
  });
});

void describe("team-run CLI guards", () => {
  void it("requires a team name", () => {
    const result = cli(["--team-run", "--cwd", tempDir()]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: --team-run requires --team-name/);
  });

  void it("refuses flags that would silently change the meaning of the run", () => {
    const dir = tempDir();
    for (const flag of [["--no-merge"], ["--json"], ["--cleanup"], ["--direct"], ["--no-gate"]]) {
      const result = cli(["--team-run", "--team-name", "coding", ...flag, "--cwd", dir]);
      assert.equal(result.code, 1, `${flag.join(" ")} should be rejected`);
      assert.match(result.stderr, /error: invalid_input: --team-run cannot be combined with/);
    }
  });

  void it("validates the parallel limit", () => {
    const dir = tempDir();
    assert.match(
      cli(["--team-run", "--team-name", "coding", "--team-parallel", "0", "--cwd", dir]).stderr,
      /--team-parallel must be a positive integer/,
    );
    assert.match(
      cli(["--team-run", "--team-name", "coding", "--team-parallel", "9", "--cwd", dir]).stderr,
      /--team-parallel must not exceed 8/,
    );
  });

  void it("validates the attempt limit", () => {
    const dir = tempDir();
    const result = cli([
      "--team-run",
      "--team-name",
      "coding",
      "--team-max-attempts",
      "0",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--team-max-attempts must be a positive integer/);
  });

  void it("rejects an empty task list", () => {
    const dir = tempDir();
    const result = cli(["--team-run", "--team-name", "coding", "--team-tasks", " , ", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--team-tasks must list at least one board task id/);
  });

  void it("validates the auto-lead flags", () => {
    const dir = tempDir();
    assert.match(
      cli(["--team-auto-lead", "--cwd", dir]).stderr,
      /--team-auto-lead is only valid with --team-run/,
    );
    assert.match(
      cli(["--team-run", "--team-name", "coding", "--team-max-rounds", "0", "--cwd", dir]).stderr,
      /--team-max-rounds must be an integer between 1 and 9/,
    );
    assert.match(
      cli(["--team-run", "--team-name", "coding", "--team-max-rounds", "10", "--cwd", dir]).stderr,
      /--team-max-rounds must be an integer between 1 and 9/,
    );
    assert.match(
      cli(["--team-run", "--team-name", "coding", "--team-max-rounds", "3", "--cwd", dir]).stderr,
      /--team-max-rounds requires --team-auto-lead/,
    );
  });

  void it("rejects an unknown selected task before any live client call", () => {
    const dir = makeRepo();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      `${JSON.stringify({ checks: { readme: "test -f readme.md" } })}\n`,
      "utf-8",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "config");
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);

    const board = openBoard(dir);
    const team = board.getTeamByName("coding");
    assert.ok(team);
    const task = board.createTask({
      teamId: team.teamId,
      title: "stack on cli",
      goal: "g",
      actor: "lead",
      flow: "stack",
    });
    board.close();

    // Hermetic: the stack selection is validated from the board before the
    // live client is created, so this never opens a session even when global
    // stack roles exist.
    const result = cli([
      "--team-run",
      "--team-name",
      "coding",
      "--team-tasks",
      "bt-ghost",
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /task bt-ghost is not in this team/);
    assert.doesNotMatch(result.stderr, /flow=stack disabled/);

    const after = openBoard(dir);
    const taskAfter = after.getTask(task.boardTaskId);
    assert.equal(taskAfter?.status, "backlog");
    assert.equal(taskAfter?.stackRun, undefined);
    assert.equal(after.events({ taskId: task.boardTaskId }).length, 1, "only task/created");
    after.close();
    assert.equal(fs.existsSync(path.join(dir, ".deus", "runs")), false);
  });

  void it("accepts --max-cost for a team run instead of rejecting it", () => {
    const dir = makeRepo();
    // No team exists, so the run must fail on the team lookup: reaching that
    // error proves the flag itself was accepted.
    const result = cli(["--team-run", "--team-name", "ghost", "--max-cost", "1", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: not_found: team not found: ghost/);
    assert.doesNotMatch(result.stderr, /cannot be combined/);
  });

  void it("accepts --policy for a team run and fails fast on a missing file", () => {
    const dir = makeRepo();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      `${JSON.stringify({ checks: { readme: "test -f readme.md" } })}\n`,
      "utf-8",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "config");
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);

    const missing = path.join(dir, "missing-policy.json");
    const result = cli([
      "--team-run",
      "--team-name",
      "coding",
      "--policy",
      missing,
      "--cwd",
      dir,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /policy file not found/);
    assert.doesNotMatch(result.stderr, /cannot be combined/);
    assert.doesNotMatch(result.stderr, /error: not_found/);
  });

  void it("reports an unknown team with a code", () => {
    const dir = makeRepo();
    const result = cli(["--team-run", "--team-name", "ghost", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: not_found: team not found: ghost/);
  });

  void it("refuses a project without checks", () => {
    const dir = makeRepo();
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);
    const result = cli(["--team-run", "--team-name", "coding", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: no_checks:/);
  });

  void it("refuses a dirty project", () => {
    const dir = makeRepo();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      `${JSON.stringify({ checks: { readme: "test -f readme.md" } })}\n`,
      "utf-8",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "config");
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);
    fs.writeFileSync(path.join(dir, "readme.md"), "dirty\n", "utf-8");

    const result = cli(["--team-run", "--team-name", "coding", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: dirty_worktree:/);
  });

  void it("fails closed on an invalid team.peerContext before any session", () => {
    const dir = makeRepo();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      `${JSON.stringify({ checks: { ok: "true" }, team: { peerContext: "bogus" } })}\n`,
      "utf-8",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "config");

    // loadConfig runs before the try block, before openBoard and the service:
    // the run must die on the config error with no session and no run artifact.
    const result = cli(["--team-run", "--team-name", "main", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /team\.peerContext/);
    assert.doesNotMatch(result.stderr, /service|session/i);
    assert.equal(fs.existsSync(path.join(dir, ".deus", "runs")), false);
  });
});

void describe("team resume flags", () => {
  void it("keeps a resumed run id and gives a new run a free one", () => {
    const dir = tempDir();
    assert.equal(teamRunIdFor(dir, "run-20260101T000000000Z"), "run-20260101T000000000Z");

    const fresh = teamRunIdFor(dir);
    assert.match(fresh, /^run-[0-9A-Za-z]+$/);
    // Occupy the id the clock would produce next and make sure it is skipped.
    fs.mkdirSync(path.join(dir, ".deus", "runs", "run-occupied"), { recursive: true });
    assert.notEqual(teamRunIdFor(dir), "run-occupied");
  });

  void it("prints a command that resumes the same run and only pins an explicit model", () => {
    const command = teamResumeCommand({
      projectDir: "/tmp/project one",
      teamName: "coding",
      runId: "run-abc",
      model: "opencode-go/hy4-flash-free#high",
    });
    assert.match(command, /--team-run/);
    assert.match(command, /--team-name 'coding'/);
    assert.match(command, /--resume 'run-abc'/);
    assert.match(command, /--cwd '\/tmp\/project one'/);
    assert.doesNotMatch(command, /--model/);

    const pinned = teamResumeCommand({
      projectDir: "/tmp/p",
      teamName: "coding",
      runId: "run-abc",
      model: "opencode-go/hy4-flash-free#high",
      modelExplicit: true,
    });
    assert.match(pinned, /--model 'opencode-go\/hy4-flash-free#high'/);
  });

  void it("rejects a malformed run id before discovery", () => {
    const dir = makeRepo();
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);

    const result = cli(["--team-run", "--team-name", "coding", "--resume", "bogus", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: invalid run id: bogus/);
    assert.doesNotMatch(result.stderr, /cannot be combined/);
  });

  void it("refuses a pipeline checkpoint as a team run", () => {
    const dir = makeRepo();
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);
    const runDir = path.join(dir, ".deus", "runs", "run-pipe");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run.json"),
      `${JSON.stringify({ version: 1, pipeline: "build", workDir: dir, steps: [] })}\n`,
      "utf-8",
    );

    const result = cli(["--team-run", "--team-name", "coding", "--resume", "run-pipe", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_checkpoint: run run-pipe belongs to a pipeline run/);
  });

  void it("refuses a checkpoint of another team", () => {
    const dir = makeRepo();
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);
    assert.equal(cli(["--team-add", "--team-name", "other", "--team-goal", "g", "--cwd", dir]).code, 0);

    const board = openBoard(dir);
    const other = board.getTeamByName("other");
    assert.ok(other);
    board.close();

    const runDir = path.join(dir, ".deus", "runs", "run-owned");
    fs.mkdirSync(runDir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(runDir, "team.json"),
      `${JSON.stringify({
        version: 1,
        kind: "team",
        runId: "run-owned",
        teamId: other.teamId,
        model: "opencode-go/deepseek-v4.1-flash",
        checks: [],
        createdAt: now,
        updatedAt: now,
        status: "running",
        tasks: [],
        summary: {
          merged: 0,
          review: 0,
          blocked: 0,
          errors: 0,
          skipped: 0,
          waiting: 0,
          rounds: 0,
          cost: 0,
          costKnown: true,
          leadCost: 0,
          leadCostKnown: true,
          costCapped: false,
        },
      })}\n`,
      "utf-8",
    );

    const result = cli(["--team-run", "--team-name", "coding", "--resume", "run-owned", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error: invalid_input: run run-owned belongs to team "other"/);
  });
});

void describe("team-run stack stepModels validation", () => {
  void it("rejects an unknown stepModels key on the team-stack path before claim", () => {
    const dir = makeRepo();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      `${JSON.stringify({
        checks: { readme: "test -f readme.md" },
        stepModels: { implement: "opencode-go/hy4-flash#high" },
      })}\n`,
      "utf-8",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "config");
    assert.equal(cli(["--team-add", "--team-name", "coding", "--team-goal", "g", "--cwd", dir]).code, 0);

    const board = openBoard(dir);
    const team = board.getTeamByName("coding");
    assert.ok(team);
    const task = board.createTask({
      teamId: team.teamId,
      title: "stack stepModels",
      goal: "g",
      actor: "lead",
      flow: "stack",
    });
    board.close();

    const result = cli(["--team-run", "--team-name", "coding", "--cwd", dir]);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /error: invalid_input: stepModels refers to unknown step "implement" for pipeline "stack"/,
    );

    const after = openBoard(dir);
    assert.equal(after.getTask(task.boardTaskId)?.status, "backlog");
    assert.equal(after.getTask(task.boardTaskId)?.stackRun, undefined);
    assert.equal(after.events({ taskId: task.boardTaskId }).length, 1, "only task/created");
    after.close();
    assert.equal(fs.existsSync(path.join(dir, ".deus", "runs")), false);
  });
});

void describe("cold-start discovery retry", () => {
  const ROLES = ["architect", "planner", "reviewer", "implementer", "verifier"];

  function plan(names: string[]) {
    return names.map((name) => ({ name, description: `${name} agent` }));
  }
  function refs(names: string[]) {
    return names.map((id) => ({ id, model: "opencode-go/hy4-flash" }));
  }

  void it("retries discovery exactly once when a required stack role is missing", async () => {
    let calls = 0;
    const result = await discoverTeamAgentsWithRetry(async () => {
      calls += 1;
      const names = calls === 1
        ? ROLES.filter((role) => role !== "architect")
        : [...ROLES];
      return { agents: refs(names), plan: plan(names) };
    }, true);

    assert.equal(calls, 2, "exactly one retry");
    assert.equal(result.discoveries, 2);
    assert.equal(result.agents.some((agent) => agent.id === "architect"), true, "agents refreshed");
    assert.equal(result.plan.some((agent) => agent.name === "architect"), true, "plan refreshed");
  });

  void it("keeps the same error after one retry when the role is truly absent", async () => {
    let calls = 0;
    await assert.rejects(
      discoverTeamAgentsWithRetry(async () => {
        calls += 1;
        const names = ROLES.filter((role) => role !== "architect");
        return { agents: refs(names), plan: plan(names) };
      }, true),
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'stack role agent "architect" is not available',
    );
    assert.equal(calls, 2, "still exactly one retry");
  });

  void it("does not retry when only implementer-local is missing", async () => {
    let calls = 0;
    const result = await discoverTeamAgentsWithRetry(async () => {
      calls += 1;
      return { agents: refs([...ROLES]), plan: plan([...ROLES]) };
    }, true);
    assert.equal(calls, 1);
    assert.equal(result.discoveries, 1);
  });

  void it("does not retry for a session-only selection", async () => {
    let calls = 0;
    await discoverTeamAgentsWithRetry(async () => {
      calls += 1;
      const names = ROLES.filter((role) => role !== "architect");
      return { agents: refs(names), plan: plan(names) };
    }, false);
    assert.equal(calls, 1, "needStack=false never retries");
  });
});
