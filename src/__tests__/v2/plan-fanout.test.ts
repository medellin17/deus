import assert from "node:assert";
import { describe, it } from "node:test";

import type { StackPlan } from "../../v2/stack-plan.ts";
import {
  buildPlanJudgePrompt,
  formatPlanAccent,
  formatPlanFanoutProgress,
  PLAN_FANOUT_ACCENTS,
  PLAN_FANOUT_JUDGE_INFLIGHT_ERROR,
  PLAN_FANOUT_PENDING_ERROR,
  parsePlanJudgeScores,
  planAccentBlock,
  renderPlanFanoutRunSummary,
  selectPlanWinner,
  type PlanFanoutManifest,
  type PlanFanoutSummary,
  type PlanJudgeScore,
} from "../../v2/plan-fanout.ts";

function plan(goal: string): StackPlan {
  return {
    goal,
    cards: [
      {
        id: "c1",
        title: "Card",
        why: "why",
        what: "what",
        how: ["step"],
        dependsOn: [],
        degradation: "degradation",
        checks: ["npm test"],
        rollback: "rollback",
      },
    ],
  };
}

function score(index: number, overrides: Partial<PlanJudgeScore> = {}): PlanJudgeScore {
  return {
    index,
    specCoverage: 4,
    atomicity: 4,
    verifiability: 3,
    riskAndRollback: 4,
    comment: "ok",
    ...overrides,
  };
}

function payload(records: unknown[]): string {
  return JSON.stringify({ scores: records });
}

void describe("builds plan accents and keeps index 0 empty", () => {
  void it("builds plan accents and keeps index 0 empty", () => {
    assert.deepEqual(PLAN_FANOUT_ACCENTS, [
      "",
      "Акцент: минимальность и откат. Предпочитай меньшие карточки; для каждой карточки явно продумай откат.",
      "Акцент: проверяемость. Сделай checks максимально конкретными; каждая карточка должна проверяться независимо от остальных.",
      "Акцент: риски и деградация. Для каждой карточки явно опиши поведение при частичном провале и fallback-пути.",
      "Акцент: декомпозиция. Одна неопределённость на exploratory-карточку; зависимости минимальны и обоснованы.",
    ]);
    assert.equal(PLAN_FANOUT_ACCENTS.length, 5);
    assert.equal(formatPlanAccent(0), "");
    assert.equal(planAccentBlock(0), "");

    for (let index = 1; index < 5; index += 1) {
      const accent = PLAN_FANOUT_ACCENTS[index];
      const block = planAccentBlock(index);
      assert.equal(block, `\n\nАкцент кандидата: ${accent}`);
      assert.equal(block.split(accent).length - 1, 1, `accent ${index} appears exactly once`);
      assert.equal(block.trim().includes("\n"), false, `accent block ${index} is one line`);
      assert.equal(formatPlanAccent(index), accent);
    }

    for (const bad of [-1, 5, 1.5, Number.NaN]) {
      assert.throws(() => formatPlanAccent(bad), /accent index/);
      assert.throws(() => planAccentBlock(bad), /accent index/);
    }

    assert.equal(PLAN_FANOUT_PENDING_ERROR, "plan fanout node pending");
    assert.equal(PLAN_FANOUT_JUDGE_INFLIGHT_ERROR, "plan fanout judge in-flight");
  });
});

void describe("builds the judge prompt without naming a winner", () => {
  void it("builds the judge prompt without naming a winner", () => {
    const candidates = [
      { index: 0, plan: plan("Goal zero") },
      { index: 2, plan: plan("Goal two") },
    ];
    const prompt = buildPlanJudgePrompt("# SPEC-MARKER\n\nBody.", candidates);

    assert.ok(prompt.includes("# SPEC-MARKER\n\nBody."));
    assert.ok(prompt.includes("### Кандидат 0"));
    assert.ok(prompt.includes("### Кандидат 2"));
    assert.ok(!prompt.includes("### Кандидат 1"));
    assert.ok(!prompt.includes("### Кандидат 3"));
    assert.ok(prompt.includes(JSON.stringify(candidates[0].plan, null, 2)));
    assert.ok(prompt.includes(JSON.stringify(candidates[1].plan, null, 2)));
    for (const field of ["specCoverage", "atomicity", "verifiability", "riskAndRollback", "comment"]) {
      assert.ok(prompt.includes(field), `prompt mentions ${field}`);
    }
    assert.ok(prompt.includes("5 — отлично"));
    assert.ok(prompt.includes('"scores"'));
    assert.equal(prompt.toLowerCase().includes("winner"), false);
  });
});

