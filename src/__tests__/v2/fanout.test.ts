import assert from "node:assert";
import { describe, it } from "node:test";

import { FanoutInputError } from "../../v2/config.ts";
import {
  aggregateFanout,
  decideFanoutAggregate,
  formatFanoutProgress,
  planFanout,
  renderFanoutRunSummary,
  type FanoutAggregateDecision,
  type FanoutAggregateResult,
  type FanoutManifest,
  type FanoutNodeOutcome,
  type FanoutPartition,
  type FanoutSummary,
} from "../../v2/fanout.ts";
import {
  parseVerdict,
  type FindingSeverity,
  type Verdict,
  type VerdictDefect,
  type VerdictFinding,
  type VerdictName,
} from "../../v2/verdict.ts";

function focusOf(nodes: ReturnType<typeof planFanout>): string[] {
  return nodes.flatMap((node) => node.focus);
}

function assertInvalid(pool: readonly string[], n: number, seed: number): void {
  assert.throws(
    () => planFanout(pool, n, seed),
    (error: unknown) =>
      error instanceof FanoutInputError && error.code === "invalid_input",
  );
}

void describe("planFanout", () => {
  void it("puts the whole pool in one node when n=1", () => {
    const nodes = planFanout(["a", "b", "c"], 1, 0);
    assert.deepEqual(nodes, [{ index: 0, focus: ["a", "b", "c"] }]);
  });

  void it("covers the pool exactly once with contiguous slices", () => {
    const pool = ["a", "b", "c", "d", "e", "f", "g"];
    const nodes = planFanout(pool, 3, 0);
    assert.deepEqual(
      nodes.map((node) => node.focus),
      [["a", "b"], ["c", "d"], ["e", "f", "g"]],
    );
    assert.deepEqual(focusOf(nodes), pool);
    assert.equal(new Set(focusOf(nodes)).size, pool.length);
  });

  void it("keeps slice sizes within one for every n up to the pool size", () => {
    const pool = ["a", "b", "c", "d", "e", "f", "g"];
    for (let n = 1; n <= pool.length; n += 1) {
      const sizes = planFanout(pool, n, 2).map((node) => node.focus.length);
      assert.equal(Math.max(...sizes) - Math.min(...sizes) <= 1, true);
      assert.equal(sizes.reduce((sum, size) => sum + size, 0), pool.length);
    }
  });

  void it("gives one item per node when n equals the pool size", () => {
    const pool = ["a", "b", "c"];
    assert.deepEqual(
      planFanout(pool, 3, 0).map((node) => node.focus),
      [["a"], ["b"], ["c"]],
    );
  });

  void it("is deterministic for the same (pool, n, seed)", () => {
    const pool = ["a", "b", "c", "d", "e"];
    assert.deepEqual(planFanout(pool, 2, 3), planFanout(pool, 2, 3));
  });

  void it("rotates the pool by seed mod len(pool)", () => {
    const pool = ["a", "b", "c", "d"];
    assert.deepEqual(planFanout(pool, 2, 1), planFanout(["b", "c", "d", "a"], 2, 0));
    assert.deepEqual(planFanout(pool, 2, 4), planFanout(pool, 2, 0));
    assert.deepEqual(planFanout(pool, 2, 5), planFanout(pool, 2, 1));
    assert.deepEqual(
      planFanout(pool, 2, 1).map((node) => node.focus),
      [["b", "c"], ["d", "a"]],
    );
  });

  void it("rejects n < 1", () => {
    assertInvalid(["a", "b"], 0, 0);
    assertInvalid(["a", "b"], -1, 0);
  });

  void it("rejects a non-integer n", () => {
    assertInvalid(["a", "b", "c"], 1.5, 0);
  });

  void it("rejects n greater than the pool size", () => {
    assertInvalid(["a", "b"], 3, 0);
  });

  void it("rejects an empty pool", () => {
    assertInvalid([], 1, 0);
  });

  void it("rejects a negative or non-integer seed", () => {
    assertInvalid(["a", "b"], 1, -1);
    assertInvalid(["a", "b"], 1, 0.5);
  });
});

function verdictOf(name: VerdictName, defect: VerdictDefect): Verdict {
  return { verdict: name, defect, findings: [], evidence: [] };
}

function ok(
  index: number,
  focus: string[],
  name: VerdictName = "pass",
  defect: VerdictDefect = "none",
): FanoutNodeOutcome {
  return { kind: "succeeded", index, focus, verdict: verdictOf(name, defect) };
}

