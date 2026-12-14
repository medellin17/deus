import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  missionResumeCommand,
  pipelineExitCode,
  printHumanResult,
} from "../../v2/cli.ts";
import type { RunState } from "../../v2/types.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-mission-"));
  tempDirs.push(dir);
  return dir;
}

function cli(
  args: string[],
  timeout = 10_000,
): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/v2/cli.ts", ...args], {
    cwd: repoRoot,
    encoding: "utf-8",
    timeout,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function validMission(id = "mission-one"): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    title: "T",
    goal: "Goal",
    non_goals: [],
    invariants: ["inv"],
    acceptance: [{ id: "A1", check: "npm test", evidence: "exit 0" }],
    assumptions: [],
    budgets: {
      max_cost_usd: 1,
      max_hours: 1,
      max_attempts_per_task: 1,
      max_tasks: 1,
      max_waves: 1,
    },
    decision_rights: { human: ["goal"], agent: ["architecture"] },
    deviation_policy: {
      D1: "continue_and_log",
      D2: "continue_and_log_and_recheck",
      D3: "checkpoint",
      D4: "stop",
    },
    checkpoints: ["before_first_change"],
    protected_surfaces: [".git"],
    workspace: { allow: ["src/**"], deny: [] },
  };
}

function writeMission(dir: string, name = "mission.json", obj: unknown = validMission()): string {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, "utf-8");
  return file;
}

function baseState(dir: string, overrides: Partial<RunState> = {}): RunState {
  return {
    version: 1,
    runId: "run-mission1",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    pipeline: "auto",
    task: "task",
    model: "opencode-go/deepseek-v4.1-flash#max",
    status: "waiting",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    steps: [],
    ...overrides,
  };
}

function writeRun(dir: string, state: RunState): void {
  const runDir = path.join(dir, ".deus", "runs", state.runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(state), "utf-8");
}

function assertNoService(stderr: string): void {
  assert.doesNotMatch(stderr, /service|session/i, stderr);
}

void describe("mission CLI helpers", () => {
  void it("maps pipeline exit codes", () => {
    const dir = tempDir();
    assert.equal(pipelineExitCode(baseState(dir, { status: "waiting" })), 2);
    assert.equal(pipelineExitCode(baseState(dir, { status: "succeeded" })), 0);
    assert.equal(pipelineExitCode(baseState(dir, { status: "succeeded" }), true), 2);
    assert.equal(pipelineExitCode(baseState(dir, { status: "failed" })), 1);
    assert.equal(pipelineExitCode(baseState(dir, { status: "interrupted" })), 1);
  });

  void it("builds a waiting resume command with approval and quoted mission path", () => {
    const dir = path.join(tempDir(), "proj with 'q'");
    const state = baseState(dir, { status: "waiting", runId: "run-wait1" });
    state.modelExplicit = true;
    const command = missionResumeCommand(state, "/tmp/mission.json", "/tmp/deus cli.ts");
    assert.match(command, /--pipeline auto/);
    assert.match(command, /--resume 'run-wait1'/);
    assert.match(command, /--model 'opencode-go\/deepseek-v4\.1-flash#max'/);
    assert.match(command, /--mission '\/tmp\/mission\.json'/);
    assert.match(command, /--approve-mission$/);
  });

  void it("prints mission binding and resume command when waiting", () => {
    const dir = tempDir();
    const state = baseState(dir, { status: "waiting" });
    state.mission = {
      id: "mission-one",
      schemaVersion: 1,
      contractVersion: 0,
      hash: "a".repeat(64),
    };
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      printHumanResult({ runDir: "/tmp/run", state }, "/tmp/mission.json");
    } finally {
      console.error = original;
    }
    const out = lines.join("\n");
    assert.match(out, /mission:\s+mission-one v0 \(aaaaaaaaaaaa\)/);
    assert.match(out, /resume:.*--pipeline auto --resume 'run-mission1'.*--mission '\/tmp\/mission\.json' --approve-mission/);
  });

  void it("rejects --approve-mission without --resume", () => {
    const result = cli(["--pipeline", "auto", "--approve-mission", "task"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--approve-mission requires --resume/);
    assertNoService(result.stderr);
  });
});

