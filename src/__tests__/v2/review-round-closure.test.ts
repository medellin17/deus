import assert from "node:assert";
import { describe, it } from "node:test";

import {
  ReviewRoundError,
  type LaneFinding,
  type LaneResult,
  type Receipt,
} from "../../v2/review-round.ts";
import { parseVerdict } from "../../v2/verdict.ts";
import {
  acceptanceBlocked,
  checkClosureCoverage,
  computeOpenDisputed,
  fanInLaneFindings,
  parseClosureSection,
  roundStatusToVerdict,
  strongestDefect,
} from "../../v2/review-round-closure.ts";

const HASH = "a".repeat(64);

function laneResult(lane: string, findings: LaneFinding[], withdrawnFindings?: string[]): LaneResult {
  return {
    lane,
    packetSha256: HASH,
    revisionSha256: HASH,
    status: findings.length > 0 ? "changes_requested" : "pass",
    findings,
    evidence: [],
    residual_risks: [],
    ...(withdrawnFindings === undefined ? {} : { withdrawnFindings }),
  };
}

function receipt(round: number, lanes: string[], openDisputed: string[] = []): Receipt {
  return {
    round,
    status: openDisputed.length > 0 ? "needs_changes" : "accepted",
    packetSha256: HASH,
    revisionSha256: HASH,
    lanes,
    openDisputed,
    timestamps: { recordedAt: "2026-12-25T00:00:00.000Z" },
  };
}

function captureReason(run: () => unknown): { reason: string; message: string } {
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof ReviewRoundError, `expected ReviewRoundError, got ${String(err)}`);
    return { reason: err.reason, message: err.message };
  }
  return assert.fail("expected ReviewRoundError");
}

describe("review-round closure section parsing", () => {
  it("parses all closure forms and merged tokens, 1-based", () => {
    const entries = parseClosureSection(
      [
        "# Packet",
        "some prose",
        "## Закрытие замечаний",
        "- astra#1: исправлено → тесты → evidence",
        "- astra#2: нарушено → исправлено → где проверено → evidence",
        "- opus#1: оспорено → evidence",
        "- lane1#1, lane2#2: исправлено → тесты → evidence",
        "",
        "## Дальше",
        "- ignored#9: оспорено → evidence",
      ].join("\n"),
    );
    assert.equal(entries.length, 4);
    assert.deepEqual(entries[0], {
      tokens: ["astra#1"],
      form: "fixed",
      raw: "- astra#1: исправлено → тесты → evidence",
    });
    assert.deepEqual(entries[1].tokens, ["astra#2"]);
    assert.equal(entries[1].form, "fixed");
    assert.deepEqual(entries[2].tokens, ["opus#1"]);
    assert.equal(entries[2].form, "disputed");
    assert.deepEqual(entries[3].tokens, ["lane1#1", "lane2#2"]);
    assert.equal(entries[3].form, "fixed");
  });

  it("accepts canonical lane ids and normalizes padded indices", () => {
    const entries = parseClosureSection(
      "## Закрытие замечаний\n- reviewer-start-hy4-flash-high#1: исправлено → e\n- astra#01: оспорено → e\n",
    );
    assert.deepEqual(entries[0].tokens, ["reviewer-start-hy4-flash-high#1"]);
    assert.deepEqual(entries[1].tokens, ["astra#1"]);
  });

  it("refuses a missing section and malformed lines", () => {
    const missing = captureReason(() => parseClosureSection("# Packet\nбез секции\n"));
    assert.equal(missing.reason, "closure_section_missing");

    const noForm = captureReason(() => parseClosureSection("## Закрытие замечаний\n- astra#1: нарушено → где проверено\n"));
    assert.equal(noForm.reason, "closure_malformed_line");

    const zeroIndex = captureReason(() => parseClosureSection("## Закрытие замечаний\n- astra#0: исправлено → e\n"));
    assert.equal(zeroIndex.reason, "closure_malformed_line");

    const noColon = captureReason(() => parseClosureSection("## Закрытие замечаний\n- astra#1 исправлено\n"));
    assert.equal(noColon.reason, "closure_malformed_line");

    const noBullet = captureReason(() => parseClosureSection("## Закрытие замечаний\nastra#1: исправлено\n"));
    assert.equal(noBullet.reason, "closure_malformed_line");

    const noTokens = captureReason(() => parseClosureSection("## Закрытие замечаний\n- : исправлено → e\n"));
    assert.equal(noTokens.reason, "closure_malformed_line");
  });

  it("does not treat неисправлено as исправлено", () => {
    const refusal = captureReason(() =>
      parseClosureSection("## Закрытие замечаний\n- astra#1: осталось неисправлено → e\n"),
    );
    assert.equal(refusal.reason, "closure_malformed_line");

    const entries = parseClosureSection(
      "## Закрытие замечаний\n- astra#1: исправлено частично → e\n- opus#1: оспорено → e\n",
    );
    assert.equal(entries.length, 2);
    assert.equal(entries[0].form, "fixed");
    assert.equal(entries[1].form, "disputed");
  });

  it("refuses fixed lines without evidence after the arrow", () => {
    const bare = captureReason(() =>
      parseClosureSection("## Закрытие замечаний\n- astra#1: исправлено\n"),
    );
    assert.equal(bare.reason, "closure_malformed_line");

    const emptyTail = captureReason(() =>
      parseClosureSection("## Закрытие замечаний\n- astra#1: исправлено →\n"),
    );
    assert.equal(emptyTail.reason, "closure_malformed_line");

    const missingEvidence = captureReason(() =>
      parseClosureSection(
        "## Закрытие замечаний\n- astra#1: нарушено → исправлено → где проверено →\n",
      ),
    );
    assert.equal(missingEvidence.reason, "closure_malformed_line");
  });

  it("accepts fixed forms with evidence after the arrow", () => {
    const entries = parseClosureSection(
      [
        "## Закрытие замечаний",
        "- astra#1: исправлено → где проверено → evidence",
        "- astra#2: нарушено → исправлено → где проверено → evidence",
        "- lane1#1, lane2#2: исправлено → тесты → evidence",
      ].join("\n"),
    );
    assert.equal(entries.length, 3);
    assert.deepEqual(entries[0].tokens, ["astra#1"]);
    assert.equal(entries[0].form, "fixed");
    assert.deepEqual(entries[1].tokens, ["astra#2"]);
    assert.equal(entries[1].form, "fixed");
    assert.deepEqual(entries[2].tokens, ["lane1#1", "lane2#2"]);
    assert.equal(entries[2].form, "fixed");
  });
});