function failed(
  index: number,
  focus: string[],
  error = `node ${index} crashed`,
): FanoutNodeOutcome {
  return { kind: "failed", index, focus, error };
}

function interrupted(index: number, focus: string[]): FanoutNodeOutcome {
  return { kind: "interrupted", index, focus };
}

function decide(
  partition: FanoutPartition,
  pool: string[],
  nodes: FanoutNodeOutcome[],
) {
  return decideFanoutAggregate({ phase: "plan_review", partition, pool, nodes });
}

function asAggregate(decision: ReturnType<typeof decide>): FanoutAggregateDecision {
  assert.equal(decision.kind, "aggregate");
  return decision as FanoutAggregateDecision;
}

const NORMALIZATION =
  "fanout: aggregate defect plan normalized to code (blocked cannot carry plan)";

void describe("decideFanoutAggregate", () => {
  void it("returns pass/none when every node passes and coverage is full", () => {
    const decision = asAggregate(
      decide("area", ["a", "b"], [ok(0, ["a"]), ok(1, ["b"])]),
    );
    assert.deepEqual(decision, {
      kind: "aggregate",
      name: "pass",
      defect: "none",
      uncovered: [],
    });
  });

  void it("lets any blocked node win over pass", () => {
    const decision = asAggregate(
      decide("area", ["a", "b"], [ok(0, ["a"]), ok(1, ["b"], "blocked", "spec")]),
    );
    assert.equal(decision.name, "blocked");
    assert.equal(decision.defect, "spec");
  });

  void it("keeps environment defect over code for blocked", () => {
    const decision = asAggregate(
      decide("area", ["a", "b"], [
        ok(0, ["a"], "changes_requested", "code"),
        ok(1, ["b"], "blocked", "environment"),
      ]),
    );
    assert.equal(decision.name, "blocked");
    assert.equal(decision.defect, "environment");
  });

  void it("returns changes_requested with the strongest defect when no blocked", () => {
    const decision = asAggregate(
      decide("area", ["a", "b"], [
        ok(0, ["a"], "pass"),
        ok(1, ["b"], "changes_requested", "plan"),
        ok(2, ["c"], "changes_requested", "code"),
      ]),
    );
    assert.equal(decision.name, "changes_requested");
    assert.equal(decision.defect, "plan");
  });

  void it("fails the phase on a failed node instead of producing an aggregate", () => {
    const decision = decide("area", ["a", "b"], [ok(0, ["a"]), failed(1, ["b"])]);
    assert.deepEqual(decision, { kind: "failed", error: "node 1 crashed" });
  });

  void it("fails the phase on an interrupted node", () => {
    const decision = decide("area", ["a", "b"], [ok(0, ["a"]), interrupted(1, ["b"])]);
    assert.deepEqual(decision, {
      kind: "failed",
      error: "fanout node 1 was interrupted",
    });
  });

  void it("ranks a failed node above a coverage gap", () => {
    const decision = decide("area", ["a", "b", "c"], [
      ok(0, ["a"]),
      failed(1, ["b"]),
    ]);
    assert.deepEqual(decision, { kind: "failed", error: "node 1 crashed" });
  });

  void it("turns blocked(environment) in area into blocked(environment) plus a gap", () => {
    const decision = asAggregate(
      decide("area", ["a", "b"], [
        ok(0, ["a"], "blocked", "environment"),
        ok(1, ["b"]),
      ]),
    );
    assert.deepEqual(decision, {
      kind: "aggregate",
      name: "blocked",
      defect: "environment",
      uncovered: [
        { area: "a", node: 0, reason: "node returned blocked(environment)" },
      ],
    });
  });

  void it("blocks on a missing area even when every node passes", () => {
    const decision = asAggregate(
      decide("area", ["a", "b", "c"], [ok(0, ["a"]), ok(1, ["b"])]),
    );
    assert.equal(decision.name, "blocked");
    assert.equal(decision.defect, "environment");
    assert.deepEqual(decision.uncovered, [
      { area: "c", node: -1, reason: "not assigned to any node" },
    ]);
  });

  void it("lists uncovered areas in layout order, not alphabetically", () => {
    const decision = asAggregate(
      decide("area", ["b", "a", "c"], [
        ok(0, ["b"], "blocked", "environment"),
        ok(1, ["a"], "blocked", "environment"),
      ]),
    );
    assert.equal(decision.name, "blocked");
    assert.deepEqual(decision.uncovered, [
      { area: "b", node: 0, reason: "node returned blocked(environment)" },
      { area: "a", node: 1, reason: "node returned blocked(environment)" },
      { area: "c", node: -1, reason: "not assigned to any node" },
    ]);
  });

  void it("blocks when an area is assigned to more than one node", () => {
    const decision = asAggregate(
      decide("area", ["a"], [ok(0, ["a"]), ok(1, ["a"])]),
    );
    assert.equal(decision.name, "blocked");
    assert.equal(decision.defect, "environment");
    assert.deepEqual(decision.uncovered, [
      { area: "a", node: -1, reason: "assigned to more than one node" },
    ]);
  });

  void it("covers the precedence table from SPEC §8.2", () => {
    const cases: Array<{
      nodes: FanoutNodeOutcome[];
      name: VerdictName;
      defect: VerdictDefect;
    }> = [
      {
        nodes: [ok(0, ["a"], "blocked", "code"), ok(1, ["b"], "changes_requested", "spec")],
        name: "blocked",
        defect: "spec",
      },
      {
        nodes: [
          ok(0, ["a"], "blocked", "environment"),
          ok(1, ["b"], "changes_requested", "plan"),
        ],
        name: "blocked",
        defect: "environment",
      },
      {
        nodes: [
          ok(0, ["a"], "changes_requested", "code"),
          ok(1, ["b"], "changes_requested", "plan"),
        ],
        name: "changes_requested",
        defect: "plan",
      },
      {
        nodes: [ok(0, ["a"], "blocked", "code"), ok(1, ["b"], "changes_requested", "plan")],
        name: "blocked",
        defect: "code",
      },
    ];
    for (const entry of cases) {
      const decision = asAggregate(decide("area", ["a", "b"], entry.nodes));
      assert.equal(decision.name, entry.name);
      assert.equal(decision.defect, entry.defect);
    }
  });

  void it("normalizes blocked+plan to code with the deterministic note", () => {
    const decision = asAggregate(
      decide("area", ["a", "b"], [
        ok(0, ["a"], "blocked", "code"),
        ok(1, ["b"], "changes_requested", "plan"),
      ]),
    );
    assert.equal(decision.name, "blocked");
    assert.equal(decision.defect, "code");
    assert.equal(decision.normalization, NORMALIZATION);
  });

  void it("does not normalize changes_requested+plan", () => {
    const decision = asAggregate(
      decide("area", ["a", "b"], [
        ok(0, ["a"], "changes_requested", "code"),
        ok(1, ["b"], "changes_requested", "plan"),
      ]),
    );
    assert.equal(decision.defect, "plan");
    assert.equal(decision.normalization, undefined);
  });

  void it("turns a blocked(environment) angle into a gap for its focus", () => {
    const decision = asAggregate(
      decide("angle", ["x", "y"], [
        ok(0, ["x"]),
        ok(1, ["y"], "blocked", "environment"),
      ]),
    );
    assert.equal(decision.name, "blocked");
    assert.equal(decision.defect, "environment");
    assert.deepEqual(decision.uncovered, [
      { area: "y", node: 1, reason: "node returned blocked(environment)" },
    ]);
  });

  void it("blocks on an uncovered angle even when every node passes", () => {
    const decision = asAggregate(
      decide("angle", ["x", "y", "z"], [ok(0, ["x"]), ok(1, ["y"])]),
    );
    assert.equal(decision.name, "blocked");
    assert.deepEqual(decision.uncovered, [
      { area: "z", node: -1, reason: "not assigned to any node" },
    ]);
  });

  void it("is independent of node arrival order", () => {
    const nodes = [
      ok(0, ["a"], "blocked", "code"),
      ok(1, ["b"], "changes_requested", "plan"),
      ok(2, ["c"]),
    ];
    assert.deepEqual(
      decide("area", ["a", "b", "c"], nodes),
      decide("area", ["a", "b", "c"], [...nodes].reverse()),
    );
    assert.deepEqual(
      decide("area", ["a", "b"], [failed(0, ["a"]), failed(1, ["b"])]),
      decide("area", ["a", "b"], [failed(1, ["b"]), failed(0, ["a"])]),
    );
  });
});

