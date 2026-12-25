import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { ReviewRoundError, canonicalJson, freeze, sha256, type Revision } from "../../v2/review-round.ts";
import { packet } from "../../v2/review-round-packet.ts";
import { VERIFY_CHECK_NAMES, verify, type VerifyReport } from "../../v2/review-round-verify.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-review-verify-"));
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

const PACKET_TEXT = "# Packet\n\nPlain review packet for verify tests.\n";

function writePacketFile(taskDir: string, text = PACKET_TEXT): string {
  const file = path.join(taskDir, "packet-source.md");
  fs.writeFileSync(file, text, "utf-8");
  return file;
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

function reviewDir(taskDir: string, round = 1): string {
  return path.join(taskDir, `review-r${round}`);
}

function readRevision(taskDir: string, round = 1): Revision {
  return JSON.parse(fs.readFileSync(path.join(reviewDir(taskDir, round), "revision.json"), "utf-8")) as Revision;
}

function readVerifyJson(taskDir: string, round = 1): VerifyReport {
  return JSON.parse(fs.readFileSync(path.join(reviewDir(taskDir, round), "verify.json"), "utf-8")) as VerifyReport;
}

/** freeze + packet for a git round; returns the repo and the task dir. */
function pinnedGitRound(): { repo: string; taskDir: string } {
  const repo = gitRepo();
  const taskDir = path.join(repo, "task");
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Example changed\n", "utf-8");
  freeze({ taskDir, round: 1, target: repo });
  packet({ taskDir, round: 1, file: writePacketFile(taskDir) });
  return { repo, taskDir };
}

/** freeze + packet for a non-git round (`--paths` manifest). */
function pinnedNonGitRound(): { dir: string } {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
  freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });
  packet({ taskDir: dir, round: 1, file: writePacketFile(dir) });
  return { dir };
}

function rewriteRevision(
  taskDir: string,
  round: number,
  mutate: (revision: Record<string, unknown>) => void,
  repin: boolean,
): void {
  const dir = reviewDir(taskDir, round);
  const revisionFile = path.join(dir, "revision.json");
  const revision = JSON.parse(fs.readFileSync(revisionFile, "utf-8")) as Record<string, unknown>;
  mutate(revision);
  fs.writeFileSync(revisionFile, canonicalJson(revision));
  if (repin) {
    const packetJsonFile = path.join(dir, "packet.json");
    const pinned = JSON.parse(fs.readFileSync(packetJsonFile, "utf-8")) as Record<string, unknown>;
    pinned.revisionSha256 = sha256(fs.readFileSync(revisionFile));
    fs.writeFileSync(packetJsonFile, canonicalJson(pinned));
  }
}

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

/** verify must fail; returns the persisted `verify.json` report. */
function verifyFailing(taskDir: string, round = 1): VerifyReport {
  captureReviewRoundError(() => verify({ taskDir, round }));
  return readVerifyJson(taskDir, round);
}

