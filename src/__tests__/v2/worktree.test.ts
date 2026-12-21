import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { commitWorktree, mergeBranch } from "../../v2/gitflow.ts";
import { prepareConductContext, prepareWorkdir } from "../../v2/worktree.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-worktree-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function isIgnored(cwd: string, relativePath: string): boolean {
  const result = spawnSync("git", ["check-ignore", "-q", "--no-index", relativePath], {
    cwd,
    stdio: "ignore",
  });
  return result.status === 0;
}

function makeRepo(ignoreNodeModules: boolean): string {
  const dir = tempDir();
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "deus-test");
  git(dir, "config", "user.email", "deus@example.com");
  fs.writeFileSync(path.join(dir, "package.json"), "{}\n", "utf-8");
  if (ignoreNodeModules) {
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n", "utf-8");
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");

  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "node_modules", "marker"), "1", "utf-8");
  return dir;
}

void describe("prepareWorkdir", () => {
  void it("links node_modules into the worktree when git ignores it", () => {
    const repo = makeRepo(true);
    const prepared = prepareWorkdir(repo, "run-link", true);

    const target = path.join(prepared.workDir, "node_modules");
    assert.ok(fs.existsSync(target));
    assert.equal(fs.readFileSync(path.join(target, "marker"), "utf-8"), "1");
  });

  void it("keeps the linked node_modules out of the git index", () => {
    const repo = makeRepo(true);
    const prepared = prepareWorkdir(repo, "run-ignored", true);
    const target = path.join(prepared.workDir, "node_modules");

    assert.equal(fs.lstatSync(target).isDirectory(), true);
    assert.doesNotThrow(() => git(prepared.workDir, "check-ignore", "node_modules"));

    git(prepared.workDir, "add", "-A");
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], {
      cwd: prepared.workDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    assert.equal(staged, "");
  });

  void it("does not link node_modules when it would be committed", () => {
    const repo = makeRepo(false);
    const prepared = prepareWorkdir(repo, "run-nolink", true);

    assert.equal(fs.existsSync(path.join(prepared.workDir, "node_modules")), false);
  });

  void it("rejects a cwd that is not the repository root", () => {
    const repo = makeRepo(false);
    const sub = path.join(repo, "packages", "app");
    fs.mkdirSync(sub, { recursive: true });

    assert.throws(
      () => prepareWorkdir(sub, "run-sub", true),
      /repository root/,
    );
  });
});