void describe("mission CLI rejects non-auto routes before sessions", () => {
  void it("rejects explicit non-auto pipelines with --mission", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "plan.json"), "{}", "utf-8");
    const cases: string[][] = [
      ["--pipeline", "stack", "--mission", "m.json", "task"],
      ["--pipeline", "build", "--mission", "m.json", "task"],
      ["--pipeline", "direct", "--agent", "build", "--mission", "m.json", "task"],
    ];
    for (const args of cases) {
      const result = cli(["--cwd", dir, ...args]);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, /--mission/);
      assertNoService(result.stderr);
    }
  });

  void it("rejects --from-plan and config/stack resumes via the main guard", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "plan.json"), "{}", "utf-8");
    const fromPlan = cli([
      "--cwd", dir, "--from-plan", path.join(dir, "plan.json"), "--mission", "m.json", "task",
    ]);
    assert.equal(fromPlan.code, 1);
    assert.match(fromPlan.stderr, /--mission is only valid for the auto pipeline/);
    assertNoService(fromPlan.stderr);

    const stackDir = tempDir();
    fs.writeFileSync(path.join(stackDir, "deus.json"), JSON.stringify({ pipeline: "stack" }));
    const fromConfig = cli(["--cwd", stackDir, "--mission", "m.json", "task"]);
    assert.equal(fromConfig.code, 1);
    assert.match(fromConfig.stderr, /--mission is only valid for the auto pipeline/);
    assertNoService(fromConfig.stderr);

    const resumeDir = tempDir();
    writeRun(resumeDir, baseState(resumeDir, { pipeline: "stack", runId: "run-stackm1" }));
    for (const extra of [["--mission", "m.json"], ["--approve-mission"]]) {
      const result = cli(["--cwd", resumeDir, "--resume", "run-stackm1", ...extra]);
      assert.equal(result.code, 1, extra.join(" "));
      assert.match(result.stderr, /--mission|--approve-mission/);
      assertNoService(result.stderr);
    }
  });

  void it("rejects every early-return mode combined with --mission", () => {
    const dir = tempDir();
    const cases: string[][] = [
      ["--smoke", "--mission", "m.json"],
      ["--swarm", "--mission", "m.json", "task"],
      ["--team-run", "--team-name", "team-one", "--mission", "m.json"],
      ["--team-add", "--team-name", "team-one", "--team-goal", "g", "--team-lead", "lead", "--mission", "m.json"],
      ["--board", "--mission", "m.json"],
      ["--board-graph", "--mission", "m.json"],
      ["--board-task", "add", "--mission", "m.json"],
      ["--board-message", "hi", "--board-id", "bt-1", "--mission", "m.json"],
      ["--board-from-plan", "plan.json", "--team-name", "team-one", "--mission", "m.json"],
      ["--wake", "--mission", "m.json"],
      ["--wake-status", "--mission", "m.json"],
      ["--smoke", "--resume", "run-x", "--approve-mission"],
    ];
    for (const args of cases) {
      const result = cli(["--cwd", dir, ...args]);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, /--mission|--approve-mission/, args.join(" "));
      assertNoService(result.stderr);
    }
  });

  void it("rejects plan-only with an explicit flag and with deus.json.mission", () => {
    const dir = tempDir();
    const explicit = cli(["--cwd", dir, "--plan-only", "--mission", "m.json", "task"]);
    assert.equal(explicit.code, 1);
    assert.match(explicit.stderr, /--mission/);
    assertNoService(explicit.stderr);

    const cfgDir = tempDir();
    fs.writeFileSync(
      path.join(cfgDir, "deus.json"),
      JSON.stringify({ mission: ".deus/missions/m1/mission.json" }),
    );
    const fromConfig = cli(["--cwd", cfgDir, "--plan-only", "task"]);
    assert.equal(fromConfig.code, 1);
    assert.match(fromConfig.stderr, /--mission/);
    assertNoService(fromConfig.stderr);
  });
});