void describe("parses strict judge scores and rejects malformed payloads", () => {
  void it("parses strict judge scores and rejects malformed payloads", () => {
    const valid = [score(0), score(2, { specCoverage: 5 })];
    const shuffled = payload([valid[1], valid[0]]);

    assert.deepEqual(parsePlanJudgeScores(shuffled, [0, 2]), valid);
    assert.deepEqual(parsePlanJudgeScores(`\`\`\`json\n${shuffled}\n\`\`\``, [2, 0]), valid);
    assert.deepEqual(parsePlanJudgeScores(`\`\`\`\n${shuffled}\n\`\`\``, [0, 2]), valid);

    const rejects: Array<[string, string, readonly number[]]> = [
      ["prose before", `Here:\n${payload(valid)}`, [0, 2]],
      ["prose after", `${payload(valid)}\nDone.`, [0, 2]],
      ["not json", "no json here", [0, 2]],
      ["duplicate index", payload([score(0), score(0)]), [0, 2]],
      ["missing index", payload([score(0)]), [0, 2]],
      ["extra index", payload([score(0), score(1)]), [0, 2]],
      ["too many records", payload([score(0), score(2), score(2)]), [0, 2]],
      ["fractional score", payload([score(0, { specCoverage: 5.5 }), score(2)]), [0, 2]],
      ["score above range", payload([score(0, { atomicity: 6 }), score(2)]), [0, 2]],
      ["score below range", payload([score(0, { verifiability: -1 }), score(2)]), [0, 2]],
      ["string score", payload([{ ...score(0), riskAndRollback: "4" }, score(2)]), [0, 2]],
      ["extra total key", payload([{ ...score(0), total: 15 }, score(2)]), [0, 2]],
      ["extra arbitrary key", payload([{ ...score(0), extra: true }, score(2)]), [0, 2]],
      ["missing key", payload([{ index: 0, specCoverage: 4, atomicity: 4, verifiability: 3, riskAndRollback: 4 }, score(2)]), [0, 2]],
      ["empty comment", payload([score(0, { comment: "" }), score(2)]), [0, 2]],
      ["blank comment", payload([score(0, { comment: "   " }), score(2)]), [0, 2]],
      ["multiline comment", payload([score(0, { comment: "one\ntwo" }), score(2)]), [0, 2]],
      ["long comment", payload([score(0, { comment: "x".repeat(501) }), score(2)]), [0, 2]],
      ["top-level extra key", JSON.stringify({ scores: valid, winner: 0 }), [0, 2]],
      ["top-level missing scores", JSON.stringify({ results: valid }), [0, 2]],
      ["scores not array", JSON.stringify({ scores: {} }), [0, 2]],
      ["record not object", payload([42, score(2)]), [0, 2]],
      ["index not integer", payload([{ ...score(0), index: "0" }, score(2)]), [0, 2]],
      ["empty valid set", payload([]), []],
    ];
    for (const [name, text, indices] of rejects) {
      assert.throws(() => parsePlanJudgeScores(text, indices), Error, name);
    }

    // Boundary: a 500-character single-line comment is accepted.
    const longest = score(0, { comment: "x".repeat(500) });
    assert.deepEqual(parsePlanJudgeScores(payload([longest, score(2)]), [0, 2])[0], longest);
  });
});