describe("review-round closure coverage", () => {
  const astraFindings: LaneFinding[] = [
    { severity: "major", file: "a.ts", line: 1, problem: "first" },
    { severity: "minor", file: "b.ts", problem: "second" },
  ];

  it("covers every finding 1-based by findings[] order", () => {
    const result = checkClosureCoverage({
      round: 2,
      receipt: receipt(1, ["astra"]),
      laneResults: [laneResult("astra", astraFindings)],
      closure: parseClosureSection(
        "## Закрытие замечаний\n- astra#1: исправлено → e\n- astra#2: оспорено → e\n",
      ),
    });
    assert.deepEqual(result.required, ["astra#1", "astra#2"]);
    assert.deepEqual(result.covered, ["astra#1", "astra#2"]);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.disputed, ["astra#2"]);
  });

  it("refuses when a finding is not covered", () => {
    const refusal = captureReason(() =>
      checkClosureCoverage({
        round: 2,
        receipt: receipt(1, ["astra"]),
        laneResults: [laneResult("astra", astraFindings)],
        closure: parseClosureSection("## Закрытие замечаний\n- astra#1: исправлено → e\n"),
      }),
    );
    assert.equal(refusal.reason, "closure_incomplete");
    assert.ok(refusal.message.includes("astra#2"), refusal.message);
  });

  it("fails closed on a missing receipt and on a round gap", () => {
    const missing = captureReason(() =>
      checkClosureCoverage({
        round: 2,
        receipt: undefined,
        laneResults: [],
        closure: [],
      }),
    );
    assert.equal(missing.reason, "missing_receipt");

    const gap = captureReason(() =>
      checkClosureCoverage({
        round: 3,
        receipt: receipt(1, ["astra"]),
        laneResults: [],
        closure: [],
      }),
    );
    assert.equal(gap.reason, "round_gap");
  });

  it("refuses a lane outside the receipt", () => {
    const refusal = captureReason(() =>
      checkClosureCoverage({
        round: 2,
        receipt: receipt(1, ["astra"]),
        laneResults: [laneResult("opus", astraFindings)],
        closure: [],
      }),
    );
    assert.equal(refusal.reason, "receipt_lanes_mismatch");
  });
});

