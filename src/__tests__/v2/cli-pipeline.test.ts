import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../v2/config.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-pipeline-"));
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

void describe("pipelineAgents CLI preflight", () => {
  void it("rejects an unknown step id before service discovery", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ pipelineAgents: { missing: "reviewer" } }),
    );

    const result = cli(["--cwd", dir, "--pipeline", "build", "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown step "missing" for pipeline "build"/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("rejects a mapping for a dynamic pipeline before service discovery", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ pipelineAgents: { planner: "reviewer" } }),
    );

    const result = cli(["--cwd", dir, "--pipeline", "auto", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /pipelineAgents is not supported for pipeline "auto"/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("points direct runs at --agent instead of a step mapping", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ pipelineAgents: { direct: "reviewer" } }),
    );

    const result = cli(["--cwd", dir, "--pipeline", "direct", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /pipelineAgents is not supported for pipeline "direct"/);
    assert.match(result.stderr, /use --agent/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("keeps old configs working when the field is absent", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ modelProfile: "local" }));

    assert.equal(loadConfig(dir).pipelineAgents, undefined);
  });
});