void describe("selects the highest total with lowest-index tie-break", () => {
  void it("selects the highest total with lowest-index tie-break", () => {
    const unique = [score(0), score(1, { specCoverage: 5, atomicity: 5, verifiability: 5, riskAndRollback: 5 }), score(2)];
    assert.deepEqual(selectPlanWinner(unique), {
      totals: { 0: 15, 1: 20, 2: 15 },
      winner: 1,
      tieBreak: "unique",
    });

    const tiedScores = [
      score(2),
      score(0),
      score(1, { specCoverage: 0, atomicity: 0, verifiability: 0, riskAndRollback: 0 }),
    ];
    const tied = selectPlanWinner(tiedScores);
    assert.deepEqual(tied, { totals: { 0: 15, 1: 0, 2: 15 }, winner: 0, tieBreak: "lowest-index" });
    assert.deepEqual(selectPlanWinner([...tiedScores].reverse()), tied);
    assert.deepEqual(selectPlanWinner([tiedScores[1], tiedScores[2], tiedScores[0]]), tied);

    const zeros = [2, 0, 1].map((index) =>
      score(index, { specCoverage: 0, atomicity: 0, verifiability: 0, riskAndRollback: 0 }),
    );
    assert.deepEqual(selectPlanWinner(zeros), {
      totals: { 0: 0, 1: 0, 2: 0 },
      winner: 0,
      tieBreak: "lowest-index",
    });

    assert.throws(() => selectPlanWinner([]), /without judge scores/);

    // The input array (even frozen) is not mutated or reordered.
    const frozen = Object.freeze([score(2), score(0)]);
    assert.equal(selectPlanWinner(frozen).winner, 0);
    assert.deepEqual(frozen.map((item) => item.index), [2, 0]);
  });
});

function manifestFixture(): PlanFanoutManifest {
  return {
    generation: 1,
    n: 3,
    select: "rubric",
    nodes: [
      { index: 0, stepId: "plan-g1-node-0", accent: "", state: "done", valid: true },
      {
        index: 1,
        stepId: "plan-g1-node-1",
        accent: PLAN_FANOUT_ACCENTS[1],
        state: "done",
        valid: false,
        invalidReason: "not json",
      },
      { index: 2, stepId: "plan-g1-node-2", accent: PLAN_FANOUT_ACCENTS[2], state: "done", valid: true },
    ],
    status: "selected",
    hashBefore: { spec: "a".repeat(64) },
    judge: {
      stepId: "plan-g1-judge",
      model: "judge/model",
      attempt: 1,
      sessionID: "ses-judge",
      cost: 0.003,
      costKnown: true,
    },
    scores: [score(0), score(2, { specCoverage: 5, atomicity: 5, verifiability: 4, riskAndRollback: 3 })],
    winner: 2,
    tieBreak: "unique",
    selectedAt: "2026-12-11T00:00:00.000Z",
  };
}

function summaryFixture(): PlanFanoutSummary {
  return {
    generation: 1,
    n: 3,
    specHash: "a".repeat(64),
    nodes: [
      {
        index: 0,
        accent: "",
        valid: true,
        total: 15,
        cost: 0.0042,
        costKnown: true,
        model: "planner/model",
        sessionID: "ses-0",
      },
      {
        index: 1,
        accent: PLAN_FANOUT_ACCENTS[1],
        valid: false,
        invalidReason: "not json",
        cost: 0,
        costKnown: false,
        model: "planner/model",
        sessionID: "ses-1",
      },
      {
        index: 2,
        accent: PLAN_FANOUT_ACCENTS[2],
        valid: true,
        total: 17,
        cost: 0.005,
        costKnown: true,
        model: "planner/model",
        sessionID: "ses-2",
      },
    ],
    scores: [score(0), score(2, { specCoverage: 5, atomicity: 5, verifiability: 4, riskAndRollback: 3 })],
    winner: 2,
    tieBreak: "unique",
  };
}

