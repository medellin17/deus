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
  type LaneFinding,
  type LaneResult,
  type Receipt,
} from "../../v2/review-round.ts";
import { DEFAULT_LANES, packet, type PinnedPacket } from "../../v2/review-round-packet.ts";
import { verify, type VerifyReport } from "../../v2/review-round-verify.ts";
import {
  parseLaneClaim,
  record,
  type LaneClaimStatus,
  type RecordLaneClaim,
} from "../../v2/review-round-record.ts";
import type { VerdictDefect, VerdictName } from "../../v2/verdict.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-review-record-"));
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

const PACKET_TEXT = "# Packet\n\nPlain review packet for record tests.\n";
const LANE1 = DEFAULT_LANES[0];
const LANE2 = DEFAULT_LANES[1];
const RUN_ID = "run-c5test";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, canonicalJson(value));
}

function writePacketFile(taskDir: string, text: string): string {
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

/** freeze + packet for a git round; returns the repo and the task dir. */
function pinnedGitRound(): { repo: string; taskDir: string } {
  const repo = gitRepo();
  const taskDir = path.join(repo, "task");
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Example changed\n", "utf-8");
  freeze({ taskDir, round: 1, target: repo });
  packet({ taskDir, round: 1, file: writePacketFile(taskDir, PACKET_TEXT) });
  return { repo, taskDir };
}

function readPacketJson(taskDir: string, round = 1): PinnedPacket {
  return JSON.parse(
    fs.readFileSync(path.join(taskDir, `review-r${round}`, "packet.json"), "utf-8"),
  ) as PinnedPacket;
}

function reviewDir(taskDir: string, round = 1): string {
  return path.join(taskDir, `review-r${round}`);
}

function claim(lane: string, status: LaneClaimStatus, result: string, meta?: { runId: string; step: string }): RecordLaneClaim {
  return { lane, status, result, ...(meta === undefined ? {} : { meta }) };
}

function realClaim(lane: string, status: VerdictName, step: string): RecordLaneClaim {
  return claim(lane, status, `${lane}.json`, { runId: RUN_ID, step });
}

interface LaneFields {
  laneName?: string;
  status?: VerdictName;
  findings?: LaneFinding[];
  evidence?: string[];
  residual_risks?: string[];
  withdrawnFindings?: string[];
  packetSha256?: string;
  revisionSha256?: string;
  raw?: string;
}

function writeLaneResult(taskDir: string, round: number, lane: string, fields: LaneFields = {}): void {
  const file = path.join(reviewDir(taskDir, round), `${lane}.json`);
  if (fields.raw !== undefined) {
    fs.writeFileSync(file, fields.raw, "utf-8");
    return;
  }
  const pinned = readPacketJson(taskDir, round);
  const result: LaneResult = {
    lane: fields.laneName ?? lane,
    packetSha256: fields.packetSha256 ?? pinned.packetSha256,
    revisionSha256: fields.revisionSha256 ?? pinned.revisionSha256,
    status: fields.status ?? "pass",
    findings: fields.findings ?? [],
    evidence: fields.evidence ?? [],
    residual_risks: fields.residual_risks ?? [],
    ...(fields.withdrawnFindings === undefined ? {} : { withdrawnFindings: fields.withdrawnFindings }),
  };
  writeJson(file, result);
}

/**
 * Writes `.deus/runs/<RUN_ID>/run.json` under the task dir's parent. By
 * default it carries `reviewRound` bound to the current round's pinned
 * packet (F7: `record` refuses a run.json without a matching `reviewRound`);
 * pass an explicit `reviewRound` to model foreign runner metadata.
 */
function writeRunJson(taskDir: string, round: number, steps: Array<Record<string, unknown>>, reviewRound?: Record<string, unknown>): void {
  const dir = path.join(path.dirname(path.resolve(taskDir)), ".deus", "runs", RUN_ID);
  fs.mkdirSync(dir, { recursive: true });
  const state: Record<string, unknown> = { version: 1, runId: RUN_ID, steps };
  state.reviewRound = reviewRound ?? {
    taskDir,
    round,
    packetSha256: readPacketJson(taskDir, round).packetSha256,
    status: "ok",
  };
  writeJson(path.join(dir, "run.json"), state);
}

function succeededStep(stepId: string, defect?: VerdictDefect): Record<string, unknown> {
  return {
    stepId,
    status: "succeeded",
    ...(defect === undefined ? {} : { verdict: { verdict: "changes_requested", defect } }),
  };
}

function failedStep(stepId: string): Record<string, unknown> {
  return { stepId, status: "failed" };
}

/** Writes the previous round's lane result and receipt by hand (string lanes). */
function writePreviousRound(taskDir: string, lane: string, findings: LaneFinding[], openDisputed: string[]): void {
  const pinned = readPacketJson(taskDir, 1);
  writeJson(path.join(reviewDir(taskDir, 1), `${lane}.json`), {
    lane,
    packetSha256: pinned.packetSha256,
    revisionSha256: pinned.revisionSha256,
    status: findings.length > 0 ? "changes_requested" : "pass",
    findings,
    evidence: findings.length > 0 ? ["previous evidence"] : [],
    residual_risks: [],
  } satisfies LaneResult);
  writeJson(path.join(reviewDir(taskDir, 1), "receipt.json"), {
    round: 1,
    status: findings.length > 0 ? "needs_changes" : "accepted",
    packetSha256: pinned.packetSha256,
    revisionSha256: pinned.revisionSha256,
    lanes: [lane],
    openDisputed,
    timestamps: { recordedAt: "2026-12-25T00:00:00.000Z" },
  });
}

function readReceipt(taskDir: string, round = 1): Receipt {
  return JSON.parse(
    fs.readFileSync(path.join(reviewDir(taskDir, round), "receipt.json"), "utf-8"),
  ) as Receipt;
}

function readVerifyJson(taskDir: string, round = 1): VerifyReport {
  return JSON.parse(
    fs.readFileSync(path.join(reviewDir(taskDir, round), "verify.json"), "utf-8"),
  ) as VerifyReport;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("review-round record lane grammar", () => {
  it("parses the lane claim grammar with and without meta", () => {
    const bare = parseLaneClaim(`${LANE1}:pass:none`);
    assert.deepEqual(bare, { lane: LANE1, status: "pass", result: "none" });

    const withMeta = parseLaneClaim(`${LANE1}:changes_requested:${LANE1}.json:runId=${RUN_ID},step=s1`);
    assert.deepEqual(withMeta, {
      lane: LANE1,
      status: "changes_requested",
      result: `${LANE1}.json`,
      meta: { runId: RUN_ID, step: "s1" },
    });

    const unavailable = parseLaneClaim(`${LANE2}:unavailable:none`);
    assert.equal(unavailable.status, "unavailable");
  });

  it("refuses malformed lane specs and meta", () => {
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`${LANE1}:pass`)).reason, "invalid_lane_spec");
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`${LANE1}:bogus:none`)).reason, "invalid_lane_spec");
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`:pass:none`)).reason, "invalid_lane_spec");
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`${LANE1}:pass:none:`)).reason, "invalid_lane_meta");
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`${LANE1}:pass:none:runId=${RUN_ID}`)).reason, "invalid_lane_meta");
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`${LANE1}:pass:none:step=s1`)).reason, "invalid_lane_meta");
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`${LANE1}:pass:none:foo=1,step=s1`)).reason, "invalid_lane_meta");
    assert.equal(captureReviewRoundError(() => parseLaneClaim(`${LANE1}:pass:none:runId=${RUN_ID},step=s1,step=s2`)).reason, "invalid_lane_meta");
  });
});

