import assert from "node:assert";
import { describe, it } from "node:test";

import type { PlanAgent } from "../../v2/planner.ts";
import {
  MAX_DAG_NODES,
  dagIsTerminal,
  dagParentsContext,
  dagPropagateBlocked,
  dagReadySet,
  dagSelectWave,
  parsePlanDocument,
  planNodeToStep,
  validateDagPlan,
  type DagStatuses,
} from "../../v2/pipeline-dag.ts";
import { READ_ONLY_RULES } from "../../v2/pipelines.ts";

const AGENTS: PlanAgent[] = [
  { name: "plan", description: "read-only researcher" },
  { name: "build", description: "implementation agent" },
  { name: "Reviewer", description: "review agent" },
];

interface RawNode {
  id: string;
  agent?: unknown;
  mode: string;
  task?: unknown;
  dependsOn?: unknown;
  join?: unknown;
  [key: string]: unknown;
}

/** 3 recon fan-out branches + synthesize join + change + review. */
function validDagDoc(): { goal: string; nodes: RawNode[] } {
  return {
    goal: "add multiply with a DAG plan",
    nodes: [
      { id: "recon-a", agent: "plan", mode: "analyze", task: "survey math.js", dependsOn: [] },
      { id: "recon-b", agent: "plan", mode: "analyze", task: "survey tests", dependsOn: [] },
      { id: "recon-c", agent: "plan", mode: "analyze", task: "survey board", dependsOn: [] },
      {
        id: "synthesize",
        agent: "reviewer",
        mode: "analyze",
        task: "merge the recon findings",
        dependsOn: ["recon-c", "recon-a", "recon-b"],
        join: "synthesize",
      },
      {
        id: "implement",
        agent: "build",
        mode: "change",
        task: "add multiply to math.js",
        dependsOn: ["synthesize"],
      },
      { id: "review", agent: "Reviewer", mode: "analyze", task: "review the diff", dependsOn: ["implement"] },
    ],
  };
}

function linearStepsDoc() {
  return {
    goal: "add multiply",
    steps: [
      { id: "implement", agent: "build", mode: "change", task: "add multiply to math.js" },
      { id: "review", agent: "reviewer", mode: "analyze", task: "review the diff" },
    ],
  };
}