void describe("mission CLI path resolution and loading", () => {
  void it("prefers the CLI file over config (broken CLI, valid config)", () => {
    const dir = tempDir();
    const valid = writeMission(dir, "config-mission.json");
    const brokenObj = validMission("cli-mission") as Record<string, unknown>;
    delete brokenObj.goal;
    const broken = writeMission(dir, "cli-mission.json", brokenObj);
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ mission: valid }));
    const result = cli(["--cwd", dir, "--pipeline", "auto", "--mission", broken, "task"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /"goal"/);
    assert.match(result.stderr, /cli-mission\.json/);
    assertNoService(result.stderr);
  });

  void it("resolves a relative --mission from --cwd, not the process cwd", () => {
    const dir = tempDir();
    const brokenObj = validMission() as Record<string, unknown>;
    delete brokenObj.invariants;
    writeMission(dir, ".deus/missions/mission-one/mission.json", brokenObj);
    const result = cli([
      "--cwd", dir, "--pipeline", "auto",
      "--mission", ".deus/missions/mission-one/mission.json", "task",
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /"invariants"/);
    assert.ok(result.stderr.includes(dir), result.stderr);
    assertNoService(result.stderr);
  });

  void it("loads a config-only mission pointer before the service", () => {
    const dir = tempDir();
    const brokenObj = validMission() as Record<string, unknown>;
    delete brokenObj.acceptance;
    const file = writeMission(dir, "cfg/mission.json", brokenObj);
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ mission: "cfg/mission.json" }));
    const result = cli(["--cwd", dir, "--pipeline", "auto", "task"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /"acceptance"/);
    assert.ok(result.stderr.includes(file), result.stderr);
    assertNoService(result.stderr);
  });

  void it("fails closed on missing, broken and invalid mission files", () => {
    const dir = tempDir();
    const missing = path.join(dir, "nope", "mission.json");
    const r1 = cli(["--cwd", dir, "--pipeline", "auto", "--mission", missing, "task"]);
    assert.equal(r1.code, 1);
    assert.ok(r1.stderr.includes(missing), r1.stderr);
    assertNoService(r1.stderr);

    const broken = path.join(dir, "broken.json");
    fs.writeFileSync(broken, "{ not json", "utf-8");
    const r2 = cli(["--cwd", dir, "--pipeline", "auto", "--mission", broken, "task"]);
    assert.equal(r2.code, 1);
    assert.ok(r2.stderr.includes(broken), r2.stderr);
    assertNoService(r2.stderr);

    const invalid = validMission() as Record<string, unknown>;
    delete invalid.title;
    const invalidFile = writeMission(dir, "invalid.json", invalid);
    const r3 = cli(["--cwd", dir, "--pipeline", "auto", "--mission", invalidFile, "task"]);
    assert.equal(r3.code, 1);
    assert.match(r3.stderr, /"title"/);
    assertNoService(r3.stderr);
  });

  void it("names the canonical path when the bound body was deleted", () => {
    const dir = tempDir();
    const bytes = Buffer.from(`${JSON.stringify(validMission("mission-one"))}\n`, "utf-8");
    const hash = crypto.createHash("sha256").update(bytes).digest("hex");
    const state = baseState(dir, { status: "waiting" });
    state.mission = { id: "mission-one", schemaVersion: 1, contractVersion: 0, hash };
    writeRun(dir, state);
    const result = cli(["--cwd", dir, "--resume", state.runId]);
    assert.equal(result.code, 1);
    assert.ok(
      result.stderr.includes(path.join(dir, ".deus", "missions", "mission-one", "mission.json")),
      result.stderr,
    );
    assertNoService(result.stderr);
  });

  void it("rejects a changed mission id naming both ids", () => {
    const dir = tempDir();
    const state = baseState(dir, { status: "waiting" });
    state.mission = {
      id: "mission-a",
      schemaVersion: 1,
      contractVersion: 1,
      hash: "a".repeat(64),
    };
    writeRun(dir, state);
    const fileB = writeMission(dir, "m.json", validMission("mission-b"));
    const result = cli(["--cwd", dir, "--resume", state.runId, "--mission", fileB]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /mission-a/);
    assert.match(result.stderr, /mission-b/);
    assertNoService(result.stderr);
  });
});

void describe("mission CLI wiring", () => {
  void it("fresh unapproved auto run exits 2 with binding v0 and no steps", { timeout: 60_000 }, () => {
    const dir = tempDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "README.md"), "x\n", "utf-8");
    // The live service lists agents per project directory; without definitions
    // the planner agent load fails before the mission gate runs.
    fs.cpSync(path.join(repoRoot, ".opencode", "agents"), path.join(dir, ".opencode", "agents"), {
      recursive: true,
    });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
    const missionFile = writeMission(dir, ".deus/missions/mission-one/mission.json");

    const result = cli(
      ["--cwd", dir, "--pipeline", "auto", "--mission", missionFile, "task"],
      60_000,
    );
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /--approve-mission/);
    assert.match(result.stderr, /--resume/);

    const runsRoot = path.join(dir, ".deus", "runs");
    const runDirs = fs.readdirSync(runsRoot);
    assert.equal(runDirs.length, 1);
    const state = JSON.parse(
      fs.readFileSync(path.join(runsRoot, runDirs[0], "run.json"), "utf-8"),
    ) as RunState;
    assert.equal(state.status, "waiting");
    assert.equal(state.mission?.contractVersion, 0);
    assert.equal(state.mission?.id, "mission-one");
    assert.equal(state.steps.length, 0);
    assert.equal(state.planner, undefined);
  });
});