describe("review-round record", () => {
  it("records accepted when every lane passes cleanly and writes the receipt", () => {
    const { repo, taskDir } = pinnedGitRound();
    const pinned = readPacketJson(taskDir);
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"], residual_risks: ["r1"] });
    writeLaneResult(taskDir, 1, LANE2, { evidence: ["e2"] });

    const result = record({
      taskDir,
      round: 1,
      status: "accepted",
      lanes: [realClaim(LANE1, "pass", "s1"), realClaim(LANE2, "pass", "s2")],
    });

    assert.equal(result.receipt.round, 1);
    assert.equal(result.receipt.status, "accepted");
    assert.equal(result.receipt.packetSha256, pinned.packetSha256);
    assert.equal(result.receipt.revisionSha256, pinned.revisionSha256);
    assert.deepEqual(result.receipt.lanes, [LANE1, LANE2]);
    assert.deepEqual(result.receipt.openDisputed, []);
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(result.receipt.timestamps.recordedAt));

    // The lane data stays in <lane>.json, not in the receipt.
    const laneFile = JSON.parse(
      fs.readFileSync(path.join(reviewDir(taskDir), `${LANE1}.json`), "utf-8"),
    ) as LaneResult;
    assert.deepEqual(laneFile.residual_risks, ["r1"]);
    assert.deepEqual(laneFile.evidence, ["e1"]);

    assert.deepEqual(readReceipt(taskDir), result.receipt);
    assert.equal(readVerifyJson(taskDir).ok, true);
    assert.equal(result.verdict.verdict, "pass");
    assert.equal(result.verdict.defect, "none");
  });

  it("records needs_changes when a lane carries findings", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, {
      status: "changes_requested",
      findings: [{ severity: "major", file: "a.ts", line: 1, problem: "first" }],
      evidence: ["e1"],
    });
    writeLaneResult(taskDir, 1, LANE2, { evidence: ["e2"] });

    const result = record({
      taskDir,
      round: 1,
      status: "needs_changes",
      lanes: [
        realClaim(LANE1, "changes_requested", "s1"),
        realClaim(LANE2, "pass", "s2"),
      ],
    });

    assert.equal(result.receipt.status, "needs_changes");
    assert.equal(result.verdict.verdict, "changes_requested");
    assert.equal(result.verdict.findings.length, 1);
    assert.deepEqual(readReceipt(taskDir).lanes, [LANE1, LANE2]);
    const laneFile = JSON.parse(
      fs.readFileSync(path.join(reviewDir(taskDir), `${LANE1}.json`), "utf-8"),
    ) as LaneResult;
    assert.deepEqual(laneFile.findings, [
      { severity: "major", file: "a.ts", line: 1, problem: "first" },
    ]);
  });

  it("records incomplete when a lane is absent", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const result = record({
      taskDir,
      round: 1,
      status: "incomplete",
      lanes: [realClaim(LANE1, "pass", "s1")],
      unavailable: [],
    });

    assert.equal(result.receipt.status, "incomplete");
    assert.equal(result.verdict.verdict, "blocked");
    // Only lanes with a current result are in the receipt; LANE2 is absent.
    assert.deepEqual(result.receipt.lanes, [LANE1]);
  });

  it("records incomplete when both lanes are unavailable", () => {
    const { taskDir } = pinnedGitRound();

    const result = record({
      taskDir,
      round: 1,
      status: "incomplete",
      lanes: [],
      unavailable: [LANE1, LANE2],
    });

    assert.equal(result.receipt.status, "incomplete");
    assert.equal(result.verdict.verdict, "blocked");
    assert.equal(result.verdict.defect, "environment");
    assert.deepEqual(result.verdict.evidence, [`record: round 1 has no mandatory check`]);
    // Both lanes unavailable: no lane carries a current result.
    assert.deepEqual(result.receipt.lanes, []);
  });

  it("closes the round on one clean lane while the other is unavailable", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const result = record({
      taskDir,
      round: 1,
      status: "accepted",
      lanes: [realClaim(LANE1, "pass", "s1")],
      unavailable: [LANE2],
    });

    assert.equal(result.receipt.status, "accepted");
    // The unavailable lane stays out of the receipt.
    assert.deepEqual(result.receipt.lanes, [LANE1]);
  });

  it("keeps optional advice out of the matrix", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"], residual_risks: ["advice only"] });

    const result = record({
      taskDir,
      round: 1,
      status: "accepted",
      lanes: [realClaim(LANE1, "pass", "s1")],
      unavailable: [LANE2],
    });

    assert.equal(result.receipt.status, "accepted");
    assert.deepEqual(result.receipt.lanes, [LANE1]);
    // Optional advice lives in the lane result, not in the receipt.
    const laneFile = JSON.parse(
      fs.readFileSync(path.join(reviewDir(taskDir), `${LANE1}.json`), "utf-8"),
    ) as LaneResult;
    assert.deepEqual(laneFile.residual_risks, ["advice only"]);
  });

  it("prefers needs_changes over incomplete without voting", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, {
      status: "changes_requested",
      findings: [{ severity: "major", file: "a.ts", line: 1, problem: "first" }],
      evidence: ["e1"],
    });

    const result = record({
      taskDir,
      round: 1,
      status: "needs_changes",
      lanes: [realClaim(LANE1, "changes_requested", "s1")],
    });

    assert.equal(result.receipt.status, "needs_changes");
  });

  it("records incomplete for a malformed lane claim", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE2, { evidence: ["e2"] });

    const result = record({
      taskDir,
      round: 1,
      status: "incomplete",
      lanes: [
        claim(LANE1, "malformed", "none"),
        realClaim(LANE2, "pass", "s2"),
      ],
    });

    assert.equal(result.receipt.status, "incomplete");
    // The malformed lane stays out of the receipt; only LANE2 has a result.
    assert.deepEqual(result.receipt.lanes, [LANE2]);
  });

  it("records incomplete for failed, cancelled and question-only lanes", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const result = record({
      taskDir,
      round: 1,
      status: "incomplete",
      lanes: [
        realClaim(LANE1, "pass", "s1"),
        claim(LANE2, "incomplete", "none"),
      ],
    });

    assert.equal(result.receipt.status, "incomplete");
    // The question-only lane stays out of the receipt; only LANE1 has a result.
    assert.deepEqual(result.receipt.lanes, [LANE1]);
  });

  it("records incomplete when no lane carries a mandatory check", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, { status: "changes_requested", findings: [], evidence: [] });
    writeLaneResult(taskDir, 1, LANE2, { evidence: ["e2"] });

    const result = record({
      taskDir,
      round: 1,
      status: "incomplete",
      lanes: [
        realClaim(LANE1, "changes_requested", "s1"),
        realClaim(LANE2, "pass", "s2"),
      ],
    });

    assert.equal(result.receipt.status, "incomplete");
    assert.equal(result.verdict.verdict, "blocked");
  });

  it("matrix F4: blocked with evidence and no findings keeps the round incomplete", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });
    writeLaneResult(taskDir, 1, LANE2, { status: "blocked", evidence: ["e2"] });

    const result = record({
      taskDir,
      round: 1,
      status: "incomplete",
      lanes: [realClaim(LANE1, "pass", "s1"), realClaim(LANE2, "blocked", "s2")],
    });

    assert.equal(result.receipt.status, "incomplete");
    assert.equal(result.verdict.verdict, "blocked");
    // Both lanes carry a current result; the blocked lane does not close the round.
    assert.deepEqual(result.receipt.lanes, [LANE1, LANE2]);
  });

  it("matrix F4: a substantive pass lane closes the round only against an unavailable sibling", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const result = record({
      taskDir,
      round: 1,
      status: "accepted",
      lanes: [realClaim(LANE1, "pass", "s1")],
      unavailable: [LANE2],
    });

    assert.equal(result.receipt.status, "accepted");
    // The unavailable lane stays out of the receipt.
    assert.deepEqual(result.receipt.lanes, [LANE1]);
  });

  it("matrix F4: a finding on a blocked lane still forces needs_changes", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });
    writeLaneResult(taskDir, 1, LANE2, {
      status: "blocked",
      findings: [{ severity: "major", file: "a.ts", line: 1, problem: "boom" }],
      evidence: ["e2"],
    });

    const result = record({
      taskDir,
      round: 1,
      status: "needs_changes",
      lanes: [realClaim(LANE1, "pass", "s1"), realClaim(LANE2, "blocked", "s2")],
    });

    assert.equal(result.receipt.status, "needs_changes");
    assert.equal(result.verdict.verdict, "changes_requested");
    assert.equal(result.verdict.findings.length, 1);
  });

  it("dedupes identical findings across lanes in the verdict", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, {
      status: "changes_requested",
      findings: [{ severity: "minor", file: "a.ts", line: 10, problem: "same" }],
      evidence: ["e1"],
    });
    writeLaneResult(taskDir, 1, LANE2, {
      status: "changes_requested",
      findings: [{ severity: "critical", file: "a.ts", line: 10, problem: "same" }],
      evidence: ["e2"],
    });

    const result = record({
      taskDir,
      round: 1,
      status: "needs_changes",
      lanes: [
        realClaim(LANE1, "changes_requested", "s1"),
        realClaim(LANE2, "changes_requested", "s2"),
      ],
    });

    assert.equal(result.verdict.findings.length, 1);
    assert.equal(result.verdict.findings[0].severity, "critical");
    // Dedupe happens in the verdict; each lane file keeps its own finding.
    assert.deepEqual(readReceipt(taskDir).lanes, [LANE1, LANE2]);
    const laneFile1 = JSON.parse(
      fs.readFileSync(path.join(reviewDir(taskDir), `${LANE1}.json`), "utf-8"),
    ) as LaneResult;
    const laneFile2 = JSON.parse(
      fs.readFileSync(path.join(reviewDir(taskDir), `${LANE2}.json`), "utf-8"),
    ) as LaneResult;
    assert.equal(laneFile1.findings.length, 1);
    assert.equal(laneFile2.findings.length, 1);
  });

  it("normalizes blocked+plan with a deterministic evidence note", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1", "plan")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const result = record({
      taskDir,
      round: 1,
      status: "incomplete",
      lanes: [realClaim(LANE1, "pass", "s1")],
    });

    assert.equal(result.receipt.status, "incomplete");
    assert.equal(result.verdict.verdict, "blocked");
    assert.equal(result.verdict.defect, "code");
    assert.ok(
      result.verdict.evidence.includes("record: round defect plan normalized to code (blocked cannot carry plan)"),
      JSON.stringify(result.verdict.evidence),
    );
  });

  it("refuses accepted with findings", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, {
      status: "changes_requested",
      findings: [{ severity: "major", file: "a.ts", line: 1, problem: "first" }],
      evidence: ["e1"],
    });
    writeLaneResult(taskDir, 1, LANE2, { evidence: ["e2"] });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [
          realClaim(LANE1, "changes_requested", "s1"),
          realClaim(LANE2, "pass", "s2"),
        ],
      }),
    );
    assert.equal(err.reason, "accepted_with_findings");
    assert.ok(!fs.existsSync(path.join(reviewDir(taskDir), "receipt.json")));
  });

  it("retains an open disputed finding until the raising lane withdraws it", () => {
    const { repo, taskDir } = pinnedGitRound();
    writePreviousRound(taskDir, LANE1, [{ severity: "major", file: "a.ts", line: 1, problem: "first" }], []);
    freeze({ taskDir, round: 2, target: repo });
    packet({
      taskDir,
      round: 2,
      file: writePacketFile(taskDir, `# Packet r2\n\n## Закрытие замечаний\n- ${LANE1}#1: оспорено → evidence\n`),
    });
    writeRunJson(taskDir, 2, [succeededStep("s1")]);
    writeLaneResult(taskDir, 2, LANE1, { evidence: ["e2"] });

    const options = {
      taskDir,
      round: 2,
      lanes: [realClaim(LANE1, "pass", "s1")],
      unavailable: [LANE2],
    };

    const blocked = captureReviewRoundError(() => record({ ...options, status: "accepted" }));
    assert.equal(blocked.reason, "accepted_with_open_disputed");

    const result = record({ ...options, status: "needs_changes" });
    assert.equal(result.receipt.status, "needs_changes");
    assert.deepEqual(result.receipt.openDisputed, [`${LANE1}#1`]);
  });

  it("resolves a disputed finding when the raising lane withdraws it", () => {
    const { repo, taskDir } = pinnedGitRound();
    writePreviousRound(taskDir, LANE1, [{ severity: "major", file: "a.ts", line: 1, problem: "first" }], []);
    freeze({ taskDir, round: 2, target: repo });
    packet({
      taskDir,
      round: 2,
      file: writePacketFile(taskDir, `# Packet r2\n\n## Закрытие замечаний\n- ${LANE1}#1: оспорено → evidence\n`),
    });
    // Round 2 receipt (string lanes, open dispute) filed by hand; round 3 records.
    const pinned2 = readPacketJson(taskDir, 2);
    writeJson(path.join(reviewDir(taskDir, 2), `${LANE1}.json`), {
      lane: LANE1,
      packetSha256: pinned2.packetSha256,
      revisionSha256: pinned2.revisionSha256,
      status: "pass",
      findings: [],
      evidence: ["e2"],
      residual_risks: [],
    } satisfies LaneResult);
    writeJson(path.join(reviewDir(taskDir, 2), "receipt.json"), {
      round: 2,
      status: "needs_changes",
      packetSha256: pinned2.packetSha256,
      revisionSha256: pinned2.revisionSha256,
      lanes: [LANE1],
      openDisputed: [`${LANE1}#1`],
      timestamps: { recordedAt: "2026-12-25T00:00:00.000Z" },
    });
    freeze({ taskDir, round: 3, target: repo });
    packet({
      taskDir,
      round: 3,
      file: writePacketFile(taskDir, `# Packet r3\n\n## Закрытие замечаний\n`),
    });
    writeRunJson(taskDir, 3, [succeededStep("s1")]);
    writeLaneResult(taskDir, 3, LANE1, {
      evidence: ["e3"],
      withdrawnFindings: [`${LANE1}#1`],
    });

    const result = record({
      taskDir,
      round: 3,
      status: "accepted",
      lanes: [realClaim(LANE1, "pass", "s1")],
      unavailable: [LANE2],
    });

    assert.equal(result.receipt.status, "accepted");
    assert.deepEqual(result.receipt.openDisputed, []);
  });

  it("refuses round N > 1 without the previous receipt with missing_receipt", () => {
    const { repo, taskDir } = pinnedGitRound();
    writePreviousRound(taskDir, LANE1, [], []);
    freeze({ taskDir, round: 2, target: repo });
    packet({
      taskDir,
      round: 2,
      file: writePacketFile(taskDir, "# Packet r2\n\n## Закрытие замечаний\n"),
    });

    // F2: the previous receipt is deleted after the packet was pinned —
    // `record` must refuse instead of silently reading an empty openDisputed.
    fs.rmSync(path.join(reviewDir(taskDir, 1), "receipt.json"));

    writeRunJson(taskDir, 2, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 2, LANE1, { evidence: ["e2"] });
    writeLaneResult(taskDir, 2, LANE2, { evidence: ["e2"] });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 2,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1"), realClaim(LANE2, "pass", "s2")],
      }),
    );
    assert.equal(err.reason, "missing_receipt");
    assert.ok(!fs.existsSync(path.join(reviewDir(taskDir, 2), "receipt.json")));
  });

  it("refuses a lane outside packet.json.lanes", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const viaClaim = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1"), claim("astra", "pass", "astra.json", { runId: RUN_ID, step: "s2" })],
        unavailable: [LANE2],
      }),
    );
    assert.equal(viaClaim.reason, "unknown_lane");

    const viaUnavailable = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: ["astra"],
      }),
    );
    assert.equal(viaUnavailable.reason, "unknown_lane");
  });

  it("refuses a lane claimed and unavailable at once, or twice", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const both = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE1],
      }),
    );
    assert.equal(both.reason, "duplicate_lane");

    const twice = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [realClaim(LANE1, "pass", "s1"), realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(twice.reason, "duplicate_lane");
  });

  it("refuses a result whose lane name differs from the file name", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { laneName: LANE2, evidence: ["e1"] });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1"), realClaim(LANE2, "pass", "s2")],
        // LANE2 file missing is fine; the mismatch fires on LANE1 first.
      }),
    );
    assert.equal(err.reason, "lane_file_mismatch");
  });

  it("refuses a result whose lane is outside the packet", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { laneName: "astra", evidence: ["e1"] });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "lane_not_in_packet");
  });

  it("refuses a result carrying foreign hashes", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, {
      evidence: ["e1"],
      packetSha256: "f".repeat(64),
    });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "lane_result_foreign");
  });

  it("refuses runner metadata from another packet", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")], {
      taskDir: path.join(repo, "task"),
      round: 1,
      packetSha256: "f".repeat(64),
      status: "ok",
    });
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "foreign_run_metadata");
  });

  it("refuses runner metadata without reviewRound (F7)", () => {
    const { repo, taskDir } = pinnedGitRound();
    // F7: a run.json with no `reviewRound` is foreign runner metadata and
    // refuses `foreign_run_metadata` instead of passing silently.
    const dir = path.join(repo, ".deus", "runs", RUN_ID);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "run.json"), { version: 1, runId: RUN_ID, steps: [succeededStep("s1")] });
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "foreign_run_metadata");
    assert.match(err.message, /reviewRound/);
    assert.ok(!fs.existsSync(path.join(reviewDir(taskDir), "receipt.json")));
  });

  it("refuses an unpublished run: no run.json, no step or a failed step", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });
    const lanes = [realClaim(LANE1, "pass", "s1")];
    const base = { taskDir, round: 1, status: "accepted" as const, lanes, unavailable: [LANE2] };

    const noRun = captureReviewRoundError(() => record(base));
    assert.equal(noRun.reason, "unpublished_run");

    writeRunJson(taskDir, 1, []);
    const noStep = captureReviewRoundError(() => record(base));
    assert.equal(noStep.reason, "unpublished_run");

    writeRunJson(taskDir, 1, [failedStep("s1")]);
    const failed = captureReviewRoundError(() => record(base));
    assert.equal(failed.reason, "unpublished_run");
  });

  it("refuses a real claim without meta or without a result", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const noMeta = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [claim(LANE1, "pass", `${LANE1}.json`)],
        unavailable: [LANE2],
      }),
    );
    assert.equal(noMeta.reason, "lane_meta_required");

    const noResult = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [claim(LANE1, "pass", "none", { runId: RUN_ID, step: "s1" })],
        unavailable: [LANE2],
      }),
    );
    assert.equal(noResult.reason, "lane_result_required");
  });

  it("refuses a missing or malformed real result", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);

    const missing = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [claim(LANE1, "pass", "no-such.json", { runId: RUN_ID, step: "s1" })],
        unavailable: [LANE2],
      }),
    );
    assert.equal(missing.reason, "lane_result_missing");

    writeLaneResult(taskDir, 1, LANE1, { raw: "{not json" });
    const malformed = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(malformed.reason, "lane_result_malformed");
  });

  it("refuses a claim status that differs from the file status", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, {
      status: "changes_requested",
      findings: [{ severity: "major", file: "a.ts", line: 1, problem: "first" }],
      evidence: ["e1"],
    });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "needs_changes",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "lane_status_mismatch");
  });

  it("refuses a lane status outside the verdict names", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    const pinned = readPacketJson(taskDir);
    writeJson(path.join(reviewDir(taskDir), `${LANE1}.json`), {
      lane: LANE1,
      packetSha256: pinned.packetSha256,
      revisionSha256: pinned.revisionSha256,
      status: "question-only",
      findings: [],
      evidence: ["e1"],
      residual_risks: [],
    });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "lane_status_invalid");
  });

  it("refuses unavailable with findings, a malformed file or a current result", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, []);

    writeLaneResult(taskDir, 1, LANE1, {
      status: "changes_requested",
      findings: [{ severity: "major", file: "a.ts", line: 1, problem: "first" }],
      evidence: ["e1"],
    });
    const withFindings = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [claim(LANE1, "unavailable", "none")],
        unavailable: [],
      }),
    );
    assert.equal(withFindings.reason, "unavailable_with_findings");

    writeLaneResult(taskDir, 1, LANE1, { raw: "{broken" });
    const malformed = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [claim(LANE1, "unavailable", "none")],
        unavailable: [],
      }),
    );
    assert.equal(malformed.reason, "unavailable_malformed");

    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });
    const withResult = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [claim(LANE1, "unavailable", "none")],
        unavailable: [],
      }),
    );
    assert.equal(withResult.reason, "unavailable_with_result");
  });

  it("refuses unavailable for a failed step", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [failedStep("s1")]);

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [claim(LANE1, "unavailable", "none", { runId: RUN_ID, step: "s1" })],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "unavailable_step_failed");
  });

  it("refuses a malformed claim whose file is valid", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, []);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "incomplete",
        lanes: [claim(LANE1, "malformed", `${LANE1}.json`)],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "lane_not_malformed");
  });

  it("refuses a status that contradicts the computed matrix", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    // accepted claimed while a lane is absent → computed incomplete.
    const weak = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1")],
      }),
    );
    assert.equal(weak.reason, "status_mismatch");

    // needs_changes claimed while everything passes → computed accepted.
    const strong = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "needs_changes",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(strong.reason, "status_mismatch");
  });

  it("runs verify first and refuses before writing the receipt", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });
    fs.appendFileSync(path.join(reviewDir(taskDir), "packet.md"), "tampered\n", "utf-8");

    const err = captureReviewRoundError(() =>
      record({
        taskDir,
        round: 1,
        status: "accepted",
        lanes: [realClaim(LANE1, "pass", "s1")],
        unavailable: [LANE2],
      }),
    );
    assert.equal(err.reason, "verify_failed");
    assert.ok(!fs.existsSync(path.join(reviewDir(taskDir), "receipt.json")));

    const report = readVerifyJson(taskDir);
    assert.equal(report.ok, false);
    assert.equal(report.failures.length, 1);
    assert.equal(report.failures[0].name, "packet_unchanged");
  });

  it("leaves the pinned packet and revision untouched", () => {
    const { repo, taskDir } = pinnedGitRound();
    const pinnedBefore = fs.readFileSync(path.join(reviewDir(taskDir), "packet.json"), "utf-8");
    const revisionBefore = fs.readFileSync(path.join(reviewDir(taskDir), "revision.json"), "utf-8");
    writeRunJson(taskDir, 1, [succeededStep("s1")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });

    record({
      taskDir,
      round: 1,
      status: "accepted",
      lanes: [realClaim(LANE1, "pass", "s1")],
      unavailable: [LANE2],
    });

    assert.equal(fs.readFileSync(path.join(reviewDir(taskDir), "packet.json"), "utf-8"), pinnedBefore);
    assert.equal(fs.readFileSync(path.join(reviewDir(taskDir), "revision.json"), "utf-8"), revisionBefore);
  });

  it("seam: a recorded needs_changes receipt feeds packet r2 without lane refusals", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, {
      status: "changes_requested",
      findings: [{ severity: "major", file: "a.ts", line: 1, problem: "x" }],
      evidence: ["e1"],
    });
    writeLaneResult(taskDir, 1, LANE2, { evidence: ["e2"] });

    const recorded = record({
      taskDir,
      round: 1,
      status: "needs_changes",
      lanes: [
        realClaim(LANE1, "changes_requested", "s1"),
        realClaim(LANE2, "pass", "s2"),
      ],
    });
    assert.equal(recorded.receipt.status, "needs_changes");
    assert.deepEqual(recorded.receipt.lanes, [LANE1, LANE2]);
    assert.ok(recorded.receipt.lanes.every((lane) => typeof lane === "string"));

    // Round 2 over the recorded receipt: requireClosure builds `<lane>.json`
    // from the receipt lane names and checkClosureCoverage matches findings
    // against `receipt.lanes`; the closure line covers the LANE1 finding.
    freeze({ taskDir, round: 2, target: repo });
    packet({
      taskDir,
      round: 2,
      file: writePacketFile(
        taskDir,
        `# Packet r2\n\n## Закрытие замечаний\n- ${LANE1}#1: исправлено → checked → evidence\n`,
      ),
    });

    assert.ok(fs.existsSync(path.join(reviewDir(taskDir, 2), "packet.json")));
    assert.deepEqual(readPacketJson(taskDir, 2).lanes, [LANE1, LANE2]);
  });

  it("seam: a recorded accepted receipt feeds packet r2 without lane refusals", () => {
    const { repo, taskDir } = pinnedGitRound();
    writeRunJson(taskDir, 1, [succeededStep("s1"), succeededStep("s2")]);
    writeLaneResult(taskDir, 1, LANE1, { evidence: ["e1"] });
    writeLaneResult(taskDir, 1, LANE2, { evidence: ["e2"] });

    const recorded = record({
      taskDir,
      round: 1,
      status: "accepted",
      lanes: [realClaim(LANE1, "pass", "s1"), realClaim(LANE2, "pass", "s2")],
    });
    assert.equal(recorded.receipt.status, "accepted");
    assert.deepEqual(recorded.receipt.lanes, [LANE1, LANE2]);

    // No findings in round 1, so an empty closure section is valid grammar.
    freeze({ taskDir, round: 2, target: repo });
    packet({
      taskDir,
      round: 2,
      file: writePacketFile(taskDir, "# Packet r2\n\n## Закрытие замечаний\n"),
    });

    assert.ok(fs.existsSync(path.join(reviewDir(taskDir, 2), "packet.json")));
    assert.deepEqual(readPacketJson(taskDir, 2).lanes, [LANE1, LANE2]);
  });
});