function found(
  severity: FindingSeverity,
  file: string,
  problem: string,
  requiredChange: string,
  line?: number,
): VerdictFinding {
  return {
    severity,
    file,
    ...(line === undefined ? {} : { line }),
    problem,
    required_change: requiredChange,
  };
}

function verdictNode(
  index: number,
  focus: string[],
  name: VerdictName,
  defect: VerdictDefect,
  findings: VerdictFinding[] = [],
  evidence: string[] = [],
): FanoutNodeOutcome {
  return { kind: "succeeded", index, focus, verdict: { verdict: name, defect, findings, evidence } };
}

function aggregate(
  partition: FanoutPartition,
  pool: string[],
  nodes: FanoutNodeOutcome[],
) {
  return aggregateFanout({ phase: "plan_review", partition, pool, nodes });
}

function asAggregateResult(
  result: ReturnType<typeof aggregate>,
): FanoutAggregateResult {
  assert.equal(result.kind, "verdict");
  return result as FanoutAggregateResult;
}

const NORMALIZATION_EVIDENCE =
  "fanout: aggregate defect plan normalized to code (blocked cannot carry plan)";

void describe("aggregateFanout", () => {
  void it("dedupes findings by (file, line, problem) and keeps max severity", () => {
    const same = (severity: FindingSeverity, required: string) =>
      found(severity, "src/a.ts", "same problem", required);
    const result = asAggregateResult(
      aggregate("area", ["a", "b", "c"], [
        verdictNode(0, ["a"], "changes_requested", "plan", [same("major", "fix plan")]),
        verdictNode(1, ["b"], "changes_requested", "code", [same("critical", "fix code")]),
        verdictNode(2, ["c"], "changes_requested", "code", [same("minor", "fix minor")]),
      ]),
    );
    assert.equal(result.verdict.findings.length, 1);
    assert.deepEqual(result.verdict.findings[0], same("critical", "fix code"));
  });

  void it("takes required_change from the strongest node after a severity tie", () => {
    const finding = () => found("major", "src/a.ts", "same problem", "unused");
    const byDefect = asAggregateResult(
      aggregate("area", ["a", "b"], [
        verdictNode(0, ["a"], "changes_requested", "plan", [
          { ...finding(), required_change: "fix plan" },
        ]),
        verdictNode(1, ["b"], "changes_requested", "code", [
          { ...finding(), required_change: "fix code" },
        ]),
      ]),
    );
    assert.equal(byDefect.verdict.findings[0]?.required_change, "fix plan");

    const byIndex = asAggregateResult(
      aggregate("area", ["a", "b"], [
        verdictNode(0, ["a"], "changes_requested", "code", [
          { ...finding(), required_change: "first" },
        ]),
        verdictNode(1, ["b"], "changes_requested", "code", [
          { ...finding(), required_change: "second" },
        ]),
      ]),
    );
    assert.equal(byIndex.verdict.findings[0]?.required_change, "first");
  });

  void it("merges evidence in node order without exact duplicates after trim", () => {
    const result = asAggregateResult(
      aggregate("area", ["a", "b"], [
        verdictNode(1, ["b"], "pass", "none", [], [" shared ", "b-only"]),
        verdictNode(0, ["a"], "pass", "none", [], ["a", "shared"]),
      ]),
    );
    assert.deepEqual(result.verdict.evidence, ["a", "shared", "b-only"]);
  });

  void it("sorts findings canonically by severity, file, line and problem", () => {
    const result = asAggregateResult(
      aggregate("area", ["a"], [
        verdictNode(0, ["a"], "changes_requested", "code", [
          found("info", "b.ts", "z", "x"),
          found("critical", "z.ts", "p", "x"),
          found("major", "a.ts", "m2", "x", 2),
          found("major", "a.ts", "m1", "x", 1),
          found("major", "a.ts", "m0", "x"),
        ]),
      ]),
    );
    assert.deepEqual(
      result.verdict.findings.map((item) => [item.severity, item.file, item.line ?? 0, item.problem]),
      [
        ["critical", "z.ts", 0, "p"],
        ["major", "a.ts", 0, "m0"],
        ["major", "a.ts", 1, "m1"],
        ["major", "a.ts", 2, "m2"],
        ["info", "b.ts", 0, "z"],
      ],
    );
  });

  void it("is byte-identical for three node arrival orders", () => {
    const nodes = (): FanoutNodeOutcome[] => [
      verdictNode(0, ["a"], "changes_requested", "code", [found("major", "a.ts", "p", "c0")], ["e0"]),
      verdictNode(1, ["b"], "blocked", "environment", [], ["e1", "e0"]),
      verdictNode(2, ["c"], "pass", "none", [], ["e2"]),
    ];
    const all = nodes();
    const results = [[0, 1, 2], [2, 0, 1], [1, 2, 0]].map((order) =>
      asAggregateResult(
        aggregate("area", ["a", "b", "c"], order.map((index) => all[index])),
      ),
    );
    for (const result of results) {
      assert.equal(result.text, results[0].text);
      assert.equal(result.aggregateHash, results[0].aggregateHash);
      parseVerdict(result.text);
    }
    assert.match(results[0].aggregateHash, /^[0-9a-f]{64}$/);
  });

  void it("covers every §4.4 row and precedence example through parseVerdict", () => {
    const rows: Array<{
      label: string;
      partition: FanoutPartition;
      pool: string[];
      nodes: FanoutNodeOutcome[];
      name: VerdictName | "failed";
      defect?: VerdictDefect;
    }> = [
      {
        label: "all pass",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "pass", "none"), verdictNode(1, ["b"], "pass", "none")],
        name: "pass",
        defect: "none",
      },
      {
        label: "pass + blocked(spec)",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "pass", "none"), verdictNode(1, ["b"], "blocked", "spec", [found("critical", "p.ts", "x", "y")])],
        name: "blocked",
        defect: "spec",
      },
      {
        label: "changes(code) + blocked(environment)",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "changes_requested", "code", [found("major", "p.ts", "x", "y")]), verdictNode(1, ["b"], "blocked", "environment")],
        name: "blocked",
        defect: "environment",
      },
      {
        label: "pass + changes(plan) + changes(code)",
        partition: "area",
        pool: ["a", "b", "c"],
        nodes: [
          verdictNode(0, ["a"], "pass", "none"),
          verdictNode(1, ["b"], "changes_requested", "plan", [found("major", "p.ts", "x", "y")]),
          verdictNode(2, ["c"], "changes_requested", "code", [found("minor", "q.ts", "x", "y")]),
        ],
        name: "changes_requested",
        defect: "plan",
      },
      {
        label: "pass + failed node",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "pass", "none"), failed(1, ["b"], "invalid JSON")],
        name: "failed",
      },
      {
        label: "pass + blocked(environment) in area",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "pass", "none"), verdictNode(1, ["b"], "blocked", "environment")],
        name: "blocked",
        defect: "environment",
      },
      {
        label: "uncovered area with all pass",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "pass", "none")],
        name: "blocked",
        defect: "environment",
      },
      {
        label: "blocked(code) + changes(spec)",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "blocked", "code"), verdictNode(1, ["b"], "changes_requested", "spec", [found("critical", "p.ts", "x", "y")])],
        name: "blocked",
        defect: "spec",
      },
      {
        label: "blocked(environment) + changes(plan)",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "blocked", "environment"), verdictNode(1, ["b"], "changes_requested", "plan", [found("major", "p.ts", "x", "y")])],
        name: "blocked",
        defect: "environment",
      },
      {
        label: "changes(code) + changes(plan)",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "changes_requested", "code", [found("minor", "p.ts", "x", "y")]), verdictNode(1, ["b"], "changes_requested", "plan", [found("major", "q.ts", "x", "y")])],
        name: "changes_requested",
        defect: "plan",
      },
      {
        label: "blocked(code) + changes(plan)",
        partition: "area",
        pool: ["a", "b"],
        nodes: [verdictNode(0, ["a"], "blocked", "code"), verdictNode(1, ["b"], "changes_requested", "plan", [found("major", "p.ts", "x", "y")])],
        name: "blocked",
        defect: "code",
      },
    ];
    for (const row of rows) {
      const result = aggregate(row.partition, row.pool, row.nodes);
      if (row.name === "failed") {
        assert.equal(result.kind, "failed", row.label);
        continue;
      }
      const verdict = parseVerdict(asAggregateResult(result).text);
      assert.equal(verdict.verdict, row.name, row.label);
      assert.equal(verdict.defect, row.defect, row.label);
      if (verdict.verdict === "pass") assert.deepEqual(verdict.findings, [], row.label);
      if (verdict.verdict === "changes_requested") assert.ok(verdict.findings.length > 0, row.label);
    }
  });

  void it("adds deterministic synthetic evidence for a coverage gap", () => {
    const result = asAggregateResult(
      aggregate("area", ["a", "b"], [verdictNode(0, ["a"], "pass", "none")]),
    );
    assert.deepEqual(result.verdict.evidence, [
      'fanout coverage: area "b" was not verified by node -1 (not assigned to any node)',
    ]);
    parseVerdict(result.text);
  });

  void it("never emits blocked+plan and keeps the normalization evidence", () => {
    const result = asAggregateResult(
      aggregate("area", ["a", "b"], [
        verdictNode(0, ["a"], "blocked", "code"),
        verdictNode(1, ["b"], "changes_requested", "plan", [found("major", "p.ts", "x", "y")]),
      ]),
    );
    assert.equal(result.verdict.verdict, "blocked");
    assert.equal(result.verdict.defect, "code");
    assert.ok(result.verdict.evidence.includes(NORMALIZATION_EVIDENCE));
    assert.ok(!result.text.includes('"defect":"plan"'));
    parseVerdict(result.text);
  });

  void it("emits one compact canonical JSON as text and renders humans only in artifact", () => {
    const result = asAggregateResult(
      aggregate("area", ["a"], [verdictNode(0, ["a"], "pass", "none")]),
    );
    assert.equal(result.text, JSON.stringify(JSON.parse(result.text)));
    assert.ok(!result.text.includes("\n"));
    assert.ok(!result.text.includes("```"));
    assert.ok(!result.text.startsWith("Verdict:"));
    const order = ['"verdict"', '"defect"', '"findings"', '"evidence"'].map((key) =>
      result.text.indexOf(key),
    );
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.ok(result.artifact.rendered.startsWith("Verdict: pass"));
    assert.equal(result.artifact.aggregateHash, result.aggregateHash);
    assert.deepEqual(result.artifact.uncovered, []);
  });

  void it("fails the phase instead of repairing an invalid aggregate", () => {
    const result = aggregate("area", ["a"], [
      verdictNode(0, ["a"], "changes_requested", "code", []),
    ]);
    assert.equal(result.kind, "failed");
  });
});

