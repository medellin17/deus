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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-model-"));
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

void describe("model policy CLI preflight", () => {
  void it("rejects an invalid explicit model before service discovery", () => {
    const result = cli([
      "--cwd",
      tempDir(),
      "--model",
      "bad-model",
      "--no-worktree",
      "task",
    ]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /invalid model reference/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("rejects an unknown stepModels id before service discovery", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ stepModels: { missing: "provider/model" } }),
    );

    const result = cli(["--cwd", dir, "--pipeline", "build", "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown step "missing"/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("rejects stepModels for a dynamic pipeline before service discovery", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ stepModels: { planner: "provider/model" } }),
    );

    const result = cli(["--cwd", dir, "--pipeline", "auto", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /stepModels is not supported/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });

  void it("preflights the effective step model against maxCost", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({
        model: "opencode-go/hungerg-free",
        maxCost: 0.1,
        stepModels: { implement: "unknown/model" },
      }),
    );

    const result = cli(["--cwd", dir, "--pipeline", "build", "--no-worktree", "task"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /cost is unknown for model unknown\/model/);
    assert.doesNotMatch(result.stderr, /service|session/i);
  });
});
