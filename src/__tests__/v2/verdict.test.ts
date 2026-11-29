import assert from "node:assert";
import { describe, it } from "node:test";

import { formatVerdict, parseVerdict } from "../../v2/verdict.ts";

function pass(): string {
  return JSON.stringify({ verdict: "pass", findings: [], evidence: ["gate passed"] });
}

function changes(): string {
  return JSON.stringify({
    verdict: "changes_requested",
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
      () => parseVerdict('{"verdict":"pass","verdict":"blocked","findings":[],"evidence":[]}'),
      /exactly one verdict/,
    );
  });

  void it("rejects invalid schema instead of guessing pass", () => {
    assert.throws(() => parseVerdict("not json"), /one JSON object/);
    assert.throws(() => parseVerdict('{"verdict":"maybe","findings":[],"evidence":[]}'), /verdict\.verdict/);
    assert.throws(() => parseVerdict('{"verdict":"pass","findings":{}}'), /findings/);
    assert.throws(() => parseVerdict('{"verdict":"pass","findings":[],"evidence":[1]}'), /evidence\[0\]/);
  });

  void it("enforces verdict/findings consistency", () => {
    assert.throws(() => parseVerdict(changes().replace('"changes_requested"', '"pass"')), /pass verdict/);
    assert.throws(
      () => parseVerdict('{"verdict":"changes_requested","findings":[],"evidence":[]}'),
      /at least one finding/,
    );
    assert.throws(
      () => parseVerdict('{"verdict":"blocked","findings":[],"evidence":[]}'),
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
    assert.match(text, /src\/auth\.ts:12/);
    assert.match(text, /Compare exp/);
    assert.match(text, /auth\.test\.ts/);
  });
});
