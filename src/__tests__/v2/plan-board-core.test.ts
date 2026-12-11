import assert from "node:assert";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import {
  buildCardTask,
  filesOverlap,
  markerLine,
  parseMapping,
  parseMarker,
  planBoardLayout,
  planHashOf,
  resolveCardKind,
  serializeMapping,
  type PlanBoardMapping,
} from "../../v2/plan-board-core.ts";
import type { StackPlan, StackPlanCard } from "../../v2/stack-plan.ts";

function card(partial: Partial<StackPlanCard> & { id: string }): StackPlanCard {
  return {
    title: `Title ${partial.id}`,
    why: `Why ${partial.id}`,
    what: `What ${partial.id}`,
    how: [`How ${partial.id} one`],
    dependsOn: [],
    degradation: `Degradation ${partial.id}`,
    checks: [`check ${partial.id}`],
    rollback: `Rollback ${partial.id}`,
    ...partial,
  };
}

function plan(...cards: StackPlanCard[]): StackPlan {
  return { goal: "Ship the thing", cards };
}

function byId(layout: ReturnType<typeof planBoardLayout>, cardId: string) {
  const found = layout.cards.find((candidate) => candidate.cardId === cardId);
  assert.ok(found, `card ${cardId} in layout`);
  return found;
}

void describe("plan-board-core", () => {
  void it("computes layers from earlier-only dependsOn", () => {
    const layout = planBoardLayout(
      plan(
        card({ id: "a" }),
        card({ id: "b" }),
        card({ id: "c", dependsOn: ["a", "b"] }),
        card({ id: "d", dependsOn: ["c"] }),
      ),
    );
    assert.deepEqual(layout.cards.map((c) => c.layer), [0, 0, 1, 2]);
    assert.equal(layout.layers, 3);
    assert.equal(layout.planGoal, "Ship the thing");

    const single = planBoardLayout(plan(card({ id: "only" })));
    assert.equal(single.cards[0].layer, 0);
    assert.equal(single.layers, 1);
  });

  void it("treats undeclared or overlapping files as serial within a layer", () => {
    // Exact match, ancestor/descendant, and one-sided undefined all overlap.
    assert.equal(filesOverlap(["src/v2/a.ts"], ["src/v2/a.ts"]), true);
    assert.equal(filesOverlap(["src/v2"], ["src/v2/a.ts"]), true);
    assert.equal(filesOverlap(["src/v2/a.ts"], ["src/v2"]), true);
    assert.equal(filesOverlap(undefined, ["src/v2/a.ts"]), true);
    assert.equal(filesOverlap(["src/v2/a.ts"], undefined), true);
    assert.equal(filesOverlap(undefined, undefined), true);
    // Segment-wise: a shared string prefix is not an overlap.
    assert.equal(filesOverlap(["src/v2"], ["src/v22/a.ts"]), false);

    const layout = planBoardLayout(
      plan(
        card({ id: "a", files: ["src/v2"] }),
        card({ id: "b", files: ["src/v2/a.ts"] }),
        card({ id: "c" }),
      ),
    );
    assert.deepEqual(byId(layout, "b").serialDependsOn, ["a"]);
    // c declares no files: serial after both earlier unordered cards.
    assert.deepEqual(byId(layout, "c").serialDependsOn, ["a", "b"]);
    assert.deepEqual(byId(layout, "a").serialDependsOn, []);
  });

  void it("serializes unordered overlapping pairs across layers", () => {
    const layout = planBoardLayout(
      plan(
        card({ id: "p", files: ["src/p.ts"] }),
        card({ id: "a", files: ["src/a.ts"] }),
        card({ id: "b", dependsOn: ["p"], files: ["src/a.ts"] }),
      ),
    );
    assert.equal(byId(layout, "b").layer, 1);
    assert.deepEqual(byId(layout, "b").serialDependsOn, ["a"]);
    assert.deepEqual(byId(layout, "b").effectiveDependsOn, ["p", "a"]);
    // p and a are disjoint, so no edge between them.
    assert.deepEqual(byId(layout, "a").serialDependsOn, []);
  });

  void it("keeps disjoint unordered pairs parallel", () => {
    assert.equal(filesOverlap(["src/a.ts"], ["src/b.ts"]), false);
    const layout = planBoardLayout(
      plan(card({ id: "a", files: ["src/a.ts"] }), card({ id: "b", files: ["src/b.ts"] })),
    );
    assert.deepEqual(byId(layout, "b").serialDependsOn, []);
    assert.deepEqual(byId(layout, "b").effectiveDependsOn, []);
  });

  void it("never adds edges between ordered pairs", () => {
    const layout = planBoardLayout(
      plan(
        card({ id: "a", files: ["src/shared.ts"] }),
        card({ id: "b", dependsOn: ["a"], files: ["src/shared.ts"] }),
        card({ id: "c", dependsOn: ["b"], files: ["src/shared.ts"] }),
        card({ id: "d", dependsOn: ["a", "c"], files: ["src/shared.ts"] }),
      ),
    );
    for (const boardCard of layout.cards) {
      assert.deepEqual(boardCard.serialDependsOn, []);
    }
    // Effective deps: plan deps in plan order, no duplicates.
    assert.deepEqual(byId(layout, "d").effectiveDependsOn, ["a", "c"]);
  });

  void it("layout is acyclic, deterministic and duplicate-free", () => {
    const fixture = plan(
      card({ id: "a", files: ["src/x.ts"] }),
      card({ id: "b" }),
      card({ id: "c", dependsOn: ["a"], files: ["src/x.ts"] }),
      card({ id: "d", dependsOn: ["c"] }),
      card({ id: "e", files: ["src/y.ts"] }),
    );
    const first = planBoardLayout(fixture);
    const second = planBoardLayout(fixture);
    assert.equal(JSON.stringify(first), JSON.stringify(second));

    for (const boardCard of first.cards) {
      assert.equal(new Set(boardCard.effectiveDependsOn).size, boardCard.effectiveDependsOn.length);
      assert.ok(!boardCard.effectiveDependsOn.includes(boardCard.cardId), "no self-edge");
      assert.ok(!boardCard.serialDependsOn.includes(boardCard.cardId), "no self serial-edge");
    }

    // Kahn topo-sort over effective deps must consume every card.
    const pending = new Map(first.cards.map((c) => [c.cardId, new Set(c.effectiveDependsOn)]));
    const done: string[] = [];
    while (pending.size > 0) {
      const ready = [...pending.entries()].filter(([, deps]) => [...deps].every((d) => done.includes(d)));
      assert.ok(ready.length > 0, "effective graph has a cycle");
      for (const [cardId] of ready) {
        done.push(cardId);
        pending.delete(cardId);
      }
    }
    assert.equal(done.length, first.cards.length);
  });

  void it("normalizes missing kind to exploratory", () => {
    const legacy = card({ id: "legacy" });
    assert.equal(resolveCardKind(legacy), "exploratory");
    assert.equal(resolveCardKind({ ...legacy, kind: "mechanical" }), "mechanical");

    const hash = planHashOf(Buffer.from("plan-bytes", "utf8"));
    const layout = planBoardLayout(plan(legacy, card({ id: "typed", kind: "mechanical" })));
    assert.equal(byId(layout, "legacy").kind, "exploratory");

    const marker = markerLine(byId(layout, "legacy"), hash);
    assert.ok(marker.startsWith(`[fanout-c1 card=legacy plan=${hash.slice(0, 16)} kind=exploratory layer=0]`));
    assert.deepEqual(parseMarker(`${marker}\nWhat: x`), {
      cardId: "legacy",
      planHash16: hash.slice(0, 16),
    });
    assert.equal(parseMarker(`What: x\n${marker}`), undefined);
  });

  void it("builds a deterministic task snapshot with marker, kind and files", () => {
    const fixture = plan(
      card({ id: "a", files: ["src/a.ts"], checks: ["npm test", "npm run typecheck"] }),
      card({
        id: "b",
        kind: "mechanical",
        dependsOn: ["a"],
        how: ["Step one", "Step two"],
      }),
    );
    const layout = planBoardLayout(fixture);
    const hash = planHashOf(Buffer.from("snapshot-plan", "utf8"));

    const first = buildCardTask(byId(layout, "b"), fixture, hash);
    const second = buildCardTask(byId(layout, "b"), fixture, hash);
    assert.deepEqual(second, first);
    assert.equal(first.title, "Title b");
    assert.equal(first.doneWhen, fixture.cards[1].checks.join(" | "));
    assert.ok(first.goal.startsWith(`${markerLine(byId(layout, "b"), hash)}\n`));
    assert.match(first.goal, /Kind: mechanical/);
    assert.match(first.goal, /Files: not declared/);
    assert.match(first.goal, /Plan deps: a/);
    assert.match(first.goal, /1\. Step one\n2\. Step two/);
    assert.match(first.goal, /Degradation: Degradation b/);
    assert.match(first.goal, /Rollback: Rollback b/);

    const aTask = buildCardTask(byId(layout, "a"), fixture, hash);
    assert.match(aTask.goal, /Files: src\/a\.ts/);
    assert.match(aTask.goal, /Kind: exploratory/);
    assert.ok(aTask.priority > first.priority, "priority decreases with index");
    assert.throws(() => buildCardTask(byId(layout, "a"), plan(card({ id: "other" })), hash), /no card a/);
  });

  void it("serializes mapping deterministically and hashes exact bytes", () => {
    const bytes = Buffer.from("exact plan.json bytes\n", "utf8");
    assert.equal(planHashOf(bytes), createHash("sha256").update(bytes).digest("hex"));
    assert.match(planHashOf(bytes), /^[0-9a-f]{64}$/);

    const layout = planBoardLayout(
      plan(card({ id: "a", files: ["src/a.ts"] }), card({ id: "b", dependsOn: ["a"], kind: "mechanical" })),
    );
    const hash = planHashOf(bytes);
    const mapping: PlanBoardMapping = {
      version: 1,
      team: "Alpha",
      teamId: "team-1",
      planFile: "plan.json",
      planHash: hash,
      planGoal: layout.planGoal,
      createdAt: "2026-12-12T00:00:00.000Z",
      maxParallel: 2,
      tasks: layout.cards.map((boardCard, index) => ({
        cardId: boardCard.cardId,
        taskId: `bt-${index + 1}`,
        title: `Title ${boardCard.cardId}`,
        kind: boardCard.kind,
        ...(boardCard.files === undefined ? {} : { files: boardCard.files }),
        layer: boardCard.layer,
        dependsOn: boardCard.dependsOn,
        serialDependsOn: boardCard.serialDependsOn,
      })),
    };

    const text = serializeMapping(mapping);
    assert.equal(serializeMapping(mapping), text);
    assert.ok(text.endsWith("\n"));
    assert.deepEqual(parseMapping(text, { teamId: "team-1", planHash: hash, planFile: "plan.json" }), {
      ok: true,
      mapping,
    });
  });

  void it("rejects malformed or mismatched mapping", () => {
    const hash = planHashOf(Buffer.from("mapping-plan", "utf8"));
    const otherHash = planHashOf(Buffer.from("other-plan", "utf8"));
    const base: PlanBoardMapping = {
      version: 1,
      team: "Alpha",
      teamId: "team-1",
      planFile: "plan.json",
      planHash: hash,
      planGoal: "Ship the thing",
      createdAt: "2026-12-12T00:00:00.000Z",
      maxParallel: 1,
      tasks: [
        {
          cardId: "a",
          taskId: "bt-1",
          title: "Title a",
          kind: "exploratory",
          layer: 0,
          dependsOn: [],
          serialDependsOn: [],
        },
      ],
    };
    const expected = { teamId: "team-1", planHash: hash, planFile: "plan.json" };
    const reject = (text: string, exp: typeof expected = expected) => {
      const result = parseMapping(text, exp);
      assert.equal(result.ok, false, text.slice(0, 80));
      return result.ok === false ? result.reason : "";
    };

    assert.match(reject("{not json"), /not valid JSON/);
    assert.match(reject(JSON.stringify({ ...base, version: 2 })), /version/);
    assert.match(reject(JSON.stringify({ ...base, tasks: [] })), /tasks/);
    assert.match(reject(JSON.stringify({ ...base, planHash: otherHash })), /planHash/);
    // planFile is the source plan file: a different stored value is rejected,
    // whichever side carries the mismatch.
    assert.match(reject(JSON.stringify({ ...base, planFile: "evil.json" })), /planFile/);
    assert.match(
      reject(serializeMapping(base), { teamId: "team-1", planHash: hash, planFile: "evil.json" }),
      /planFile/,
    );
    assert.match(
      reject(JSON.stringify({ ...base, teamId: "team-2" })),
      /teamId/,
    );
    assert.match(
      reject(JSON.stringify({ ...base, tasks: [{ ...base.tasks[0], taskId: "task-1" }] })),
      /bt-/,
    );
    assert.match(
      reject(JSON.stringify({ ...base, tasks: [{ ...base.tasks[0], cardId: "" }] })),
      /cardId/,
    );
    assert.equal(parseMapping(serializeMapping(base), expected).ok, true);
  });
});
