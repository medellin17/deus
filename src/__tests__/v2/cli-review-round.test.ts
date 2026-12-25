import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

/** Canonical reviewer lanes of a round 1 packet (SPEC "Имена линий"). */
const LANES = ["reviewer-start-hy4-flash-high", "reviewer-final-hy4-flash-high"] as const;

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-review-round-"));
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
    timeout: 30_000,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

interface Fixture {
  root: string;
  repo: string;
  taskDir: string;
  reviewDir: string;
}

/**
 * Temporary git fixture: a repository with one commit, a task dir outside it
 * and a published run under `<root>/.deus/runs/run-test` for record's meta.
 */
function fixture(): Fixture {
  const root = tempDir();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "cli-review-test@example.invalid"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "CLI Review Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "# Example\n", "utf-8");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: repo });

  const taskDir = path.join(root, "tasks");
  fs.mkdirSync(taskDir, { recursive: true });

  const runDir = path.join(root, ".deus", "runs", "run-test");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "run.json"),
    JSON.stringify({
      version: 1,
      runId: "run-test",
      projectDir: root,
      steps: [
        {
          stepId: "step-1",
          status: "succeeded",
          verdict: { verdict: "pass", defect: "none", findings: [], evidence: ["ok"] },
        },
        {
          stepId: "step-2",
          status: "succeeded",
          verdict: { verdict: "pass", defect: "none", findings: [], evidence: ["ok"] },
        },
      ],
    }),
    "utf-8",
  );

  return { root, repo, taskDir, reviewDir: path.join(taskDir, "review-r1") };
}

/**
 * Publishes `reviewRound` on the fixture run.json bound to the pinned packet
 * (F7: `record` refuses a run.json without a matching `reviewRound`). The
 * packet hash is only known after `packet` runs, hence the separate step.
 */
function publishReviewRound(f: Fixture, packetSha256: string): void {
  const file = path.join(f.root, ".deus", "runs", "run-test", "run.json");
  const state = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  state.reviewRound = { taskDir: f.taskDir, round: 1, packetSha256, status: "ok" };
  fs.writeFileSync(file, JSON.stringify(state), "utf-8");
}

const PACKET_TEXT = [
  "# Review packet",
  "",
  "Review the frozen revision of the fixture repository.",
  "",
  "## Findings",
  "",
  "None reported by this round.",
  "",
].join("\n");

function writePacketFile(f: Fixture): string {
  const file = path.join(f.root, "packet-src.md");
  fs.writeFileSync(file, PACKET_TEXT, "utf-8");
  return file;
}

function freezeRound1(f: Fixture): { code: number; stdout: string; stderr: string } {
  return cli(["freeze", "--task-dir", f.taskDir, "--round", "1", "--target", f.repo]);
}

function packetRound1(f: Fixture): { code: number; stdout: string; stderr: string } {
  return cli(["packet", "--task-dir", f.taskDir, "--round", "1", "--file", writePacketFile(f)]);
}

