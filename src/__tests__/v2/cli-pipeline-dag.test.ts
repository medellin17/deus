import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-pipeline-dag-"));
  tempDirs.push(dir);
  return dir;
}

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

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writePlan(dir: string, plan: unknown): string {
  const file = path.join(dir, "plan.json");
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`, "utf-8");
  return file;
}

function assertNoService(stderr: string): void {
  assert.doesNotMatch(stderr, /service|session/i, stderr);
}

const linearPlan = {
  goal: "Ship a thing",
  steps: [{ id: "s1", agent: "build", mode: "analyze" as const, task: "Inspect the tree" }],
};

void describe("DAG --from-plan CLI preflight", () => {
  void it("rejects a cyclic DAG before the service", () => {
    const dir = tempDir();
    const plan = writePlan(dir, {
      goal: "Ship a thing",
      nodes: [
        { id: "a", agent: "build", mode: "analyze", task: "A", dependsOn: ["b"] },
        { id: "b", agent: "build", mode: "analyze", task: "B", dependsOn: ["a"] },
      ],
    });

    const result = cli(["--cwd", dir, "--from-plan", plan, "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /plan\.nodes contains a cycle/);
    assertNoService(result.stderr);
  });

  void it("rejects an unknown node key before the service", () => {
    const dir = tempDir();
    const plan = writePlan(dir, {
      goal: "Ship a thing",
      nodes: [
        {
          id: "a",
          agent: "build",
          mode: "analyze",
          task: "A",
          dependsOn: [],
          acceptance: "looks fine",
        },
      ],
    });

    const result = cli(["--cwd", dir, "--from-plan", plan, "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /unsupported field "acceptance"/);
    assertNoService(result.stderr);
  });

  void it("rejects a plan that carries both steps and nodes", () => {
    const dir = tempDir();
    const plan = writePlan(dir, { ...linearPlan, nodes: [] });

    const result = cli(["--cwd", dir, "--from-plan", plan, "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /plan must contain either steps or nodes, not both/);
    assertNoService(result.stderr);
  });
  void it("rejects a plan with neither steps nor nodes before the service", () => {
    const dir = tempDir();
    const plan = writePlan(dir, { goal: "Ship a thing" });

    const result = cli(["--cwd", dir, "--from-plan", plan, "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /plan must contain either steps or nodes/);
    assertNoService(result.stderr);
  });
});

void describe("--dag-parallel CLI guards", () => {
  void it("rejects values outside 1..5", () => {
    const dir = tempDir();
    for (const value of ["0", "7", "abc"]) {
      const result = cli(["--cwd", dir, "--pipeline", "build", "--dag-parallel", value, "task"]);
      assert.equal(result.code, 1, `--dag-parallel ${value}`);
      assert.match(result.stderr, /--dag-parallel must be an integer between 1 and 5/);
      assertNoService(result.stderr);
    }
  });

  void it("rejects --dag-parallel without a --from-plan DAG before the service", () => {
    const dir = tempDir();

    const result = cli(["--cwd", dir, "--pipeline", "build", "--dag-parallel", "3", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--dag-parallel requires --from-plan with a DAG plan/);
    assertNoService(result.stderr);
  });

  void it("rejects --dag-parallel with --resume", () => {
    const dir = tempDir();

    const result = cli(["--cwd", dir, "--resume", "run-x", "--dag-parallel", "3"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--dag-parallel is not valid with --resume/);
    assertNoService(result.stderr);
  });

  void it("rejects --dag-parallel on a linear steps plan", () => {
    const dir = tempDir();
    const plan = writePlan(dir, linearPlan);

    const result = cli([
      "--cwd", dir, "--from-plan", plan, "--dag-parallel", "3", "--no-worktree", "task",
    ]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--dag-parallel requires a DAG plan/);
    assertNoService(result.stderr);
  });
});

void describe("linear --from-plan keeps the legacy path", () => {
  void it("routes a steps plan through validatePlan against the live agents", () => {
    const dir = tempDir();
    const plan = writePlan(dir, {
      goal: "Ship a thing",
      steps: [{ id: "s1", agent: "ghost-agent", mode: "analyze", task: "Inspect the tree" }],
    });

    const result = cli(["--cwd", dir, "--from-plan", plan, "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /plan\.steps\[0\]\.agent "ghost-agent" is not available/);
    assert.doesNotMatch(result.stderr, /plan\.nodes|cycle|dag-parallel/i);
  });
});