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
  type LaneFinding,
  type LaneResult,
  type Receipt,
  type Revision,
} from "../../v2/review-round.ts";
import {
  DEFAULT_LANES,
  packet,
  type PinnedPacket,
} from "../../v2/review-round-packet.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-review-packet-"));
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

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, canonicalJson(value));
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

/** Writes `review-rN/revision.json` + `manifest.json` by hand (non-git mode). */
function pinManifestRound(taskDir: string, round: number, extra?: Partial<Revision>): void {
  const reviewDir = path.join(taskDir, `review-r${round}`);
  fs.mkdirSync(reviewDir, { recursive: true });
  const manifest = [{ path: "a.txt", sha256: sha256("alpha\n"), size: 6 }];
  fs.writeFileSync(path.join(reviewDir, "manifest.json"), canonicalJson(manifest));
  const revision: Revision = {
    round,
    target: taskDir,
    manifestRoot: taskDir,
    paths: ["a.txt"],
    scope: ["a.txt"],
    manifestSha256: sha256(canonicalJson(manifest)),
    frozenAt: "2026-12-25T00:00:00.000Z",
    ...extra,
  };
  fs.writeFileSync(path.join(reviewDir, "revision.json"), canonicalJson(revision));
}

function writePacketFile(taskDir: string, text: string): string {
  const file = path.join(taskDir, "packet-source.md");
  fs.writeFileSync(file, text, "utf-8");
  return file;
}

const LANE = "reviewer-start-hy4-flash-high";

function writeReceipt(taskDir: string, dirRound: number, lanes: string[], receiptRound?: number): void {
  const receipt: Receipt = {
    round: receiptRound ?? dirRound,
    status: "needs_changes",
    packetSha256: "a".repeat(64),
    revisionSha256: "b".repeat(64),
    lanes,
    openDisputed: [],
    timestamps: { recordedAt: "2026-12-25T00:00:00.000Z" },
  };
  writeJson(path.join(taskDir, `review-r${dirRound}`, "receipt.json"), receipt);
}

function writeLaneResult(taskDir: string, dirRound: number, lane: string, findings: LaneFinding[]): void {
  const result: LaneResult = {
    lane,
    packetSha256: "a".repeat(64),
    revisionSha256: "b".repeat(64),
    status: findings.length > 0 ? "changes_requested" : "pass",
    findings,
    evidence: findings.length > 0 ? ["evidence"] : [],
    residual_risks: [],
  };
  writeJson(path.join(taskDir, `review-r${dirRound}`, `${lane}.json`), result);
}