void describe("validateDagPlan", () => {
  void it("accepts a valid DAG with fan-out, synthesize join, change and review", () => {
    const plan = validateDagPlan(validDagDoc(), AGENTS);

    assert.equal(plan.goal, "add multiply with a DAG plan");
    assert.equal(plan.nodes.length, 6);

    const synth = plan.nodes.find((node) => node.id === "synthesize");
    assert.ok(synth);
    assert.equal(synth.join, "synthesize");
    assert.deepEqual(synth.dependsOn, ["recon-c", "recon-a", "recon-b"]);

    const implement = plan.nodes.find((node) => node.id === "implement");
    assert.ok(implement);
    assert.equal(implement.mode, "change");
    assert.equal(implement.join, undefined);
    assert.deepEqual(implement.dependsOn, ["synthesize"]);
  });

  void it("normalizes agent names and trims the goal", () => {
    const doc = validDagDoc();
    doc.goal = "  add multiply with a DAG plan  ";
    doc.nodes[3].agent = "REVIEWER";
    doc.nodes[5].agent = "reviewer";

    const plan = validateDagPlan(doc, AGENTS);

    assert.equal(plan.goal, "add multiply with a DAG plan");
    assert.equal(plan.nodes[3].agent, "Reviewer");
    assert.equal(plan.nodes[5].agent, "Reviewer");
  });

  void it("validates structurally when no agent list is given", () => {
    const doc = validDagDoc();
    doc.nodes[3].agent = "whoever";

    const plan = validateDagPlan(doc);

    assert.equal(plan.nodes.length, 6);
    assert.equal(plan.nodes[3].agent, "whoever");
  });

  void it("accepts a concat join without agent and task", () => {
    const doc = {
      goal: "concat join",
      nodes: [
        { id: "recon-a", agent: "plan", mode: "analyze", task: "survey A", dependsOn: [] },
        { id: "recon-b", agent: "plan", mode: "analyze", task: "survey B", dependsOn: [] },
        { id: "merged", mode: "analyze", dependsOn: ["recon-a", "recon-b"], join: "concat" },
      ],
    };

    const plan = validateDagPlan(doc, AGENTS);
    const merged = plan.nodes.find((node) => node.id === "merged");
    assert.ok(merged);
    assert.equal(merged.join, "concat");
    assert.equal("agent" in merged, false);
    assert.equal("task" in merged, false);
  });

  void it("canonicalizes a concat node agent when a list is given", () => {
    const doc = {
      goal: "concat with agent",
      nodes: [
        { id: "recon-a", agent: "plan", mode: "analyze", task: "survey A", dependsOn: [] },
        { id: "recon-b", agent: "plan", mode: "analyze", task: "survey B", dependsOn: [] },
        {
          id: "merged",
          agent: "BUILD",
          task: "combine the findings",
          mode: "analyze",
          dependsOn: ["recon-a", "recon-b"],
          join: "concat",
        },
      ],
    };

    const plan = validateDagPlan(doc, AGENTS);
    assert.equal(plan.nodes[2].agent, "build");
  });

  void it("rejects duplicate node ids", () => {
    const doc = validDagDoc();
    doc.nodes[1].id = "recon-a";
    assert.throws(() => validateDagPlan(doc, AGENTS), /duplicated/);
  });

  void it("rejects a malformed id", () => {
    const doc = validDagDoc();
    doc.nodes[0].id = "Recon_A";
    assert.throws(() => validateDagPlan(doc, AGENTS), /id must be lowercase letters, digits and dashes/);
  });

  void it("rejects an id longer than 40 chars", () => {
    const doc = validDagDoc();
    doc.nodes[0].id = "a".repeat(41);
    assert.throws(() => validateDagPlan(doc, AGENTS), /id must be lowercase letters, digits and dashes/);
  });

  void it("rejects an unknown dependsOn reference", () => {
    const doc = validDagDoc();
    doc.nodes[4].dependsOn = ["ghost"];
    assert.throws(() => validateDagPlan(doc, AGENTS), /unknown node "ghost"/);
  });

  void it("rejects a self dependency", () => {
    const doc = validDagDoc();
    doc.nodes[0].dependsOn = ["recon-a"];
    assert.throws(() => validateDagPlan(doc, AGENTS), /must not contain the node itself/);
  });

  void it("rejects duplicate ids in dependsOn", () => {
    const doc = {
      goal: "duplicate deps",
      nodes: [
        { id: "a", agent: "plan", mode: "analyze", task: "a", dependsOn: [] },
        { id: "b", agent: "plan", mode: "analyze", task: "b", dependsOn: [] },
        { id: "c", agent: "plan", mode: "analyze", task: "c", dependsOn: ["a", "a"] },
      ],
    };
    assert.throws(() => validateDagPlan(doc, AGENTS), /dependsOn must not contain duplicate ids/);
  });

  void it("rejects a dependency cycle", () => {
    const doc = {
      goal: "cycle",
      nodes: [
        { id: "x", agent: "plan", mode: "analyze", task: "x", dependsOn: ["y"] },
        { id: "y", agent: "plan", mode: "analyze", task: "y", dependsOn: ["x"] },
      ],
    };
    assert.throws(() => validateDagPlan(doc, AGENTS), /contains a cycle/);
  });

  void it("rejects an unknown agent", () => {
    const doc = validDagDoc();
    doc.nodes[0].agent = "hacker";
    assert.throws(() => validateDagPlan(doc, AGENTS), /not available/);
  });

  void it("rejects an unknown node field", () => {
    const doc = validDagDoc();
    doc.nodes[0] = { ...doc.nodes[0], acceptance: "all tests green" };
    assert.throws(() => validateDagPlan(doc, AGENTS), /unsupported field "acceptance"/);
  });

  void it("rejects an unknown top-level field", () => {
    assert.throws(
      () => validateDagPlan({ ...validDagDoc(), parallel: 3 }, AGENTS),
      /unsupported field "parallel"/,
    );
  });

  void it("rejects join with fewer than 2 parents", () => {
    const doc = validDagDoc();
    doc.nodes[4].join = "synthesize";
    assert.throws(() => validateDagPlan(doc, AGENTS), /join requires at least 2 parents/);
  });

  void it("rejects a multi-parent node without join", () => {
    const doc = validDagDoc();
    doc.nodes[4].dependsOn = ["recon-a", "recon-b"];
    assert.throws(() => validateDagPlan(doc, AGENTS), /multi-parent node needs join/);
  });

  void it("rejects an unknown join value", () => {
    const doc = validDagDoc();
    doc.nodes[3].join = "merge";
    assert.throws(() => validateDagPlan(doc, AGENTS), /join must be "concat" or "synthesize"/);
  });

  void it("rejects concat join on a change node", () => {
    const doc = {
      goal: "concat on change",
      nodes: [
        { id: "a", agent: "plan", mode: "analyze", task: "a", dependsOn: [] },
        { id: "b", agent: "plan", mode: "analyze", task: "b", dependsOn: [] },
        { id: "c", agent: "build", mode: "change", task: "c", dependsOn: ["a", "b"], join: "concat" },
        { id: "review", agent: "Reviewer", mode: "analyze", task: "review", dependsOn: ["c"] },
      ],
    };
    assert.throws(() => validateDagPlan(doc, AGENTS), /only allowed for mode "analyze"/);
  });

  void it("rejects synthesize join on a change node", () => {
    const doc = {
      goal: "synthesize on change",
      nodes: [
        { id: "a", agent: "plan", mode: "analyze", task: "a", dependsOn: [] },
        { id: "b", agent: "plan", mode: "analyze", task: "b", dependsOn: [] },
        {
          id: "c",
          agent: "build",
          mode: "change",
          task: "c",
          dependsOn: ["a", "b"],
          join: "synthesize",
        },
        { id: "review", agent: "Reviewer", mode: "analyze", task: "review", dependsOn: ["c"] },
      ],
    };
    assert.throws(
      () => validateDagPlan(doc, AGENTS),
      /join "synthesize" is only allowed for mode "analyze"/,
    );
  });

  void it("rejects more than 16 nodes", () => {
    assert.equal(MAX_DAG_NODES, 16);
    const doc = {
      goal: "too many",
      nodes: Array.from({ length: MAX_DAG_NODES + 1 }, (_, i) => ({
        id: `n${i + 1}`,
        agent: "plan",
        mode: "analyze",
        task: `task ${i}`,
        dependsOn: [],
      })),
    };
    assert.throws(() => validateDagPlan(doc, AGENTS), new RegExp(`at most ${MAX_DAG_NODES} nodes`));
  });

  void it("accepts exactly 16 nodes", () => {
    const doc = {
      goal: "cap boundary",
      nodes: Array.from({ length: MAX_DAG_NODES }, (_, i) => ({
        id: `n${i + 1}`,
        agent: "plan",
        mode: "analyze",
        task: `task ${i}`,
        dependsOn: [],
      })),
    };
    assert.equal(validateDagPlan(doc, AGENTS).nodes.length, MAX_DAG_NODES);
  });

  void it("rejects an empty task", () => {
    const doc = validDagDoc();
    doc.nodes[0].task = "   ";
    assert.throws(() => validateDagPlan(doc, AGENTS), /task must be a non-empty string/);
  });

  void it("rejects a task longer than 4000 chars", () => {
    const doc = validDagDoc();
    doc.nodes[0].task = "x".repeat(4001);
    assert.throws(() => validateDagPlan(doc, AGENTS), /at most 4000 characters/);
  });

  void it("rejects a concat task longer than 4000 chars", () => {
    const doc = {
      goal: "concat long task",
      nodes: [
        { id: "a", agent: "plan", mode: "analyze", task: "A", dependsOn: [] },
        { id: "b", agent: "plan", mode: "analyze", task: "B", dependsOn: [] },
        {
          id: "merged",
          mode: "analyze",
          task: "x".repeat(4001),
          dependsOn: ["a", "b"],
          join: "concat",
        },
      ],
    };
    assert.throws(() => validateDagPlan(doc, AGENTS), /at most 4000 characters/);
  });

  void it("requires a task on a non-concat node", () => {
    const doc = validDagDoc();
    delete doc.nodes[0].task;
    assert.throws(() => validateDagPlan(doc, AGENTS), /task must be a non-empty string/);
  });

  void it("requires an agent on a non-concat node", () => {
    const doc = validDagDoc();
    delete doc.nodes[0].agent;
    assert.throws(() => validateDagPlan(doc, AGENTS), /agent must be a non-empty string/);

    doc.nodes[0].agent = 42;
    assert.throws(() => validateDagPlan(doc, AGENTS), /agent must be a string/);
  });

  void it("rejects a change node without a reachable analyze descendant", () => {
    const doc = validDagDoc();
    doc.nodes.pop();
    assert.throws(
      () => validateDagPlan(doc, AGENTS),
      /change node implement must be followed by an analyze node/,
    );
  });

  void it("accepts an analyze descendant reached through another change", () => {
    const doc = {
      goal: "transitive review",
      nodes: [
        { id: "first", agent: "build", mode: "change", task: "first change", dependsOn: [] },
        { id: "second", agent: "build", mode: "change", task: "second change", dependsOn: ["first"] },
        { id: "review", agent: "Reviewer", mode: "analyze", task: "review", dependsOn: ["second"] },
      ],
    };
    assert.equal(validateDagPlan(doc, AGENTS).nodes.length, 3);
  });

  void it("rejects dependsOn that is missing, not an array, or not all strings", () => {
    const missing = validDagDoc();
    delete missing.nodes[0].dependsOn;
    assert.throws(() => validateDagPlan(missing, AGENTS), /dependsOn must be an array of strings/);

    const scalar = validDagDoc();
    scalar.nodes[0].dependsOn = "recon-a";
    assert.throws(() => validateDagPlan(scalar, AGENTS), /dependsOn must be an array of strings/);

    const mixed = validDagDoc();
    mixed.nodes[0].dependsOn = [42];
    assert.throws(() => validateDagPlan(mixed, AGENTS), /dependsOn must be an array of strings/);
  });

  void it("rejects an empty goal", () => {
    const doc = validDagDoc();
    doc.goal = "   ";
    assert.throws(() => validateDagPlan(doc, AGENTS), /goal must be a non-empty string/);
  });

  void it("rejects empty or missing nodes", () => {
    assert.throws(
      () => validateDagPlan({ goal: "g", nodes: [] }, AGENTS),
      /nodes must be a non-empty array/,
    );
    assert.throws(() => validateDagPlan({ goal: "g" }, AGENTS), /nodes must be a non-empty array/);
  });

  void it("rejects a non-object plan", () => {
    assert.throws(() => validateDagPlan("nope", AGENTS), /must be a JSON object/);
  });
});