describe("review-round openDisputed retention", () => {
  it("a disputed finding enters openDisputed and blocks accepted", () => {
    const open = computeOpenDisputed({
      previousOpenDisputed: [],
      laneResults: [],
      closure: parseClosureSection("## Закрытие замечаний\n- astra#1: оспорено → evidence\n"),
    });
    assert.deepEqual(open, ["astra#1"]);
    assert.equal(acceptanceBlocked(open), true);
    assert.equal(acceptanceBlocked([]), false);
  });

  it("withdrawal by the raising lane resolves the dispute", () => {
    const open = computeOpenDisputed({
      previousOpenDisputed: ["astra#1"],
      laneResults: [laneResult("astra", [], ["astra#1"])],
      closure: [],
    });
    assert.deepEqual(open, []);
    assert.equal(acceptanceBlocked(open), false);
  });

  it("withdrawal by another lane does not resolve the dispute", () => {
    const open = computeOpenDisputed({
      previousOpenDisputed: ["astra#1"],
      laneResults: [laneResult("opus", [], ["astra#1"])],
      closure: [],
    });
    assert.deepEqual(open, ["astra#1"]);
  });

  it("new disputes join carried-over ones and dedupe", () => {
    const open = computeOpenDisputed({
      previousOpenDisputed: ["astra#1"],
      laneResults: [],
      closure: parseClosureSection(
        "## Закрытие замечаний\n- opus#2: оспорено → e\n- opus#2: оспорено → e\n",
      ),
    });
    assert.deepEqual(open, ["astra#1", "opus#2"]);
  });
});

describe("review-round fan-in", () => {
  it("dedupes by (file, line ?? 0, problem) keeping max severity", () => {
    const merged = fanInLaneFindings([
      laneResult("astra", [
        { severity: "minor", file: "a.ts", line: 10, problem: "same" },
        { severity: "info", file: "b.ts", line: 0, problem: "zero" },
      ]),
      laneResult("opus", [
        { severity: "critical", file: "a.ts", line: 10, problem: "same" },
        { severity: "major", file: "b.ts", problem: "zero" },
      ]),
    ]);
    assert.equal(merged.length, 2);
    assert.equal(merged.find((finding) => finding.problem === "same")?.severity, "critical");
    assert.equal(merged.find((finding) => finding.problem === "zero")?.severity, "major");
  });

  it("orders findings deterministically by severity, file, line, problem", () => {
    const merged = fanInLaneFindings([
      laneResult("astra", [
        { severity: "info", file: "z.ts", problem: "3" },
        { severity: "critical", file: "a.ts", problem: "1" },
      ]),
      laneResult("opus", [
        { severity: "critical", file: "a.ts", problem: "1" },
        { severity: "major", file: "m.ts", problem: "2" },
      ]),
    ]);
    assert.deepEqual(
      merged.map((finding) => finding.problem),
      ["1", "2", "3"],
    );
  });

  it("takes the strongest defect class by priority spec > environment > plan > code", () => {
    assert.equal(strongestDefect(["code", "spec", "environment", "plan"]), "spec");
    assert.equal(strongestDefect(["plan", "environment"]), "environment");
    assert.equal(strongestDefect(["code", "plan"]), "plan");
    assert.equal(strongestDefect(["none"]), "none");
    assert.equal(strongestDefect([]), undefined);
  });
});

describe("review-round status to Verdict mapping", () => {
  it("maps accepted to pass/none, needs_changes to changes_requested, incomplete to blocked", () => {
    const accepted = roundStatusToVerdict({ status: "accepted" });
    assert.equal(accepted.verdict, "pass");
    assert.equal(accepted.defect, "none");

    const needs = roundStatusToVerdict({ status: "needs_changes" });
    assert.equal(needs.verdict, "changes_requested");
    assert.equal(needs.defect, "code");

    const incomplete = roundStatusToVerdict({ status: "incomplete" });
    assert.equal(incomplete.verdict, "blocked");
    assert.equal(incomplete.defect, "environment");
  });

  it("chooses the defect by priority and normalizes blocked+plan to code", () => {
    const needs = roundStatusToVerdict({ status: "needs_changes", defects: ["code", "plan"] });
    assert.equal(needs.defect, "plan");

    const incompleteSpec = roundStatusToVerdict({ status: "incomplete", defects: ["code", "spec"] });
    assert.equal(incompleteSpec.defect, "spec");

    const incompletePlan = roundStatusToVerdict({ status: "incomplete", defects: ["plan"] });
    assert.equal(incompletePlan.verdict, "blocked");
    assert.equal(incompletePlan.defect, "code");

    const acceptedWithDefects = roundStatusToVerdict({ status: "accepted", defects: ["spec"] });
    assert.equal(acceptedWithDefects.defect, "none");
  });

  it("carries findings and evidence and produces a parseVerdict-compatible verdict", () => {
    const findings = [
      {
        severity: "major" as const,
        file: "a.ts",
        line: 1,
        problem: "problem",
        required_change: "fix it",
      },
    ];
    const needs = roundStatusToVerdict({ status: "needs_changes", findings, evidence: ["e"] });
    assert.deepEqual(needs.findings, findings);
    assert.deepEqual(needs.evidence, ["e"]);
    assert.doesNotThrow(() => parseVerdict(JSON.stringify(needs)));

    const incomplete = roundStatusToVerdict({
      status: "incomplete",
      defects: ["environment"],
      evidence: ["lane unavailable"],
    });
    assert.doesNotThrow(() => parseVerdict(JSON.stringify(incomplete)));
  });
});