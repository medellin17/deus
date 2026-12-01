import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { READ_ONLY_RULES } from "../../v2/pipelines.ts";
import type { AgentWorkspace } from "../../v2/registry.ts";
import type { PermissionRule } from "../../v2/types.ts";
import { isWriteStep, resolveSessionDirectory } from "../../v2/workspace.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-workspace-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function step(permissions?: PermissionRule[]) {
  return { id: "s1", agent: "build", task: "x", permissions };
}

void describe("isWriteStep", () => {
  void it("treats a missing or partial overlay as write-enabled", () => {
    assert.equal(isWriteStep(step(undefined)), true);
    assert.equal(isWriteStep(step([])), true);
    assert.equal(isWriteStep(step([{ action: "shell", resource: "*", effect: "allow" }])), true);
    assert.equal(isWriteStep(step([{ action: "edit", resource: "src", effect: "ask" }])), true);
  });

  void it("treats a full read-only overlay as read-only", () => {
    assert.equal(isWriteStep(step(READ_ONLY_RULES)), false);
  });

  void it("keeps deny-all plus a narrow allow write-enabled", () => {
    const overlay: PermissionRule[] = [
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "a.ts", effect: "allow" },
    ];
    assert.equal(isWriteStep(step(overlay)), true);
  });

  void it("does not treat a narrow shell allow as read-only", () => {
    const overlay: PermissionRule[] = [
      ...READ_ONLY_RULES,
      { action: "shell", resource: "npm test", effect: "allow" },
    ];
    assert.equal(isWriteStep(step(overlay)), true);
  });
});

void describe("resolveSessionDirectory", () => {
  void it("returns the work dir for inherit and read-only", () => {
    const dir = tempDir();
    assert.equal(resolveSessionDirectory(dir, undefined), dir);
    assert.equal(resolveSessionDirectory(dir, { kind: "inherit" }), dir);
    assert.equal(resolveSessionDirectory(dir, { kind: "read-only" }), dir);
  });

  void it("resolves a path inside the work dir", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "services", "api"), { recursive: true });
    const workspace: AgentWorkspace = { kind: "path", path: "services/api" };
    assert.equal(resolveSessionDirectory(dir, workspace), path.join(dir, "services", "api"));
  });

  void it("rejects a missing directory and a file", () => {
    const dir = tempDir();
    assert.throws(
      () => resolveSessionDirectory(dir, { kind: "path", path: "gone" }, "build"),
      /build: workspace does not exist: gone/,
    );
    fs.writeFileSync(path.join(dir, "file.txt"), "x");
    assert.throws(
      () => resolveSessionDirectory(dir, { kind: "path", path: "file.txt" }, "build"),
      /build: workspace is not a directory: file.txt/,
    );
  });

  void it("rejects a path that escapes the work dir", () => {
    const dir = tempDir();
    const outside = tempDir();
    assert.throws(
      () =>
        resolveSessionDirectory(dir, { kind: "path", path: path.relative(dir, outside) }, "build"),
      /build: workspace escapes the run directory/,
    );
  });

  void it("rejects a symlink that points outside the work dir", () => {
    const dir = tempDir();
    const outside = tempDir();
    fs.symlinkSync(outside, path.join(dir, "link"));
    assert.throws(
      () => resolveSessionDirectory(dir, { kind: "path", path: "link" }, "build"),
      /build: workspace escapes the run directory/,
    );
  });

  void it("keeps a symlinked work dir as the caller wrote it", () => {
    const real = tempDir();
    const link = path.join(tempDir(), "workdir-link");
    fs.symlinkSync(real, link);
    assert.equal(resolveSessionDirectory(link, undefined), link);
    assert.equal(resolveSessionDirectory(link, { kind: "read-only" }), link);
  });

  void it("fails when the work dir is gone", () => {
    const dir = tempDir();
    fs.rmSync(dir, { recursive: true, force: true });
    assert.throws(() => resolveSessionDirectory(dir, undefined, "build"), /work dir does not exist/);
  });
});