void describe("parsePlanDocument", () => {
  void it("routes a nodes document to DAG validation", () => {
    const parsed = parsePlanDocument(validDagDoc(), AGENTS);
    assert.equal(parsed.kind, "dag");
    if (parsed.kind === "dag") {
      assert.equal(parsed.plan.nodes.length, 6);
      assert.equal(parsed.plan.nodes[3].join, "synthesize");
    }
  });

  void it("routes a steps document to the planner validation", () => {
    const parsed = parsePlanDocument(linearStepsDoc(), AGENTS);
    assert.equal(parsed.kind, "steps");
    if (parsed.kind === "steps") {
      assert.equal(parsed.plan.steps.length, 2);
      assert.equal(parsed.plan.steps[1].agent, "Reviewer");
    }
  });

  void it("rejects a document with both steps and nodes", () => {
    assert.throws(
      () => parsePlanDocument({ ...validDagDoc(), steps: [] }, AGENTS),
      /either steps or nodes, not both/,
    );
  });

  void it("rejects a document with neither steps nor nodes", () => {
    assert.throws(() => parsePlanDocument({ goal: "g" }, AGENTS), /either steps or nodes/);
  });

  void it("rejects a non-object document", () => {
    assert.throws(() => parsePlanDocument(42, AGENTS), /must be a JSON object/);
  });
});

