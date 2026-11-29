import assert from "node:assert";
import { describe, it } from "node:test";

import {
  parseStackPlan,
  renderStackPlanMarkdown,
  serializeStackPlan,
  validateStackPlan,
} from "../../v2/stack-plan.ts";

function plan(): Record<string, unknown> {
  return {
    goal: "Harden config loading",
    cards: [
      {
        id: "inspect",
        title: "Inspect loader",
        why: "Find the current parsing path",
        what: "Map inputs and failure behavior",
        how: ["Read config.ts", "List callers"],
        dependsOn: [],
        degradation: "No behavior changes",
        checks: ["Existing config tests pass"],
        rollback: "No changes to revert",
      },
      {
        id: "implement",
        title: "Implement validation",
        why: "Reject malformed input",
        what: "Validate before use",
        how: ["Add schema checks", "Add regression tests"],
        dependsOn: ["inspect"],
        degradation: "Invalid configs fail early",
        checks: ["npm test", "npm run typecheck"],
        rollback: "Revert the validation commit",
      },
    ],
  };
}

void describe("stack plan schema", () => {
  void it("accepts clean or fenced JSON and normalizes cards", () => {
    const raw = plan();
    const parsed = parseStackPlan(JSON.stringify(raw));
    assert.equal(parsed.goal, "Harden config loading");
    assert.deepEqual(parsed.cards[1].dependsOn, ["inspect"]);
    assert.equal(parseStackPlan(`\`\`\`json\n${JSON.stringify(raw)}\n\`\`\``).cards.length, 2);
  });

  void it("rejects prose, partial JSON and missing fields", () => {
    assert.throws(() => parseStackPlan(`Result: ${JSON.stringify(plan())}`), /one JSON object/);
    assert.throws(() => parseStackPlan('{"goal":"x"}'), /cards/);
    const missing = plan() as { cards: Array<Record<string, unknown>> };
    delete missing.cards[0].checks;
    assert.throws(() => validateStackPlan(missing), /checks/);
  });

  void it("enforces unique ids and earlier-only dependencies", () => {
    const duplicate = plan() as { cards: Array<Record<string, unknown>> };
    duplicate.cards[1].id = "inspect";
    assert.throws(() => validateStackPlan(duplicate), /duplicated/);

    const forward = plan() as { cards: Array<Record<string, unknown>> };
    forward.cards[0].dependsOn = ["implement"];
    assert.throws(() => validateStackPlan(forward), /earlier card/);

    const self = plan() as { cards: Array<Record<string, unknown>> };
    self.cards[0].dependsOn = ["inspect"];
    assert.throws(() => validateStackPlan(self), /earlier card/);
  });

  void it("bounds card count and list sizes", () => {
    const empty = { goal: "x", cards: [] };
    assert.throws(() => validateStackPlan(empty), /1\.\.8/);
    const tooMany = { goal: "x", cards: Array.from({ length: 9 }, (_, i) => ({ ...(plan() as { cards: Array<Record<string, unknown>> }).cards[0], id: `c${i}` })) };
    assert.throws(() => validateStackPlan(tooMany), /1\.\.8/);

    const noSteps = plan() as { cards: Array<Record<string, unknown>> };
    noSteps.cards[0].how = [];
    assert.throws(() => validateStackPlan(noSteps), /how/);
  });
});

void describe("stack plan rendering", () => {
  void it("renders every card field deterministically", () => {
    const parsed = validateStackPlan(plan());
    const markdown = renderStackPlanMarkdown(parsed);

    assert.match(markdown, /^# PLAN: Harden config loading\n/);
    assert.match(markdown, /### C1\. Inspect loader/);
    assert.match(markdown, /### C2\. Implement validation/);
    assert.match(markdown, /- Зачем: Reject malformed input/);
    assert.match(markdown, /- Зависимости: inspect/);
    assert.match(markdown, /- Деградация: Invalid configs fail early/);
    assert.match(markdown, /  - npm test/);
    assert.match(markdown, /- Откат: Revert the validation commit/);
    assert.equal(renderStackPlanMarkdown(parsed), markdown);
    assert.equal(serializeStackPlan(parsed), `${JSON.stringify(parsed, null, 2)}\n`);
  });
});