void describe("formatFanoutProgress", () => {
  const succeeded = { status: "succeeded" as const, durationMs: 1500, cost: 0.001, costKnown: true };

  void it("prints the exact plan_review node lines", () => {
    assert.equal(
      formatFanoutProgress({
        type: "fanout-node-start",
        phase: "plan_review",
        index: 1,
        n: 3,
        focus: ["alpha", "beta"],
      }),
      "[stack] plan review node 2/3 — focus: alpha, beta",
    );
    assert.equal(
      formatFanoutProgress({
        type: "fanout-node-end",
        phase: "plan_review",
        index: 1,
        n: 3,
        result: succeeded,
      }),
      "[stack] plan review node 2/3 — ok (2s, $0.0010)",
    );
    assert.equal(
      formatFanoutProgress({
        type: "fanout-aggregate",
        phase: "plan_review",
        result: succeeded,
      }),
      "[stack] plan review aggregate — ok (2s, $0.0010)",
    );
  });

  void it("prints the exact verify lines with the card id", () => {
    assert.equal(
      formatFanoutProgress({
        type: "fanout-node-start",
        phase: "verifying",
        card: "card-one",
        index: 0,
        n: 3,
        focus: ["spec", "security"],
      }),
      "[stack] verify card-one node 1/3 — focus: spec, security",
    );
    assert.equal(
      formatFanoutProgress({
        type: "fanout-node-end",
        phase: "verifying",
        card: "card-one",
        index: 2,
        n: 3,
        result: { status: "failed", error: "provider failed", durationMs: 500 },
      }),
      "[stack] verify card-one node 3/3 — failed: provider failed (1s, unknown)",
    );
    assert.equal(
      formatFanoutProgress({
        type: "fanout-aggregate",
        phase: "verifying",
        card: "card-one",
        result: { status: "succeeded", durationMs: 3_000, cost: 0, costKnown: false },
      }),
      "[stack] verify card-one aggregate — ok (3s, unknown)",
    );
  });
});