function singleFailure(report: VerifyReport, name: string, reason: string): void {
  assert.equal(report.failures.length, 1, JSON.stringify(report.failures));
  assert.equal(report.failures[0].name, name);
  assert.equal(report.failures[0].reason, reason);
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("review-round verify", () => {
  it("passes on an untouched git round and writes verify.json", () => {
    const { taskDir } = pinnedGitRound();

    const report = verify({ taskDir, round: 1 });
    assert.equal(report.ok, true);
    assert.deepEqual(report.failures, []);
    assert.deepEqual(
      report.checks.map((check) => check.name),
      [...VERIFY_CHECK_NAMES],
    );
    for (const check of report.checks) {
      assert.equal(check.ok, true, check.name);
      assert.equal(check.reason, undefined);
    }

    const persisted = readVerifyJson(taskDir, 1);
    assert.equal(persisted.ok, true);
    assert.deepEqual(persisted.failures, []);
    assert.equal(persisted.checks.length, 5);
  });

  it("passes on an untouched non-git round, also with an explicit --paths", () => {
    const { dir } = pinnedNonGitRound();

    const report = verify({ taskDir: dir, round: 1 });
    assert.equal(report.ok, true);

    const withPaths = verify({ taskDir: dir, round: 1, paths: ["a.txt"] });
    assert.equal(withPaths.ok, true);
  });

  it("fails revision_target_unchanged when a non-git manifest file changes", () => {
    const { dir } = pinnedNonGitRound();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha tampered\n", "utf-8");

    const report = verifyFailing(dir);
    assert.equal(report.ok, false);
    singleFailure(report, "revision_target_unchanged", "revision_target_changed");
  });

  it("fails packet_unchanged when packet.md bytes are tampered", () => {
    const { taskDir } = pinnedGitRound();
    fs.appendFileSync(path.join(reviewDir(taskDir), "packet.md"), "tampered\n", "utf-8");

    const report = verifyFailing(taskDir);
    singleFailure(report, "packet_unchanged", "packet_changed");
  });

  it("fails only revision_file_unchanged for a frozenAt-only rewrite (split of the two revision checks)", () => {
    const { taskDir } = pinnedGitRound();
    // frozenAt included in the file hash; the target recomputation ignores it.
    rewriteRevision(taskDir, 1, (revision) => {
      revision.frozenAt = "2020-01-01T00:00:00.000Z";
    }, false);

    const report = verifyFailing(taskDir);
    singleFailure(report, "revision_file_unchanged", "revision_file_changed");
  });

  it("fails revision_target_unchanged when HEAD moves", () => {
    const { repo, taskDir } = pinnedGitRound();
    fs.writeFileSync(path.join(repo, "README.md"), "# Example changed again\n", "utf-8");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "moved head"], { cwd: repo });

    const report = verifyFailing(taskDir);
    singleFailure(report, "revision_target_unchanged", "revision_target_changed");
  });

  it("fails revision_target_unchanged when tracked bytes change", () => {
    const { repo, taskDir } = pinnedGitRound();
    fs.appendFileSync(path.join(repo, "README.md"), "tampered\n", "utf-8");

    const report = verifyFailing(taskDir);
    singleFailure(report, "revision_target_unchanged", "revision_target_changed");
  });

  it("fails revision_target_unchanged when an untracked file appears", () => {
    const { repo, taskDir } = pinnedGitRound();
    fs.writeFileSync(path.join(repo, "notes.txt"), "untracked after freeze\n", "utf-8");

    const report = verifyFailing(taskDir);
    singleFailure(report, "revision_target_unchanged", "revision_target_changed");
  });

  it("fails inputs_unchanged with input_changed for tampered input bytes", () => {
    const { taskDir } = pinnedGitRound();
    const input = path.join(reviewDir(taskDir), "inputs", "method.md");
    fs.chmodSync(input, 0o644);
    fs.writeFileSync(input, "tampered method\n", "utf-8");
    fs.chmodSync(input, 0o400);

    const report = verifyFailing(taskDir);
    singleFailure(report, "inputs_unchanged", "input_changed");
  });

  it("fails inputs_unchanged with input_mode_changed for a 0400 to 0600 flip", () => {
    const { taskDir } = pinnedGitRound();
    const input = path.join(reviewDir(taskDir), "inputs", "method.md");
    fs.chmodSync(input, 0o600);

    const report = verifyFailing(taskDir);
    singleFailure(report, "inputs_unchanged", "input_mode_changed");
    assert.equal(modeOf(input), 0o600);
  });

  it("fails inputs_unchanged with foreign_input for an extra file", () => {
    const { taskDir } = pinnedGitRound();
    fs.writeFileSync(path.join(reviewDir(taskDir), "inputs", "extra.txt"), "extra\n", "utf-8");

    const report = verifyFailing(taskDir);
    singleFailure(report, "inputs_unchanged", "foreign_input");
  });

  it("fails inputs_unchanged with input_missing for a removed file", () => {
    const { taskDir } = pinnedGitRound();
    fs.rmSync(path.join(reviewDir(taskDir), "inputs", "diff.txt"));

    const report = verifyFailing(taskDir);
    singleFailure(report, "inputs_unchanged", "input_missing");
  });

  it("fails inputs_unchanged with symlink_not_allowed for a symlinked input", () => {
    const { taskDir } = pinnedGitRound();
    const dir = reviewDir(taskDir);
    fs.rmSync(path.join(dir, "inputs", "method.md"));
    fs.symlinkSync(path.join(dir, "packet.md"), path.join(dir, "inputs", "method.md"));

    const report = verifyFailing(taskDir);
    singleFailure(report, "inputs_unchanged", "symlink_not_allowed");
  });

  it("fails deliver_unchanged when the revision carries a deliver field", () => {
    const { taskDir } = pinnedGitRound();
    // Re-pin so only the deliver check can fail.
    rewriteRevision(taskDir, 1, (revision) => {
      revision.deliver = "tree";
    }, true);

    const report = verifyFailing(taskDir);
    singleFailure(report, "deliver_unchanged", "deliver_present");
  });

  it("compares --head against the pinned head", () => {
    const { taskDir } = pinnedGitRound();
    const revision = readRevision(taskDir);

    const ok = verify({ taskDir, round: 1, head: revision.head });
    assert.equal(ok.ok, true);

    const mismatch = captureReviewRoundError(() => verify({ taskDir, round: 1, head: "deadbeef" }));
    assert.equal(mismatch.reason, "verify_failed");
    singleFailure(readVerifyJson(taskDir, 1), "revision_target_unchanged", "head_mismatch");
  });

  it("compares --diff-file bytes against the pinned diffSha256", () => {
    const { taskDir } = pinnedGitRound();
    const dir = reviewDir(taskDir);

    const frozen = verify({ taskDir, round: 1, diffFile: path.join(dir, "diff.txt") });
    assert.equal(frozen.ok, true);

    const wrong = path.join(tempDir(), "other.diff");
    fs.writeFileSync(wrong, "other diff bytes\n", "utf-8");
    captureReviewRoundError(() => verify({ taskDir, round: 1, diffFile: wrong }));
    singleFailure(readVerifyJson(taskDir, 1), "revision_target_unchanged", "diff_file_mismatch");

    captureReviewRoundError(() => verify({ taskDir, round: 1, diffFile: path.join(dir, "no-such.diff") }));
    singleFailure(readVerifyJson(taskDir, 1), "revision_target_unchanged", "diff_file_missing");
  });

  it("writes verify.json with failures and refuses with verify_failed", () => {
    const { taskDir } = pinnedGitRound();
    fs.appendFileSync(path.join(reviewDir(taskDir), "packet.md"), "tampered\n", "utf-8");

    const err = captureReviewRoundError(() => verify({ taskDir, round: 1 }));
    assert.equal(err.reason, "verify_failed");
    assert.ok(err.message.includes("packet_unchanged"), err.message);

    const report = readVerifyJson(taskDir, 1);
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.checks.map((check) => check.name),
      [...VERIFY_CHECK_NAMES],
    );
    const failed = report.checks.filter((check) => !check.ok);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].name, "packet_unchanged");
    assert.equal(failed[0].reason, "packet_changed");
    assert.equal(report.failures.length, 1);
  });
});