import assert from "node:assert";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import {
  assertMechanicalScope,
  parseStackPlan,
  PlanScopeError,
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

  void it("parses optional files and normalizes paths", () => {
    assert.equal(validateStackPlan(plan()).cards[0].files, undefined);

    const raw = plan() as { cards: Array<Record<string, unknown>> };
    raw.cards[0].files = ["./src/a.ts", "src\\b.ts", "src/./c.ts"];
    const parsed = validateStackPlan(raw);
    assert.deepEqual(parsed.cards[0].files, ["src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  void it("rejects malformed files declarations", () => {
    const malformed: unknown[] = [
      "src/a.ts",
      [],
      ["src/a.ts", ""],
      ["src\r\na.ts"],
      ["/abs/a.ts"],
      ["../x"],
      ["src/*.ts"],
      ["src/"],
      ["src/a.ts", "src/a.ts"],
      Array.from({ length: 21 }, (_, index) => `src/f${index}.ts`),
      [`src/${"a".repeat(197)}`],
    ];
    for (const files of malformed) {
      const raw = plan() as { cards: Array<Record<string, unknown>> };
      raw.cards[0].files = files;
      assert.throws(() => validateStackPlan(raw), /files/);
    }
  });
});

void describe("assertMechanicalScope", () => {
  void it("throws on a mechanical card without files and names its id", () => {
    const raw = plan() as { cards: Array<Record<string, unknown>> };
    raw.cards[0].kind = "mechanical";
    const parsed = validateStackPlan(raw);
    assert.throws(
      () => assertMechanicalScope(parsed),
      (error: unknown) => {
        assert.ok(error instanceof PlanScopeError);
        assert.deepEqual(error.cards, ["inspect"]);
        assert.match(error.message, /mechanical cards must declare files: inspect/);
        return true;
      },
    );
  });

  void it("passes exploratory without files, mechanical with files, and legacy cards without kind", () => {
    const raw = plan() as { cards: Array<Record<string, unknown>> };
    raw.cards[0].kind = "exploratory";
    raw.cards[1].kind = "mechanical";
    raw.cards[1].files = ["src/a.ts"];
    assert.doesNotThrow(() => assertMechanicalScope(validateStackPlan(raw)));
    // Legacy object without kind (reads as exploratory) and without files.
    assert.doesNotThrow(() => assertMechanicalScope(validateStackPlan(plan())));
  });

  void it("does not affect validateStackPlan: legacy reads stay valid", () => {
    const raw = plan() as { cards: Array<Record<string, unknown>> };
    raw.cards[0].kind = "mechanical";
    assert.doesNotThrow(() => validateStackPlan(raw));
    assert.doesNotThrow(() => parseStackPlan(JSON.stringify(raw)));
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

  void it("keeps legacy plan bytes and hash identical without kind", () => {
    const markdown = renderStackPlanMarkdown(validateStackPlan(plan()));
    const golden =
      "# PLAN: Harden config loading\n\n## Goal\n\nHarden config loading\n\n## Cards\n\n" +
      "### C1. Inspect loader\n\n- ID: `inspect`\n- Зачем: Find the current parsing path\n" +
      "- Что: Map inputs and failure behavior\n- Как:\n1. Read config.ts\n2. List callers\n" +
      "- Зависимости: нет\n- Деградация: No behavior changes\n- Как проверить:\n" +
      "  - Existing config tests pass\n- Откат: No changes to revert\n\n" +
      "### C2. Implement validation\n\n- ID: `implement`\n- Зачем: Reject malformed input\n" +
      "- Что: Validate before use\n- Как:\n1. Add schema checks\n2. Add regression tests\n" +
      "- Зависимости: inspect\n- Деградация: Invalid configs fail early\n- Как проверить:\n" +
      "  - npm test\n  - npm run typecheck\n- Откат: Revert the validation commit\n";
    assert.equal(markdown, golden);
    assert.equal(
      createHash("sha256").update(markdown).digest("hex"),
      "069cf935950ba064c50c5f2cc5deeeb3f71287477bebeee12e7c92aa5c2ad4c3",
    );
  });

  void it("renders kind only when the card carries it", () => {
    const raw = plan() as { cards: Array<Record<string, unknown>> };
    raw.cards[0].kind = "mechanical";
    raw.cards[1].kind = "exploratory";
    const parsed = validateStackPlan(raw);
    assert.equal(parsed.cards[0].kind, "mechanical");
    const markdown = renderStackPlanMarkdown(parsed);
    assert.match(markdown, /- ID: `inspect`\n- Тип: mechanical\n- Зачем:/);
    assert.match(markdown, /- ID: `implement`\n- Тип: exploratory\n- Зачем:/);
  });

  void it("rejects an unknown kind instead of guessing exploratory", () => {
    const raw = plan() as { cards: Array<Record<string, unknown>> };
    raw.cards[0].kind = "fast";
    assert.throws(() => validateStackPlan(raw), /kind must be/);
  });

  void it("renders files only when declared", () => {
    const raw = plan() as { cards: Array<Record<string, unknown>> };
    raw.cards[0].files = ["src/b.ts", "src/a.ts"];
    const markdown = renderStackPlanMarkdown(validateStackPlan(raw));

    const filesLines = markdown.split("\n").filter((line) => line.startsWith("- Файлы:"));
    assert.equal(filesLines.length, 1);
    assert.equal(filesLines[0], "- Файлы: `src/b.ts`, `src/a.ts`");

    const golden =
      "# PLAN: Harden config loading\n\n## Goal\n\nHarden config loading\n\n## Cards\n\n" +
      "### C1. Inspect loader\n\n- ID: `inspect`\n- Зачем: Find the current parsing path\n" +
      "- Что: Map inputs and failure behavior\n- Как:\n1. Read config.ts\n2. List callers\n" +
      "- Зависимости: нет\n- Деградация: No behavior changes\n- Как проверить:\n" +
      "  - Existing config tests pass\n- Откат: No changes to revert\n\n" +
      "### C2. Implement validation\n\n- ID: `implement`\n- Зачем: Reject malformed input\n" +
      "- Что: Validate before use\n- Как:\n1. Add schema checks\n2. Add regression tests\n" +
      "- Зависимости: inspect\n- Деградация: Invalid configs fail early\n- Как проверить:\n" +
      "  - npm test\n  - npm run typecheck\n- Откат: Revert the validation commit\n";
    assert.equal(renderStackPlanMarkdown(validateStackPlan(plan())), golden);
  });
});