function fanoutSummary(
  phase: "plan_review" | "verifying",
  generation: number,
  card?: string,
): FanoutSummary {
  const hash = "a".repeat(64);
  return {
    phase,
    ...(card === undefined ? {} : { card }),
    generation,
    n: 2,
    partition: phase === "plan_review" ? "area" : "angle",
    seed: 0,
    aggregate: { verdict: "pass", defect: "none", findings: [], evidence: ["ok"] },
    aggregateHash: hash,
    nodes: [
      { index: 0, focus: ["alpha"], status: "succeeded", verdict: "pass", defect: "none", cost: 0.001, costKnown: true, model: "test/model" },
      { index: 1, focus: ["beta"], status: "succeeded", verdict: "pass", defect: "none", cost: 0.002, costKnown: true, model: "test/model" },
    ],
    hashBefore: { spec: hash, plan: hash },
    hashAfter: { spec: hash, plan: hash },
    fingerprintBefore: "before",
    fingerprintAfter: "after",
    coverage: [],
  };
}

void describe("renderFanoutRunSummary", () => {
  void it("renders nothing without an active manifest or summaries", () => {
    assert.deepEqual(renderFanoutRunSummary(undefined, []), []);
  });

  void it("renders the node table and the aggregate row from a summary", () => {
    const lines = renderFanoutRunSummary(undefined, [fanoutSummary("plan_review", 1)]);
    const text = lines.join("\n");
    assert.match(text, /## Fan-out/);
    assert.match(text, /### plan review generation 1/);
    assert.match(text, /\| index \| focus \| verdict \| defect \| cost \| model \|/);
    assert.match(text, /\| 0 \| alpha \| pass \| none \| \$0\.0010 \| test\/model \|/);
    assert.match(text, /\| aggregate \| — \| pass \| none \| — \| — \|/);
    assert.equal(text.split("| index | focus |").length - 1, 1);
  });

  void it("keeps both phases after a verify rework", () => {
    const lines = renderFanoutRunSummary(undefined, [
      fanoutSummary("plan_review", 1),
      fanoutSummary("verifying", 2, "card-one"),
    ]);
    const text = lines.join("\n");
    assert.match(text, /### plan review generation 1/);
    assert.match(text, /### verify card-one generation 2/);
    assert.equal(text.split("| index | focus |").length - 1, 2);
  });

  void it("deduplicates by (phase, card) with the active manifest first", () => {
    const hash = "a".repeat(64);
    const active: FanoutManifest = {
      generation: 2,
      phase: "plan_review",
      n: 2,
      partition: "area",
      seed: 0,
      pool: ["alpha", "beta"],
      nodes: [
        { index: 0, stepId: "plan-review-g2-node-0", focus: ["alpha"], state: "done" },
        { index: 1, stepId: "plan-review-g2-node-1", focus: ["beta"], state: "done" },
      ],
      status: "aggregated",
      hashBefore: { spec: hash, plan: hash },
      fingerprintBefore: "before",
      aggregate: {
        verdict: { verdict: "blocked", defect: "spec", findings: [], evidence: ["blocked"] },
        aggregateHash: hash,
      },
      hashAfter: { spec: hash, plan: hash },
      fingerprintAfter: "after",
      coverage: [],
    };
    const lines = renderFanoutRunSummary(active, [
      fanoutSummary("plan_review", 1),
      fanoutSummary("verifying", 1, "card-one"),
    ]);
    const text = lines.join("\n");
    assert.match(text, /### plan review generation 2/);
    assert.doesNotMatch(text, /### plan review generation 1/);
    assert.match(text, /### verify card-one generation 1/);
    assert.match(text, /\| aggregate \| — \| blocked \| spec \| — \| — \|/);
    assert.equal(text.split("| index | focus |").length - 1, 2);
  });

  void it("renders one table for a blocked manifest without summaries", () => {
    const hash = "a".repeat(64);
    const active: FanoutManifest = {
      generation: 1,
      phase: "verifying",
      card: "card-one",
      n: 1,
      partition: "angle",
      seed: 0,
      pool: ["spec"],
      nodes: [{ index: 0, stepId: "verify-card-one-g1-node-0", focus: ["spec"], state: "done" }],
      status: "aggregated",
      hashBefore: { spec: hash, plan: hash },
      fingerprintBefore: "before",
      aggregate: {
        verdict: { verdict: "blocked", defect: "environment", findings: [], evidence: ["environment"] },
        aggregateHash: hash,
      },
      hashAfter: { spec: hash, plan: hash },
      fingerprintAfter: "after",
      coverage: [{ area: "spec", node: 0, reason: "node returned blocked(environment)" }],
    };
    const text = renderFanoutRunSummary(active, []).join("\n");
    assert.match(text, /### verify card-one generation 1/);
    assert.equal(text.split("| index | focus |").length - 1, 1);
  });
});