function readPacketJson(taskDir: string, round: number): PinnedPacket {
  return JSON.parse(
    fs.readFileSync(path.join(taskDir, `review-r${round}`, "packet.json"), "utf-8"),
  ) as PinnedPacket;
}

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("review-round packet", () => {
  it("pins a git packet: hashes, default lanes, canonical packet.md, 0400 inputs, scratch", () => {
    const repo = gitRepo();
    const taskDir = path.join(repo, "task");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# Example changed\n", "utf-8");
    freeze({ taskDir, round: 1, target: repo });

    const packetText = "# Packet\n\nPlain review packet, no placeholders.\n";
    const pinned = packet({ taskDir, round: 1, file: writePacketFile(taskDir, packetText) });

    const reviewDir = path.join(taskDir, "review-r1");
    assert.deepEqual(pinned.lanes, [...DEFAULT_LANES]);
    assert.equal(pinned.packetSha256, sha256(packetText));
    assert.equal(
      pinned.revisionSha256,
      sha256(fs.readFileSync(path.join(reviewDir, "revision.json"))),
    );
    assert.deepEqual(
      pinned.inputs.map((input) => input.path),
      ["inputs/diff.txt", "inputs/method.md"],
    );
    for (const input of pinned.inputs) {
      assert.equal(input.mode, "0400");
      const abs = path.join(reviewDir, input.path);
      assert.equal(modeOf(abs), 0o400);
      assert.ok(fs.statSync(abs).isFile());
    }
    assert.equal(fs.readFileSync(path.join(reviewDir, "inputs", "method.md"), "utf-8"), packetText);
    assert.equal(
      fs.readFileSync(path.join(reviewDir, "inputs", "diff.txt"), "utf-8"),
      fs.readFileSync(path.join(reviewDir, "diff.txt"), "utf-8"),
    );
    assert.equal(fs.readFileSync(path.join(reviewDir, "packet.md"), "utf-8"), packetText);
    assert.ok(fs.statSync(path.join(reviewDir, "scratch")).isDirectory());
    assert.deepEqual(readPacketJson(taskDir, 1), pinned);
  });

  it("non-git packet copies manifest.json as the frozen input", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });

    const pinned = packet({ taskDir: dir, round: 1, file: writePacketFile(dir, "# Packet\n") });

    const reviewDir = path.join(dir, "review-r1");
    assert.deepEqual(
      pinned.inputs.map((input) => input.path),
      ["inputs/manifest.json", "inputs/method.md"],
    );
    assert.equal(
      fs.readFileSync(path.join(reviewDir, "inputs", "manifest.json"), "utf-8"),
      fs.readFileSync(path.join(reviewDir, "manifest.json"), "utf-8"),
    );
    assert.equal(modeOf(path.join(reviewDir, "inputs", "method.md")), 0o400);
    assert.equal(modeOf(path.join(reviewDir, "inputs", "manifest.json")), 0o400);
  });

  it("refuses unfilled placeholders by each SPEC regex", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });

    const cases: string[] = [
      "owner {{owner_name}} here\n", // /\{\{[^{}]*\}\}/
      "list [вставить сюда]\n", // brackets with вставить
      "TODO: fill me\n", // bare TODO word
      "markup <вставить текст>\n", // angle brackets with встав
    ];
    for (const text of cases) {
      const err = captureReviewRoundError(() =>
        packet({ taskDir: dir, round: 1, file: writePacketFile(dir, text) }),
      );
      assert.equal(err.reason, "packet_placeholder", `text: ${text}`);
    }
  });

  it("refuses without revision.json", () => {
    const dir = tempDir();
    const err = captureReviewRoundError(() =>
      packet({ taskDir: dir, round: 1, file: writePacketFile(dir, "# Packet\n") }),
    );
    assert.equal(err.reason, "revision_missing");
  });

  it("refuses regeneration of a pinned packet", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });
    const file = writePacketFile(dir, "# Packet\n");
    packet({ taskDir: dir, round: 1, file });

    const err = captureReviewRoundError(() => packet({ taskDir: dir, round: 1, file }));
    assert.equal(err.reason, "packet_already_pinned");
  });

  it("refuses symlinks in the method baseline source", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });

    const baseline = tempDir();
    fs.writeFileSync(path.join(baseline, "real.md"), "real\n", "utf-8");
    fs.symlinkSync(path.join(baseline, "real.md"), path.join(baseline, "link.md"));

    const err = captureReviewRoundError(() =>
      packet({
        taskDir: dir,
        round: 1,
        file: writePacketFile(dir, "# Packet\n"),
        methodBaseline: baseline,
      }),
    );
    assert.equal(err.reason, "symlink_not_allowed");
  });

  it("refuses symlinks already in inputs/", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });
    fs.mkdirSync(path.join(dir, "review-r1", "inputs"), { recursive: true });
    fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "review-r1", "inputs", "stale.md"));

    const err = captureReviewRoundError(() =>
      packet({ taskDir: dir, round: 1, file: writePacketFile(dir, "# Packet\n") }),
    );
    assert.equal(err.reason, "symlink_not_allowed");
  });

  it("refuses foreign files in inputs/", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });
    fs.mkdirSync(path.join(dir, "review-r1", "inputs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "review-r1", "inputs", "extra.txt"), "extra\n", "utf-8");

    const err = captureReviewRoundError(() =>
      packet({ taskDir: dir, round: 1, file: writePacketFile(dir, "# Packet\n") }),
    );
    assert.equal(err.reason, "foreign_input");
  });

  it("copies the method baseline recursively into inputs/method", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });

    const baseline = tempDir();
    fs.writeFileSync(path.join(baseline, "method.md"), "baseline method\n", "utf-8");
    fs.mkdirSync(path.join(baseline, "sub"), { recursive: true });
    fs.writeFileSync(path.join(baseline, "sub", "deep.md"), "deep\n", "utf-8");

    const pinned = packet({
      taskDir: dir,
      round: 1,
      file: writePacketFile(dir, "# Packet\n"),
      methodBaseline: baseline,
    });

    const reviewDir = path.join(dir, "review-r1");
    assert.deepEqual(
      pinned.inputs.map((input) => input.path),
      ["inputs/manifest.json", "inputs/method/method.md", "inputs/method/sub/deep.md"],
    );
    assert.equal(
      fs.readFileSync(path.join(reviewDir, "inputs", "method", "method.md"), "utf-8"),
      "baseline method\n",
    );
    assert.equal(
      fs.readFileSync(path.join(reviewDir, "inputs", "method", "sub", "deep.md"), "utf-8"),
      "deep\n",
    );
    assert.equal(modeOf(path.join(reviewDir, "inputs", "method", "method.md")), 0o400);
    assert.ok(!fs.existsSync(path.join(reviewDir, "inputs", "method.md")));
  });

  it("rewrites inputs fresh without reusing existing files", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n", "utf-8");
    freeze({ taskDir: dir, round: 1, target: dir, paths: ["a.txt"] });
    const file = writePacketFile(dir, "# Packet\n");
    packet({ taskDir: dir, round: 1, file });

    // Unpin and stale the inputs, then repack: old bytes must not survive.
    fs.rmSync(path.join(dir, "review-r1", "packet.json"));
    const stale = path.join(dir, "review-r1", "inputs", "method.md");
    fs.chmodSync(stale, 0o644);
    fs.writeFileSync(stale, "stale content\n", "utf-8");

    const pinned = packet({ taskDir: dir, round: 1, file });
    assert.equal(fs.readFileSync(stale, "utf-8"), "# Packet\n");
    assert.equal(modeOf(stale), 0o400);
    assert.equal(pinned.packetSha256, sha256("# Packet\n"));
  });

  it("requires the owner decision verbatim in packet.md", () => {
    const dir = tempDir();
    pinManifestRound(dir, 1, { ownerContinue: "продолжаем, решение владельца дословно" });

    const without = captureReviewRoundError(() =>
      packet({ taskDir: dir, round: 1, file: writePacketFile(dir, "# Packet\n\nбез решения\n") }),
    );
    assert.equal(without.reason, "owner_continue_missing");

    const pinned = packet({
      taskDir: dir,
      round: 1,
      file: writePacketFile(dir, "# Packet\n\nпродолжаем, решение владельца дословно\n"),
    });
    assert.equal(pinned.packetSha256, sha256("# Packet\n\nпродолжаем, решение владельца дословно\n"));
  });

  it("closes every finding of the previous receipt (fixed and disputed forms)", () => {
    const dir = tempDir();
    pinManifestRound(dir, 2);
    writeReceipt(dir, 1, [LANE]);
    writeLaneResult(dir, 1, LANE, [
      { severity: "major", file: "a.ts", line: 1, problem: "first" },
      { severity: "minor", file: "b.ts", problem: "second" },
    ]);

    const pinned = packet({
      taskDir: dir,
      round: 2,
      file: writePacketFile(
        dir,
        `# Packet\n\n## Закрытие замечаний\n- ${LANE}#1: нарушено → исправлено → тесты → evidence\n- ${LANE}#2: оспорено → evidence\n`,
      ),
    });
    assert.deepEqual(pinned.lanes, [...DEFAULT_LANES]);
    assert.deepEqual(readPacketJson(dir, 2).lanes, [...DEFAULT_LANES]);
  });

  it("refuses when a finding is not covered", () => {
    const dir = tempDir();
    pinManifestRound(dir, 2);
    writeReceipt(dir, 1, [LANE]);
    writeLaneResult(dir, 1, LANE, [
      { severity: "major", file: "a.ts", line: 1, problem: "first" },
      { severity: "minor", file: "b.ts", problem: "second" },
    ]);

    const err = captureReviewRoundError(() =>
      packet({
        taskDir: dir,
        round: 2,
        file: writePacketFile(
          dir,
          `# Packet\n\n## Закрытие замечаний\n- ${LANE}#1: исправлено → тесты → evidence\n`,
        ),
      }),
    );
    assert.equal(err.reason, "closure_incomplete");
    assert.ok(err.message.includes(`${LANE}#2`), err.message);
  });

  it("refuses round N>1 without the previous receipt", () => {
    const dir = tempDir();
    pinManifestRound(dir, 2);

    const err = captureReviewRoundError(() =>
      packet({
        taskDir: dir,
        round: 2,
        file: writePacketFile(dir, `# Packet\n\n## Закрытие замечаний\n- ${LANE}#1: исправлено → e\n`),
      }),
    );
    assert.equal(err.reason, "missing_receipt");
  });

  it("refuses a receipt that does not continue the round", () => {
    const dir = tempDir();
    pinManifestRound(dir, 3);
    // Receipt filed under r2 but its round is 1: a skipped round.
    writeReceipt(dir, 2, [LANE], 1);
    writeLaneResult(dir, 2, LANE, [{ severity: "major", file: "a.ts", line: 1, problem: "first" }]);

    const err = captureReviewRoundError(() =>
      packet({
        taskDir: dir,
        round: 3,
        file: writePacketFile(dir, `# Packet\n\n## Закрытие замечаний\n- ${LANE}#1: исправлено → e\n`),
      }),
    );
    assert.equal(err.reason, "round_gap");
  });

  it("refuses when a receipt lane has no result file", () => {
    const dir = tempDir();
    pinManifestRound(dir, 2);
    writeReceipt(dir, 1, [LANE, "reviewer-final-hy4-flash-high"]);
    writeLaneResult(dir, 1, LANE, [{ severity: "major", file: "a.ts", line: 1, problem: "first" }]);
    // reviewer-final-hy4-flash-high carries no <lane>.json.

    const err = captureReviewRoundError(() =>
      packet({
        taskDir: dir,
        round: 2,
        file: writePacketFile(dir, `# Packet\n\n## Закрытие замечаний\n- ${LANE}#1: исправлено → e\n`),
      }),
    );
    assert.equal(err.reason, "lane_result_missing");
  });

  it("refuses a disputed line without evidence after the arrow", () => {
    const dir = tempDir();
    pinManifestRound(dir, 2);
    writeReceipt(dir, 1, [LANE]);
    writeLaneResult(dir, 1, LANE, [{ severity: "major", file: "a.ts", line: 1, problem: "first" }]);

    const err = captureReviewRoundError(() =>
      packet({
        taskDir: dir,
        round: 2,
        file: writePacketFile(dir, `# Packet\n\n## Закрытие замечаний\n- ${LANE}#1: оспорено\n`),
      }),
    );
    assert.equal(err.reason, "disputed_without_evidence");
  });

  it("refuses a fixed line without evidence after the arrow", () => {
    const dir = tempDir();
    pinManifestRound(dir, 2);
    writeReceipt(dir, 1, [LANE]);
    writeLaneResult(dir, 1, LANE, [{ severity: "major", file: "a.ts", line: 1, problem: "first" }]);

    const err = captureReviewRoundError(() =>
      packet({
        taskDir: dir,
        round: 2,
        file: writePacketFile(dir, `# Packet\n\n## Закрытие замечаний\n- ${LANE}#1: исправлено\n`),
      }),
    );
    assert.equal(err.reason, "closure_malformed_line");
  });

  it("validates explicit lanes against canonical names", () => {
    const dir = tempDir();
    pinManifestRound(dir, 1);

    const unknown = captureReviewRoundError(() =>
      packet({ taskDir: dir, round: 1, file: writePacketFile(dir, "# Packet\n"), lanes: ["astra"] }),
    );
    assert.equal(unknown.reason, "unknown_lane");

    const empty = captureReviewRoundError(() =>
      packet({ taskDir: dir, round: 1, file: writePacketFile(dir, "# Packet\n"), lanes: [] }),
    );
    assert.equal(empty.reason, "invalid_lanes");

    const pinned = packet({
      taskDir: dir,
      round: 1,
      file: writePacketFile(dir, "# Packet\n"),
      lanes: ["verifier-strata-xhigh"],
    });
    assert.deepEqual(pinned.lanes, ["verifier-strata-xhigh"]);
    assert.deepEqual(readPacketJson(dir, 1).lanes, ["verifier-strata-xhigh"]);
  });
});