void describe("prints the exact plan fan-out progress lines", () => {
  void it("prints the exact plan fan-out progress lines", () => {
    const okResult = {
      status: "succeeded" as const,
      durationMs: 12_000,
      cost: 0.0042,
      costEstimated: true,
      costKnown: true,
    };
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-node-start",
        index: 0,
        n: 3,
        accent: "",
        stepId: "plan-g1-node-0",
      }),
      "[stack] plan candidate 1/3 — accent: none",
    );
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-node-start",
        index: 1,
        n: 3,
        accent: PLAN_FANOUT_ACCENTS[1],
        stepId: "plan-g1-node-1",
      }),
      `[stack] plan candidate 2/3 — accent: ${PLAN_FANOUT_ACCENTS[1]}`,
    );
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-node-end",
        index: 0,
        n: 3,
        accent: "",
        valid: true,
        result: okResult,
      }),
      "[stack] plan candidate 1/3 — ok (12s, ~$0.0042)",
    );
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-node-end",
        index: 1,
        n: 3,
        accent: PLAN_FANOUT_ACCENTS[1],
        valid: false,
        invalidReason: "not json",
        result: okResult,
      }),
      "[stack] plan candidate 2/3 — invalid: not json (12s, ~$0.0042)",
    );
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-node-end",
        index: 2,
        n: 3,
        accent: PLAN_FANOUT_ACCENTS[2],
        valid: false,
        result: { status: "failed", error: "boom", durationMs: 12_000, costKnown: false },
      }),
      "[stack] plan candidate 3/3 — failed: boom (12s, unknown)",
    );
    assert.equal(
      formatPlanFanoutProgress({ type: "plan-fanout-judge", result: okResult }),
      "[stack] plan judge — ok (12s, ~$0.0042)",
    );
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-judge",
        result: { status: "failed", error: "bad json", durationMs: 12_000, costKnown: false },
      }),
      "[stack] plan judge — failed: bad json (12s, unknown)",
    );
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-selected",
        winner: 1,
        n: 3,
        score: 17,
        maxScore: 20,
        tieBreak: "unique",
      }),
      "[stack] plan selected — candidate 2 (score 17/20, tie-break unique)",
    );
  });
});

void describe("renders the plan fan-out table from the active manifest and the stored summary", () => {
  void it("renders the plan fan-out table from the active manifest and the stored summary", () => {
    const fromManifest = renderPlanFanoutRunSummary(manifestFixture(), undefined).join("\n");
    assert.ok(fromManifest.includes("## Plan fan-out"));
    assert.ok(fromManifest.includes("| idx | accent | valid | score | cost | model |"));
    assert.ok(fromManifest.includes("| 0 | — | true | 15 | — | — |"));
    assert.ok(fromManifest.includes(`| 1 | ${PLAN_FANOUT_ACCENTS[1]} | false | — | — | — |`));
    assert.ok(fromManifest.includes("| 2 |"));
    assert.ok(fromManifest.includes("- Winner: candidate 3 (score 17/20, tie-break unique)"));

    const fromSummary = renderPlanFanoutRunSummary(undefined, summaryFixture()).join("\n");
    assert.ok(fromSummary.includes("| 0 | — | true | 15 | $0.0042 | planner/model |"));
    assert.ok(fromSummary.includes(`| 1 | ${PLAN_FANOUT_ACCENTS[1]} | false | — | unknown | planner/model |`));
    assert.ok(fromSummary.includes("| 2 |"));
    assert.ok(fromSummary.includes("- Winner: candidate 3 (score 17/20, tie-break unique)"));

    // Active manifest wins over the stored summary.
    const both = renderPlanFanoutRunSummary(manifestFixture(), summaryFixture()).join("\n");
    assert.ok(both.includes("| 0 | — | true | 15 | — | — |"));
    assert.ok(!both.includes("planner/model"));

    assert.deepEqual(renderPlanFanoutRunSummary(undefined, undefined), []);
  });
});

void describe("renders unknown cost as unknown", () => {
  void it("renders unknown cost as unknown", () => {
    const lines = renderPlanFanoutRunSummary(undefined, summaryFixture());
    const unknownRow = lines.find((line) => line.startsWith("| 1 |"));
    assert.ok(unknownRow !== undefined && unknownRow.includes("| unknown |"));
    assert.ok(!lines.join("\n").includes("$0.0000"));
    assert.equal(
      formatPlanFanoutProgress({
        type: "plan-fanout-judge",
        result: { status: "succeeded", durationMs: 1_000, cost: 0, costKnown: false },
      }),
      "[stack] plan judge — ok (1s, unknown)",
    );
  });
});