void describe("dagReadySet", () => {
  void it("returns roots while nothing has run and children only after parents succeed", () => {
    const plan = validateDagPlan(
      {
        goal: "deps",
        nodes: [
          { id: "root", agent: "plan", mode: "analyze", task: "root", dependsOn: [] },
          { id: "child", agent: "plan", mode: "analyze", task: "child", dependsOn: ["root"] },
        ],
      },
      AGENTS,
    );

    assert.deepEqual(dagReadySet(plan, {}).map((node) => node.id), ["root"]);
    assert.deepEqual(
      dagReadySet(plan, { root: "pending", child: "pending" }).map((node) => node.id),
      ["root"],
    );
    assert.deepEqual(
      dagReadySet(plan, { root: "succeeded" }).map((node) => node.id),
      ["child"],
    );
    assert.deepEqual(
      dagReadySet(plan, { root: "failed", child: "pending" }).map((node) => node.id),
      [],
    );
  });

  void it("keeps plan order and requires every parent to succeed", () => {
    const plan = validateDagPlan(validDagDoc(), AGENTS);

    assert.deepEqual(
      dagReadySet(plan, { "recon-a": "succeeded", "recon-b": "succeeded" }).map((node) => node.id),
      ["recon-c"],
    );
    assert.deepEqual(
      dagReadySet(plan, {
        "recon-a": "succeeded",
        "recon-b": "succeeded",
        "recon-c": "succeeded",
      }).map((node) => node.id),
      ["synthesize"],
    );
  });
});

