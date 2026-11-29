import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { freshRunIdFor, swarmRunFlags } from "../../v2/cli.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-swarm-"));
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

void describe("swarm CLI guards", () => {
  void it("requires a task", () => {
    const result = cli(["--cwd", tempDir(), "--swarm"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--swarm requires a task/);
  });

  void it("refuses flags that would silently change the meaning of the run", () => {
    const dir = tempDir();
    for (const [args, message] of [
      [["--resume", "run-abc"], /--resume/],
      [["--worktree"], /--worktree/],
      [["--no-merge"], /--merge/],
      [["--timeout", "5"], /--swarm-node-timeout/],
      [["--no-gate"], /--no-gate/],
      [["--json"], /--json/],
    ] as Array<[string[], RegExp]>) {
      const result = cli(["--cwd", dir, "--swarm", ...args, "task"]);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, /--swarm cannot be combined with/);
      assert.match(result.stderr, message);
    }
  });

  void it("rejects swarm flags without --swarm", () => {
    const result = cli(["--cwd", tempDir(), "--swarm-agents", "build,reviewer", "task"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--swarm-agents is only valid with --swarm/);
  });

  void it("validates limits and an empty allowlist", () => {
    const dir = tempDir();
    for (const args of [
      ["--swarm-max-handoffs", "0"],
      ["--swarm-max-iterations", "0"],
      ["--swarm-execution-timeout", "0"],
      ["--swarm-node-timeout", "0"],
    ]) {
      const result = cli(["--cwd", dir, "--swarm", ...args, "task"]);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, /positive/);
    }

    const empty = cli(["--cwd", dir, "--swarm", "--swarm-agents", " , ", "task"]);
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /at least one agent/);
  });
});

void describe("swarm flags", () => {
  void it("lets CLI limits win over deus.json and keeps the rest", () => {
    const flags = swarmRunFlags(
      {
        swarmAgents: "build, reviewer, build",
        swarmMaxHandoffs: 5,
        swarmNodeTimeoutMs: 30_000,
        agent: "architect",
        modelExplicit: true,
      },
      { swarm: { maxHandoffs: 1, maxIterations: 4, executionTimeoutMs: 60_000 } },
    );

    assert.deepEqual(flags.agents, ["build", "reviewer", "build"]);
    assert.equal(flags.limits.maxHandoffs, 5);
    assert.equal(flags.limits.maxIterations, 4);
    assert.equal(flags.limits.executionTimeoutMs, 60_000);
    assert.equal(flags.limits.nodeTimeoutMs, 30_000);
    assert.equal(flags.agent, "architect");
    assert.equal(flags.modelExplicit, true);
  });

  void it("defaults the entry agent to build and leaves limits empty for the runner", () => {
    const flags = swarmRunFlags({ modelExplicit: false }, {});
    assert.deepEqual(flags.agents, undefined);
    assert.equal(flags.agent, "build");
    assert.deepEqual(flags.limits, {
      maxHandoffs: undefined,
      maxIterations: undefined,
      executionTimeoutMs: undefined,
      nodeTimeoutMs: undefined,
    });
  });

  void it("allocates a fresh run id outside existing run directories", () => {
    const dir = tempDir();
    const first = freshRunIdFor(dir);
    assert.match(first, /^run-[0-9A-Za-z]+$/);
    fs.mkdirSync(path.join(dir, ".deus", "runs", first), { recursive: true });
    const second = freshRunIdFor(dir);
    assert.notEqual(second, first);
    assert.equal(fs.existsSync(path.join(dir, ".deus", "runs", second)), false);
  });
});
