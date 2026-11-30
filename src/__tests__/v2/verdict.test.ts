import assert from "node:assert";
import { describe, it } from "node:test";

import { formatVerdict, normalizeLegacyVerdict, parseVerdict } from "../../v2/verdict.ts";

function pass(): string {
  return JSON.stringify({
    verdict: "pass",
    defect: "none",
    findings: [],
    evidence: ["gate passed"],
  });
}

function changes(): string {
  return JSON.stringify({
    verdict: "changes_requested",
    defect: "code",
    findings: [
      {
        severity: "major",
        file: "src/auth.ts",
        line: 12,
        problem: "Token is accepted after expiry",
        required_change: "Compare exp with the current time before accepting the token",
      },
    ],
    evidence: ["src/__tests__/auth.test.ts"],
  });
}

void describe("parseVerdict", () => {
  void it("accepts clean JSON and one fenced JSON block", () => {
    assert.equal(parseVerdict(pass()).verdict, "pass");
    assert.equal(parseVerdict(`\`\`\`json\n${changes()}\n\`\`\``).verdict, "changes_requested");
  });

  void it("rejects prose, multiple objects and duplicate verdict fields", () => {
    assert.throws(() => parseVerdict(`Here is the result: ${pass()}`), /one JSON object/);
    assert.throws(
      () => parseVerdict(`${pass()}\n${changes()}`),
      /invalid JSON|one JSON object|exactly one verdict/,
    );
    assert.throws(
      () => parseVerdict('{"verdict":"pass","verdict":"blocked","defect":"none","findings":[],"evidence":[]}'),
      /exactly one verdict/,
    );
  });

  void it("requires a known defect class with a compatible verdict", () => {
    const noDefect = JSON.parse(pass()) as Record<string, unknown>;
    delete noDefect.defect;
    assert.throws(() => parseVerdict(JSON.stringify(noDefect)), /verdict\.defect/);

    assert.throws(() => parseVerdict(pass().replace('"none"', '"code"')), /pass cannot carry defect/);
    assert.throws(
      () => parseVerdict(changes().replace('"code"', '"none"')),
      /changes_requested cannot carry defect/,
    );
    assert.throws(
      () => parseVerdict(
        JSON.stringify({
          verdict: "blocked",
          defect: "plan",
          findings: [
            {
              severity: "major",
              file: "PLAN.md",
              problem: "card is impossible",
              required_change: "revise the card",
            },
          ],
          evidence: [],
        }),
      ),
      /blocked cannot carry defect/,
    );
    assert.throws(() => parseVerdict(changes().replace('"code"', '"guess"')), /verdict\.defect/);

    const plan = JSON.parse(changes()) as Record<string, unknown>;
    plan.defect = "plan";
    assert.equal(parseVerdict(JSON.stringify(plan)).defect, "plan");

    const blocked = JSON.parse(changes()) as Record<string, unknown>;
    blocked.verdict = "blocked";
    blocked.defect = "environment";
    assert.equal(parseVerdict(JSON.stringify(blocked)).defect, "environment");
  });

  void it("rejects invalid schema instead of guessing pass", () => {
    assert.throws(() => parseVerdict("not json"), /one JSON object/);
    assert.throws(() => parseVerdict('{"verdict":"maybe","defect":"none","findings":[],"evidence":[]}'), /verdict\.verdict/);
    assert.throws(() => parseVerdict('{"verdict":"pass","defect":"none","findings":{}}'), /findings/);
    assert.throws(
      () => parseVerdict('{"verdict":"pass","defect":"none","findings":[],"evidence":[1]}'),
      /evidence\[0\]/,
    );
  });

  void it("enforces verdict/findings consistency", () => {
    assert.throws(
      () => parseVerdict(changes().replace('"changes_requested"', '"pass"')),
      /pass verdict|pass cannot carry defect/,
    );
    assert.throws(
      () => parseVerdict('{"verdict":"changes_requested","defect":"code","findings":[],"evidence":[]}'),
      /at least one finding/,
    );
    assert.throws(
      () => parseVerdict('{"verdict":"blocked","defect":"environment","findings":[],"evidence":[]}'),
      /finding or evidence/,
    );
  });

  void it("validates every finding and allows unknown extra fields", () => {
    const raw = JSON.parse(changes()) as Record<string, unknown>;
    raw.extra = "ignored";
    assert.equal(parseVerdict(JSON.stringify(raw)).findings[0].severity, "major");

    const bad = JSON.parse(changes()) as { findings: Array<Record<string, unknown>> };
    bad.findings[0].line = 0;
    assert.throws(() => parseVerdict(JSON.stringify(bad)), /line must be/);
    bad.findings[0].line = 1;
    bad.findings[0].required_change = "";
    assert.throws(() => parseVerdict(JSON.stringify(bad)), /required_change/);
  });
});

void describe("formatVerdict", () => {
  void it("renders actionable findings and evidence for rework", () => {
    const text = formatVerdict(parseVerdict(changes()));
    assert.match(text, /changes_requested/);
    assert.match(text, /Defect: code/);
    assert.match(text, /src\/auth\.ts:12/);
    assert.match(text, /Compare exp/);
    assert.match(text, /auth\.test\.ts/);
  });

  void it("normalizes a legacy verdict that has no defect field", () => {
    const legacy = {
      verdict: "changes_requested" as const,
      findings: [],
      evidence: [],
    } as unknown as import("../../v2/verdict.ts").Verdict;
    assert.match(formatVerdict(legacy), /Defect: code/);
    assert.equal(normalizeLegacyVerdict(legacy).defect, "code");
    assert.equal(normalizeLegacyVerdict({ ...legacy, verdict: "pass" }).defect, "none");
    assert.equal(normalizeLegacyVerdict({ ...legacy, verdict: "blocked" }).defect, "environment");
    const legacyPass = formatVerdict({ ...legacy, verdict: "pass" });
    assert.match(legacyPass, /Defect: none/);
  });
});