void describe("dagPropagateBlocked", () => {
  void it("propagates blocking transitively and leaves independent branches alone", () => {
    const plan = validateDagPlan(
      {
        goal: "fail",
        nodes: [
          { id: "root", agent: "plan", mode: "analyze", task: "root", dependsOn: [] },
          { id: "child", agent: "plan", mode: "analyze", task: "child", dependsOn: ["root"] },
          { id: "grand", agent: "plan", mode: "analyze", task: "grand", dependsOn: ["child"] },
          { id: "side", agent: "plan", mode: "analyze", task: "side", dependsOn: [] },
        ],
      },
      AGENTS,
    );
    const statuses: DagStatuses = { root: "failed", side: "succeeded" };

    const result = dagPropagateBlocked(plan, statuses);

    assert.equal(result.root, "failed");
    assert.equal(result.child, "blocked");
    assert.equal(result.grand, "blocked");
    assert.equal(result.side, "succeeded");
    assert.deepEqual(statuses, { root: "failed", side: "succeeded" });
  });

  void it("blocks children of blocked parents and keeps other statuses", () => {
    const plan = validateDagPlan(
      {
        goal: "blocked",
        nodes: [
          { id: "root", agent: "plan", mode: "analyze", task: "root", dependsOn: [] },
          { id: "child", agent: "plan", mode: "analyze", task: "child", dependsOn: ["root"] },
        ],
      },
      AGENTS,
    );

    assert.equal(dagPropagateBlocked(plan, { root: "blocked" }).child, "blocked");
    assert.equal(
      dagPropagateBlocked(plan, { root: "blocked", child: "interrupted" }).child,
      "interrupted",
    );
  });
});

void describe("dagSelectWave", () => {
  void it("caps the wave at parallel and returns the remainder on the next wave", () => {
    const plan = validateDagPlan(
      {
        goal: "fan-out",
        nodes: [
          { id: "a", agent: "plan", mode: "analyze", task: "a", dependsOn: [] },
          { id: "b", agent: "plan", mode: "analyze", task: "b", dependsOn: [] },
          { id: "c", agent: "plan", mode: "analyze", task: "c", dependsOn: [] },
          { id: "d", agent: "plan", mode: "analyze", task: "d", dependsOn: [] },
        ],
      },
      AGENTS,
    );

    const first = dagSelectWave(plan, {}, 3);
    assert.deepEqual(
      first.map((node) => node.id),
      ["a", "b", "c"],
    );

    const statuses: DagStatuses = {};
    for (const node of first) {
      statuses[node.id] = "succeeded";
    }
    const second = dagSelectWave(plan, statuses, 3);
    assert.deepEqual(
      second.map((node) => node.id),
      ["d"],
    );
  });

  void it("runs a ready change alone even when analyze nodes are ready", () => {
    const plan = validateDagPlan(
      {
        goal: "change alone",
        nodes: [
          { id: "change", agent: "build", mode: "change", task: "change", dependsOn: [] },
          {
            id: "review",
            agent: "Reviewer",
            mode: "analyze",
            task: "review",
            dependsOn: ["change"],
          },
          { id: "other", agent: "plan", mode: "analyze", task: "other", dependsOn: [] },
        ],
      },
      AGENTS,
    );

    const wave = dagSelectWave(plan, {}, 3);
    assert.deepEqual(
      wave.map((node) => node.id),
      ["change"],
    );
  });

  void it("falls back to one node when parallel is NaN or not a number", () => {
    const plan = validateDagPlan(
      {
        goal: "nan",
        nodes: [
          { id: "a", agent: "plan", mode: "analyze", task: "a", dependsOn: [] },
          { id: "b", agent: "plan", mode: "analyze", task: "b", dependsOn: [] },
        ],
      },
      AGENTS,
    );

    assert.equal(dagSelectWave(plan, {}, Number.NaN).length, 1);
    assert.equal(dagSelectWave(plan, {}, 0).length, 1);
    assert.equal(dagSelectWave(plan, {}, "3" as unknown as number).length, 1);
    assert.equal(dagSelectWave(plan, {}, 2.7).length, 2);
  });
});