void describe("review-round CLI", () => {
  void it("runs freeze, packet, verify and record with JSON stdout and exit 0", () => {
    const f = fixture();

    const frozen = freezeRound1(f);
    assert.equal(frozen.code, 0, frozen.stderr);
    assert.equal(frozen.stderr, "");
    const frozenJson = JSON.parse(frozen.stdout);
    assert.equal(frozenJson.ok, true);
    assert.equal(frozenJson.command, "freeze");
    assert.equal(frozenJson.round, 1);
    assert.equal(frozenJson.revision.round, 1);
    assert.ok(fs.existsSync(path.join(f.reviewDir, "revision.json")));

    const pinned = packetRound1(f);
    assert.equal(pinned.code, 0, pinned.stderr);
    assert.equal(pinned.stderr, "");
    const pinnedJson = JSON.parse(pinned.stdout);
    assert.equal(pinnedJson.ok, true);
    assert.equal(pinnedJson.command, "packet");
    assert.match(pinnedJson.packet.packetSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(pinnedJson.packet.lanes, [...LANES]);
    const diffInput = path.join(f.reviewDir, "inputs", "diff.txt");
    assert.ok(fs.existsSync(diffInput));
    assert.equal(fs.statSync(diffInput).mode & 0o777, 0o400);

    const verified = cli(["verify", "--task-dir", f.taskDir, "--round", "1"]);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.stderr, "");
    const verifiedJson = JSON.parse(verified.stdout);
    assert.equal(verifiedJson.ok, true);
    assert.equal(verifiedJson.command, "verify");
    assert.equal(verifiedJson.report.ok, true);

    const packet = JSON.parse(fs.readFileSync(path.join(f.reviewDir, "packet.json"), "utf-8"));
    publishReviewRound(f, packet.packetSha256);
    for (const lane of LANES) {
      fs.writeFileSync(
        path.join(f.reviewDir, `${lane}.json`),
        JSON.stringify({
          lane,
          packetSha256: packet.packetSha256,
          revisionSha256: packet.revisionSha256,
          status: "pass",
          findings: [],
          evidence: [`checked ${lane}`],
          residual_risks: [],
        }),
        "utf-8",
      );
    }

    const recorded = cli([
      "record",
      "--task-dir",
      f.taskDir,
      "--round",
      "1",
      "--status",
      "accepted",
      "--lane",
      `${LANES[0]}:pass:${LANES[0]}.json:runId=run-test,step=step-1`,
      "--lane",
      `${LANES[1]}:pass:${LANES[1]}.json:runId=run-test,step=step-2`,
    ]);
    assert.equal(recorded.code, 0, recorded.stderr);
    assert.equal(recorded.stderr, "");
    const recordedJson = JSON.parse(recorded.stdout);
    assert.equal(recordedJson.ok, true);
    assert.equal(recordedJson.command, "record");
    assert.equal(recordedJson.receipt.status, "accepted");
    assert.equal(recordedJson.receipt.round, 1);
    assert.ok(fs.existsSync(path.join(f.reviewDir, "receipt.json")));
  });

  void it("refuses regenerating a pinned packet with packet_already_pinned", () => {
    const f = fixture();
    assert.equal(freezeRound1(f).code, 0);
    const file = writePacketFile(f);

    const first = cli(["packet", "--task-dir", f.taskDir, "--round", "1", "--file", file]);
    assert.equal(first.code, 0, first.stderr);

    const second = cli(["packet", "--task-dir", f.taskDir, "--round", "1", "--file", file]);
    assert.equal(second.code, 1);
    const json = JSON.parse(second.stdout);
    assert.equal(json.ok, false);
    assert.equal(json.command, "packet");
    assert.equal(json.reason, "packet_already_pinned");
    assert.doesNotMatch(second.stderr, /^\s+at /m);
  });

  void it("refuses verify after tampering with packet.md with verify_failed", () => {
    const f = fixture();
    assert.equal(freezeRound1(f).code, 0);
    assert.equal(packetRound1(f).code, 0);

    fs.writeFileSync(path.join(f.reviewDir, "packet.md"), "# Tampered packet\n", "utf-8");

    const result = cli(["verify", "--task-dir", f.taskDir, "--round", "1"]);
    assert.equal(result.code, 1);
    const json = JSON.parse(result.stdout);
    assert.equal(json.ok, false);
    assert.equal(json.command, "verify");
    assert.equal(json.reason, "verify_failed");
    assert.doesNotMatch(result.stderr, /^\s+at /m);

    const report = JSON.parse(fs.readFileSync(path.join(f.reviewDir, "verify.json"), "utf-8"));
    assert.equal(report.ok, false);
    assert.ok(
      report.failures.some((failure: { name: string }) => failure.name === "packet_unchanged"),
    );
  });

  void it("refuses review flags without a subcommand and a missing round as JSON", () => {
    const f = fixture();

    const stray = cli(["--task-dir", f.taskDir, "--round", "1", "--target", f.repo]);
    assert.equal(stray.code, 1);
    assert.match(stray.stderr, /--task-dir is only valid with a review-round subcommand/);

    const noRound = cli(["freeze", "--task-dir", f.taskDir, "--target", f.repo]);
    assert.equal(noRound.code, 1);
    const noRoundJson = JSON.parse(noRound.stdout);
    assert.equal(noRoundJson.ok, false);
    assert.equal(noRoundJson.reason, "invalid_arguments");
    assert.match(noRoundJson.message, /--round is required/);

    const badRound = cli([
      "freeze",
      "--task-dir",
      f.taskDir,
      "--round",
      "abc",
      "--target",
      f.repo,
    ]);
    assert.equal(badRound.code, 1);
    const badRoundJson = JSON.parse(badRound.stdout);
    assert.equal(badRoundJson.ok, false);
    assert.equal(badRoundJson.reason, "invalid_arguments");
    assert.match(badRoundJson.message, /--round must be a positive integer/);
  });

  void it("refuses parse-level argument errors of review subcommands as JSON", () => {
    const f = fixture();

    // F8: an unknown flag on a review subcommand exits 1 with compact JSON on
    // stdout, no stack trace.
    const bogus = cli(["freeze", "--task-dir", f.taskDir, "--round", "1", "--target", f.repo, "--bogus"]);
    assert.equal(bogus.code, 1);
    const bogusJson = JSON.parse(bogus.stdout);
    assert.equal(bogusJson.ok, false);
    assert.equal(bogusJson.command, "freeze");
    assert.equal(bogusJson.reason, "invalid_arguments");
    assert.match(bogusJson.message, /unknown option: --bogus/);
    assert.doesNotMatch(bogus.stderr, /^\s+at /m);

    // F8: a missing required flag on record exits 1 with compact JSON.
    const noStatus = cli(["record", "--task-dir", f.taskDir, "--round", "1"]);
    assert.equal(noStatus.code, 1);
    const noStatusJson = JSON.parse(noStatus.stdout);
    assert.equal(noStatusJson.ok, false);
    assert.equal(noStatusJson.command, "record");
    assert.equal(noStatusJson.reason, "invalid_arguments");
    assert.match(noStatusJson.message, /--status is required/);
    assert.doesNotMatch(noStatus.stderr, /^\s+at /m);

    // F8: an invalid --round on verify exits 1 with compact JSON.
    const badRound = cli(["verify", "--task-dir", f.taskDir, "--round", "abc"]);
    assert.equal(badRound.code, 1);
    const badRoundJson = JSON.parse(badRound.stdout);
    assert.equal(badRoundJson.ok, false);
    assert.equal(badRoundJson.command, "verify");
    assert.equal(badRoundJson.reason, "invalid_arguments");
    assert.match(badRoundJson.message, /--round must be a positive integer/);
    assert.doesNotMatch(badRound.stderr, /^\s+at /m);
  });

  void it("documents the review commands in help without stats or --deliver", () => {
    const result = cli(["--help"]);

    assert.equal(result.code, 0);
    assert.match(result.stdout, /freeze\s+--task-dir/);
    assert.match(result.stdout, /packet\s+--task-dir/);
    assert.match(result.stdout, /verify\s+--task-dir/);
    assert.match(result.stdout, /record\s+--task-dir/);
    assert.doesNotMatch(result.stdout, /\bstats\b/);
    assert.doesNotMatch(result.stdout, /--deliver/);
  });
});