void describe("prepareConductContext", () => {
  void it("creates .context and keeps conductor notes out of a worktree commit", () => {
    const repo = makeRepo(true);
    const infoExclude = path.join(repo, ".git", "info", "exclude");
    const sharedExclude = fs.readFileSync(infoExclude, "utf-8");
    const prepared = prepareWorkdir(repo, "run-context", true);
    prepareConductContext(prepared.workDir, { inPlace: false });

    const contextDir = path.join(prepared.workDir, ".context");
    const stat = fs.lstatSync(contextDir);
    assert.equal(stat.isDirectory(), true);
    assert.equal(stat.isSymbolicLink(), false);

    fs.writeFileSync(path.join(contextDir, "notes.md"), "note\n", "utf-8");
    fs.writeFileSync(path.join(prepared.workDir, "change.txt"), "change\n", "utf-8");

    assert.equal(git(prepared.workDir, "status", "--porcelain"), "?? change.txt");
    assert.equal(isIgnored(prepared.workDir, ".context/notes.md"), true);
    assert.match(
      git(prepared.workDir, "check-ignore", "-v", ".context/notes.md"),
      /deus-exclude/,
      "the worktree-local excludes file is the mechanism, not .git\/info\/exclude",
    );

    git(prepared.workDir, "add", "-A");
    assert.equal(git(prepared.workDir, "diff", "--cached", "--name-only"), "change.txt");
    git(prepared.workDir, "commit", "-qm", "run work");
    const committed = git(prepared.workDir, "ls-tree", "-r", "--name-only", "HEAD");
    assert.equal(committed.includes(".context"), false);

    // The exclude is worktree-local: the project still sees .context.
    assert.equal(isIgnored(repo, ".context/notes.md"), false);
    assert.equal(fs.readFileSync(infoExclude, "utf-8"), sharedExclude);
  });

  void it("refuses a .context symlink or a non-directory before any session", () => {
    for (const kind of ["symlink", "file"] as const) {
      const repo = makeRepo(true);
      const prepared = prepareWorkdir(repo, `run-${kind}`, true);
      const contextDir = path.join(prepared.workDir, ".context");
      if (kind === "symlink") {
        const target = path.join(repo, "notes-target");
        fs.mkdirSync(target);
        fs.symlinkSync(target, contextDir, "dir");
      } else {
        fs.writeFileSync(contextDir, "not a directory", "utf-8");
      }

      assert.throws(
        () => prepareConductContext(prepared.workDir, { inPlace: false }),
        /real directory/,
        kind,
      );
    }
  });

  void it("refuses tracked .context in a worktree but only warns in place", () => {
    const repo = makeRepo(true);
    fs.mkdirSync(path.join(repo, ".context"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".context", "notes.md"), "tracked\n", "utf-8");
    git(repo, "add", ".context/notes.md");
    git(repo, "commit", "-qm", "track notes");

    const prepared = prepareWorkdir(repo, "run-tracked", true);
    assert.throws(
      () => prepareConductContext(prepared.workDir, { inPlace: false }),
      /project tracks \.context; conductor notes cannot be isolated/,
    );

    const logs: string[] = [];
    assert.doesNotThrow(() =>
      prepareConductContext(repo, {
        inPlace: true,
        onLog: (message) => logs.push(message),
      }),
    );
    assert.ok(logs.some((message) => /tracks \.context/.test(message)));
  });

  void it("keeps in-place notes untracked and leaves the repo config alone", () => {
    const repo = makeRepo(true);
    const prepared = prepareWorkdir(repo, "run-in-place", false);
    assert.equal(prepared.worktree, false);

    prepareConductContext(prepared.workDir, { inPlace: true });
    fs.writeFileSync(path.join(repo, ".context", "notes.md"), "note\n", "utf-8");

    assert.match(git(repo, "status", "--porcelain"), /^\?\? \.context\/$/m);
    assert.equal(isIgnored(repo, ".context/notes.md"), false);
    assert.throws(() => git(repo, "config", "--get", "extensions.worktreeConfig"));
  });

  void it("merges an existing core.excludesFile instead of replacing it, idempotently", () => {
    const repo = makeRepo(true);
    const existingFile = path.join(tempDir(), "global-ignore");
    fs.writeFileSync(existingFile, "*.log\n# comment\n", "utf-8");
    git(repo, "config", "core.excludesFile", existingFile);

    const prepared = prepareWorkdir(repo, "run-excludes", true);
    prepareConductContext(prepared.workDir, { inPlace: false });
    prepareConductContext(prepared.workDir, { inPlace: false });

    const gitDir = git(prepared.workDir, "rev-parse", "--absolute-git-dir");
    const excludeFile = path.join(gitDir, "deus-exclude");
    const entries = fs
      .readFileSync(excludeFile, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0);
    assert.deepEqual(entries, ["*.log", "# comment", ".context/"]);
    assert.equal(
      git(prepared.workDir, "config", "--worktree", "--get", "core.excludesFile"),
      excludeFile,
    );
    assert.equal(isIgnored(prepared.workDir, "debug.log"), true);
    assert.equal(fs.readFileSync(existingFile, "utf-8"), "*.log\n# comment\n");
  });

  void it("does not carry .context into the project on merge", () => {
    const repo = makeRepo(true);
    fs.mkdirSync(path.join(repo, ".deus"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".deus", ".gitignore"), "*\n", "utf-8");
    const baseBranch = git(repo, "symbolic-ref", "--short", "HEAD");
    const baseCommit = git(repo, "rev-parse", "HEAD");

    const prepared = prepareWorkdir(repo, "run-merge", true);
    prepareConductContext(prepared.workDir, { inPlace: false });
    fs.writeFileSync(path.join(prepared.workDir, ".context", "notes.md"), "note\n", "utf-8");
    fs.writeFileSync(path.join(prepared.workDir, "change.txt"), "change\n", "utf-8");

    const committed = commitWorktree({
      projectDir: repo,
      workDir: prepared.workDir,
      branch: "deus/run-merge",
      message: "deus: test",
    });
    assert.equal(committed.status, "committed");

    const merged = mergeBranch({
      projectDir: repo,
      branch: "deus/run-merge",
      baseCommit,
      baseBranch,
      runId: "run-merge",
      title: "test",
    });
    assert.equal(merged.status, "merged");
    assert.equal(fs.existsSync(path.join(repo, ".context")), false);
    assert.equal(git(repo, "ls-tree", "-r", "--name-only", "HEAD").includes(".context"), false);
  });
});
