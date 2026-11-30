import assert from "node:assert";
import { describe, it } from "node:test";

import { formatImplementerBlock, parseImplementerBlock } from "../../v2/block.ts";

function blocked(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    status: "blocked",
    defect: "plan",
    card: "C3",
    evidence: ["package.json:12 — dependency does not exist", "npm install missing-pkg → exit 1"],
    conflict: "The card requires a package that the SPEC forbids",
    minimal_fix: "Replace the package with the existing standard library helper",
    ...overrides,
  });
}

void describe("parseImplementerBlock", () => {
  void it("accepts the machine contract in plain and fenced JSON", () => {
    assert.deepEqual(parseImplementerBlock(blocked()), {
      status: "blocked",
      defect: "plan",
      card: "C3",
      evidence: ["package.json:12 — dependency does not exist", "npm install missing-pkg → exit 1"],
      conflict: "The card requires a package that the SPEC forbids",
      minimal_fix: "Replace the package with the existing standard library helper",
    });
    assert.equal(parseImplementerBlock(`\`\`\`json\n${blocked({ defect: "spec" })}\n\`\`\``)?.defect, "spec");
    assert.equal(parseImplementerBlock(blocked({ defect: "impossible" }))?.defect, "impossible");
  });

  void it("does not treat a normal report or prose as a blocker", () => {
    assert.equal(parseImplementerBlock("Implemented the card. Tests pass."), undefined);
    assert.equal(parseImplementerBlock('{"files":["src/a.ts"],"checks":[]}'), undefined);
    assert.equal(parseImplementerBlock('{"status":"done","card":"C3"}'), undefined);
  });

  void it("fails closed on a malformed blocked report", () => {
    assert.throws(() => parseImplementerBlock(blocked({ defect: "code" })), /blocked defect/);
    assert.throws(() => parseImplementerBlock(blocked({ evidence: [] })), /evidence/);
    assert.throws(() => parseImplementerBlock(blocked({ card: "" })), /card/);
    assert.throws(() => parseImplementerBlock(blocked({ conflict: "  " })), /conflict/);
    assert.throws(() => parseImplementerBlock(blocked({ minimal_fix: "" })), /minimal_fix/);
    assert.throws(() => parseImplementerBlock('{"status":"blocked",'), /invalid JSON/);
    assert.throws(
      () => parseImplementerBlock('Blocked:\n```json\n{"status":"blocked"}\n```'),
      /one JSON object/,
    );
  });

  void it("formats the blocker for planner feedback", () => {
    const block = parseImplementerBlock(blocked());
    assert.ok(block);
    const text = formatImplementerBlock(block);
    assert.match(text, /card C3/);
    assert.match(text, /defect: plan/);
    assert.match(text, /Replace the package/);
  });
});
