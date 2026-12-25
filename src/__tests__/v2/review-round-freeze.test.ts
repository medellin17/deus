import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  ReviewRoundError,
  canonicalJson,
  freeze,
  sha256,
  snapshotRevision,
  type Revision,
} from "../../v2/review-round.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-review-round-"));
  tempDirs.push(dir);
  return dir;
}

function gitRepo(): string {
  const dir = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "review-round-test@example.invalid"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Review Round Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Example\n", "utf-8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: dir });
  return dir;
}

function headOf(dir: string): string {
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
}

function readRevision(taskDir: string, round: number): Revision {
  return JSON.parse(
    fs.readFileSync(path.join(taskDir, `review-r${round}`, "revision.json"), "utf-8"),
  ) as Revision;
}

function captureReviewRoundError(run: () => unknown): ReviewRoundError {
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof ReviewRoundError, `expected ReviewRoundError, got ${String(err)}`);
    return err;
  }
  return assert.fail("expected ReviewRoundError");
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("review-round freeze", () => {
  it("canonicalJson sorts object keys and sha256 hashes bytes", () => {
    assert.equal(canonicalJson({ b: 2, a: { d: 4, c: 3 }, c: undefined }), '{"a":{"c":3,"d":4},"b":2}');
    assert.equal(
      sha256("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("pins git revision: HEAD, implicit scope with exclusions, canonical diff incl. untracked", () => {
    const repo = gitRepo();
    const taskDir = path.join(repo, "task");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "SPEC.md"), "# SPEC\n", "utf-8");
    fs.mkdirSync(path.join(repo, ".context"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".context", "notes.md"), "context\n", "utf-8");
    fs.mkdirSync(path.join(repo, ".deus", "runs", "run-x"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".deus", "runs", "run-x", "run.json"), "{}\n", "utf-8");
    fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf-8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "fixtures"], { cwd: repo });

    fs.writeFileSync(path.join(repo, "README.md"), "# Example changed\n", "utf-8");
    fs.writeFileSync(path.join(repo, "notes.txt"), "untracked bytes\n", "utf-8");
    const blob = Buffer.from([0x62, 0x00, 0x69, 0x6e]);
    fs.writeFileSync(path.join(repo, "blob.bin"), blob);
    fs.writeFileSync(path.join(taskDir, "SPEC.md"), "# SPEC changed\n", "utf-8");
    fs.writeFileSync(path.join(repo, ".context", "notes.md"), "context changed\n", "utf-8");
    fs.writeFileSync(path.join(repo, ".deus", "runs", "run-x", "run.json"), '{"a": 1}\n', "utf-8");
    fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 2;\n", "utf-8");

    const revision = freeze({ taskDir, round: 1, target: repo });
    const head = headOf(repo);

    assert.equal(revision.head, head);
    assert.deepEqual(revision.scope, ["README.md", "blob.bin", "notes.txt"]);
    assert.ok(revision.frozenAt);
    assert.equal(readRevision(taskDir, 1).frozenAt, revision.frozenAt);

    const diffText = fs.readFileSync(path.join(taskDir, "review-r1", "diff.txt"), "utf-8");
    assert.ok(diffText.startsWith(`HEAD ${head}\n`));
    assert.ok(diffText.includes("===  M README.md ===\n"));
    assert.ok(diffText.includes("=== ?? notes.txt ===\n"));
    assert.ok(diffText.includes("untracked bytes\n"));
    assert.ok(diffText.includes(`=== ?? blob.bin ===\nBINARY ${sha256(blob)} ${blob.length}\n`));
    assert.equal(revision.diffSha256, sha256(diffText));
    assert.ok(!diffText.includes("task/SPEC.md"));
    assert.ok(!diffText.includes(".context/notes.md"));
    assert.ok(!diffText.includes(".deus/runs/run-x/run.json"));
    assert.ok(!diffText.includes("node_modules/pkg/index.js"));
  });

  it("non-git --paths pins a manifest sorted by path", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sub", "b.txt"), "beta\n", "utf-8");

    const revision = freeze({ taskDir: dir, round: 2, target: dir, paths: ["sub", "a.txt"] });
    assert.equal(revision.manifestRoot, dir);
    assert.deepEqual(revision.paths, ["a.txt", "sub"]);
    assert.equal(revision.head, undefined);
    assert.equal(revision.diffSha256, undefined);

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "review-r2", "manifest.json"), "utf-8"));
    assert.deepEqual(manifest, [
      { path: "a.txt", sha256: sha256("alpha\n"), size: 6 },
      { path: "sub/b.txt", sha256: sha256("beta\n"), size: 5 },
    ]);
    assert.equal(revision.manifestSha256, sha256(canonicalJson(manifest)));
    assert.ok(!fs.existsSync(path.join(dir, "review-r2", "diff.txt")));
  });

  it("non-git --paths refuse entries leaving the manifest root with path_outside_root", () => {
    const dir = tempDir();
    const outside = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret\n", "utf-8");

    // Relative `../...` entry: resolves outside the target root.
    const relativeEscape = captureReviewRoundError(() =>
      freeze({ taskDir: dir, round: 1, target: dir, paths: [`../${path.basename(outside)}/secret.txt`] }),
    );
    assert.equal(relativeEscape.reason, "path_outside_root");
    assert.ok(!fs.existsSync(path.join(dir, "review-r1", "manifest.json")));

    // Absolute entry outside the target root.
    const absoluteEscape = captureReviewRoundError(() =>
      freeze({ taskDir: dir, round: 2, target: dir, paths: [path.join(outside, "secret.txt")] }),
    );
    assert.equal(absoluteEscape.reason, "path_outside_root");
    assert.ok(!fs.existsSync(path.join(dir, "review-r2", "manifest.json")));

    // Internal entries (including a `./` prefix and nested paths) stay allowed.
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sub", "b.txt"), "beta\n", "utf-8");
    const revision = freeze({ taskDir: dir, round: 3, target: dir, paths: ["./a.txt", "sub/b.txt"] });
    assert.deepEqual(revision.paths, ["a.txt", "sub/b.txt"]);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "review-r3", "manifest.json"), "utf-8"),
    ) as Array<{ path: string }>;
    assert.deepEqual(
      manifest.map((entry) => entry.path),
      ["a.txt", "sub/b.txt"],
    );
  });

  it("non-git target without --paths refuses", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    const err = captureReviewRoundError(() => freeze({ taskDir: dir, round: 1, target: dir }));
    assert.equal(err.reason, "paths_required");
  });

  it("round >= 5 refuses without owner-continue and pins it verbatim with it", () => {
    const repo = gitRepo();
    const taskDir = path.join(repo, "task");
    fs.mkdirSync(taskDir, { recursive: true });

    const refused = captureReviewRoundError(() => freeze({ taskDir, round: 5, target: repo }));
    assert.equal(refused.reason, "owner_continue_required");

    const revision = freeze({
      taskDir,
      round: 5,
      target: repo,
      ownerContinue: "решение владельца дословно",
    });
    assert.equal(revision.ownerContinue, "решение владельца дословно");
    assert.equal(readRevision(taskDir, 5).ownerContinue, "решение владельца дословно");
  });

  it("refreeze refuses a different revision and is idempotent for an identical one", () => {
    const repo = gitRepo();
    const taskDir = path.join(repo, "task");
    fs.mkdirSync(taskDir, { recursive: true });

    freeze({ taskDir, round: 1, target: repo });
    const revisionFile = path.join(taskDir, "review-r1", "revision.json");
    const bytesBefore = fs.readFileSync(revisionFile, "utf-8");
    const frozenBefore = readRevision(taskDir, 1).frozenAt;

    const again = freeze({ taskDir, round: 1, target: repo });
    assert.equal(again.frozenAt, frozenBefore);
    assert.equal(fs.readFileSync(revisionFile, "utf-8"), bytesBefore);
    assert.equal(readRevision(taskDir, 1).frozenAt, frozenBefore);

    fs.writeFileSync(path.join(repo, "README.md"), "# Example changed\n", "utf-8");
    const refused = captureReviewRoundError(() => freeze({ taskDir, round: 1, target: repo }));
    assert.equal(refused.reason, "revision_changed");
  });

  it("review-rN artifacts do not change the revision hashes", () => {
    const repo = gitRepo();
    const taskDir = path.join(repo, "task");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# Example changed\n", "utf-8");

    const revision = freeze({ taskDir, round: 1, target: repo });
    const before = snapshotRevision({ taskDir, round: 1, target: repo });

    const reviewDir = path.join(taskDir, "review-r1");
    fs.writeFileSync(path.join(reviewDir, "packet.md"), "# packet\n", "utf-8");
    fs.writeFileSync(path.join(reviewDir, "packet.json"), "{}\n", "utf-8");
    fs.writeFileSync(path.join(reviewDir, "receipt.json"), "{}\n", "utf-8");
    fs.mkdirSync(path.join(reviewDir, "scratch"), { recursive: true });
    fs.writeFileSync(path.join(reviewDir, "scratch", "probe.txt"), "probe\n", "utf-8");

    const recomputed = snapshotRevision({ taskDir, round: 1, target: repo });
    assert.equal(recomputed.diffSha256, revision.diffSha256);
    assert.equal(recomputed.diffSha256, before.diffSha256);
    assert.deepEqual(recomputed.scope, before.scope);
  });
});