void describe("dagIsTerminal", () => {
  void it("is true only when every node has a terminal status", () => {
    const plan = validateDagPlan(
      {
        goal: "terminal",
        nodes: [
          { id: "a", agent: "plan", mode: "analyze", task: "a", dependsOn: [] },
          { id: "b", agent: "plan", mode: "analyze", task: "b", dependsOn: [] },
        ],
      },
      AGENTS,
    );

    assert.equal(dagIsTerminal(plan, { a: "succeeded", b: "succeeded" }), true);
    assert.equal(dagIsTerminal(plan, { a: "failed", b: "blocked" }), true);
    assert.equal(dagIsTerminal(plan, { a: "interrupted", b: "blocked" }), true);
    assert.equal(dagIsTerminal(plan, { a: "succeeded" }), false);
    assert.equal(dagIsTerminal(plan, { a: "pending", b: "succeeded" }), false);
    assert.equal(dagIsTerminal(plan, {}), false);
  });
});

void describe("dagParentsContext", () => {
  const parentsDoc = {
    goal: "parents",
    nodes: [
      { id: "a", agent: "plan", mode: "analyze", task: "a", dependsOn: [] },
      { id: "b", agent: "plan", mode: "analyze", task: "b", dependsOn: [] },
      {
        id: "joined",
        agent: "reviewer",
        mode: "analyze",
        task: "join",
        dependsOn: ["b", "a"],
        join: "synthesize",
      },
    ],
  };

  void it("builds sections in dependsOn order with ## headers", () => {
    const plan = validateDagPlan(parentsDoc, AGENTS);
    const node = plan.nodes[2];
    assert.ok(node);

    const context = dagParentsContext(plan, node, (id) => (id === "a" ? "  text A  " : "text B"));

    assert.equal(context, "## b\n\ntext B\n\n## a\n\ntext A");
  });

  void it("skips parents with empty text", () => {
    const plan = validateDagPlan(parentsDoc, AGENTS);
    const node = plan.nodes[2];
    assert.ok(node);

    const context = dagParentsContext(plan, node, (id) => (id === "a" ? "text A" : "   "));
    assert.equal(context, "## a\n\ntext A");

    assert.equal(dagParentsContext(plan, node, () => ""), "");
  });
});

void describe("planNodeToStep", () => {
  void it("maps an analyze node to a read-only step without gate", () => {
    const step = planNodeToStep({
      id: "recon",
      agent: "plan",
      mode: "analyze",
      task: "survey",
      dependsOn: [],
    });

    assert.equal(step.id, "recon");
    assert.equal(step.agent, "plan");
    assert.equal(step.task, "survey");
    assert.equal(step.permissions, READ_ONLY_RULES);
    assert.equal(step.gate, false);
    assert.equal(step.requireChanges, false);
  });

  void it("maps a change node to a gated step with requireChanges", () => {
    const step = planNodeToStep({
      id: "impl",
      agent: "build",
      mode: "change",
      task: "implement",
      dependsOn: [],
    });

    assert.equal(step.permissions, undefined);
    assert.equal(step.gate, true);
    assert.equal(step.requireChanges, true);
  });

  void it("maps a concat join node to a code-only step with agent join", () => {
    const step = planNodeToStep({
      id: "merged",
      mode: "analyze",
      dependsOn: ["a", "b"],
      join: "concat",
    });

    assert.equal(step.id, "merged");
    assert.equal(step.agent, "join");
    assert.equal(step.task, "");
    assert.equal(step.permissions, READ_ONLY_RULES);
    assert.equal(step.gate, false);
    assert.equal(step.requireChanges, false);
  });
});