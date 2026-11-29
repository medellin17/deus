import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { stackExitCode, stackResumeCommand } from "../../v2/cli.ts";
import type { RunState } from "../../v2/types.ts";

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
  void it("returns exit 2 for waiting or blocked human checkpoints", () => {
    assert.equal(stackExitCode(state("waiting")), 2);
    assert.equal(stackExitCode(state("blocked")), 2);
    assert.equal(stackExitCode(state("succeeded")), 0);
    assert.equal(stackExitCode(state("failed")), 1);
    assert.equal(stackExitCode(state("interrupted")), 1);
  });

  void it("prints an executable approve/resume command with quoted paths", () => {
    const projectDir = path.join(tempDir(), "project with 'quote'");
    const command = stackResumeCommand(state("waiting", projectDir), "/tmp/deus cli.ts");

    assert.match(command, /--import tsx/);
    assert.match(command, /--pipeline stack/);
    assert.match(command, /--resume 'run-stack' --approve-spec/);
    assert.match(command, /project with '"'"'quote'"'"'/);
    assert.match(command, /\/tmp\/deus cli\.ts/);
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

  void it("documents stack and approval flags in help", () => {
    const result = cli(["--help"]);

    assert.equal(result.code, 0);
    assert.match(result.stdout, /build, fix, audit, auto, stack/);
    assert.match(result.stdout, /--approve-spec/);
  });
});
