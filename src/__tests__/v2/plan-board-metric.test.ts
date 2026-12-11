import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import type { Board } from "../../v2/board.ts";
import { planBoardLayout } from "../../v2/plan-board-core.ts";
import type { StackPlan } from "../../v2/stack-plan.ts";
import { teamExitCode, type TeamRunResult } from "../../v2/team.ts";
import {
  applyFanoutPlan,
  cleanupFanoutTemps,
  fanoutBoard,
  fanoutCard,
  fanoutTempDir,
  filesByCard,
  journalExecutor,
  makeFanoutRepo,
  runFanoutTeam,
  taskIdByCard,
  writeFanoutPlan,
  type JournalEntry,
  type VirtualClock,
} from "./plan-board-fixture.ts";

void after(() => cleanupFanoutTemps());

interface Setup {
  repo: string;
  board: Board;
  teamId: string;
  mapping: ReturnType<typeof applyFanoutPlan>;
  byCard: Map<string, string>;
}

function setupPlan(plan: StackPlan): Setup {
  const repo = makeFanoutRepo();
  const probe = fanoutBoard(repo);
  probe.board.close();
  const mapping = applyFanoutPlan(repo, writeFanoutPlan(repo, plan), 2);
  const reopened = fanoutBoard(repo);
  assert.equal(reopened.teamId, probe.teamId);
  return { repo, board: reopened.board, teamId: reopened.teamId, mapping, byCard: taskIdByCard(mapping) };
}

function layeredPlan(): StackPlan {
  return {
    goal: "Ship ABC layered",
    cards: [
      fanoutCard({ id: "a", files: ["src/a.ts"] }),
      fanoutCard({ id: "b", files: ["src/b.ts"] }),
      fanoutCard({ id: "c", dependsOn: ["a", "b"], files: ["src/c.ts"] }),
    ],
  };
}

function serialPlan(): StackPlan {
  // No files[] anywhere: every unordered pair overlaps, so serial edges chain a→b→c.
  return {
    goal: "Ship ABC serial",
    cards: [fanoutCard({ id: "a" }), fanoutCard({ id: "b" }), fanoutCard({ id: "c" })],
  };
}

interface CardOutcome {
  cardId: string;
  status: string;
  gate: string | null;
  checks: { name: string; status: string }[];
}

interface MetricRun {
  layers: number;
  proxy: number;
  maxParallel: number;
  intervals: { cardId: string; start: number; finish: number }[];
  layoutCards: ReturnType<typeof planBoardLayout>["cards"];
  outcomes: CardOutcome[];
  finalGate: string | null;
  merged: number;
  exitCode: number;
}

function metricOf(journal: JournalEntry[]): { proxy: number; maxParallel: number; intervals: MetricRun["intervals"] } {
  const intervals = journal.map((entry) => {
    assert.ok(entry.finish !== undefined, `card ${entry.cardId} must have finished`);
    return { cardId: entry.cardId, start: entry.start, finish: entry.finish as number };
  });
  assert.equal(intervals.length, 3);
  const proxy = Math.max(...intervals.map((i) => i.finish));
  // Half-open intervals [start, finish): a finish at t does not overlap a start at t.
  const events = intervals.flatMap((i) => [
    { at: i.start, delta: 1 },
    { at: i.finish, delta: -1 },
  ]);
  events.sort((x, y) => x.at - y.at || x.delta - y.delta);
  let open = 0;
  let maxParallel = 0;
  for (const event of events) {
    open += event.delta;
    maxParallel = Math.max(maxParallel, open);
  }
  intervals.sort((x, y) => x.cardId.localeCompare(y.cardId));
  return { proxy, maxParallel, intervals };
}

function outcomesOf(result: TeamRunResult, byCard: Map<string, string>): CardOutcome[] {
  const cardByTask = new Map([...byCard.entries()].map(([cardId, taskId]) => [taskId, cardId] as const));
  return result.tasks
    .map((task) => {
      const cardId = cardByTask.get(task.boardTaskId);
      assert.ok(cardId, `result task ${task.boardTaskId} must map to a card`);
      return {
        cardId,
        status: task.status,
        gate: task.gate?.status ?? null,
        checks: (task.gate?.checks ?? []).map((check) => ({ name: check.name, status: check.status })),
      } satisfies CardOutcome;
    })
    .sort((x, y) => x.cardId.localeCompare(y.cardId));
}

async function runOnce(kind: "serial" | "layered", runId: string): Promise<MetricRun> {
  const plan = kind === "layered" ? layeredPlan() : serialPlan();
  const layout = planBoardLayout(plan);
  const s = setupPlan(plan);
  try {
    const clock: VirtualClock = { now: 0 };
    const { executor, journal } = journalExecutor({
      clock,
      files: filesByCard(s.mapping),
      taskIds: s.byCard,
      // Barrier only in the layered branch, on exactly the two layer-0 cards;
      // the 5000 ms Promise.race timeout is a fail signal, never logic timing.
      ...(kind === "layered" ? { barrierCards: ["a", "b"], barrierTimeoutMs: 5_000 } : {}),
    });
    const result = await runFanoutTeam(s.board, s.repo, s.teamId, runId, executor, { maxParallel: 2 });

    assert.equal(result.merged, 3, `${kind}: ${JSON.stringify(result.tasks)}`);
    assert.equal(teamExitCode(result), 0, `${kind}: exit code`);
    assert.equal(result.finalGate?.status, "passed", `${kind}: final gate`);
    const outcomes = outcomesOf(result, s.byCard);
    assert.ok(outcomes.every((o) => o.status === "merged" && o.gate === "passed"), `${kind}: gates ${JSON.stringify(outcomes)}`);

    const { proxy, maxParallel, intervals } = metricOf(journal);
    return {
      layers: layout.layers,
      proxy,
      maxParallel,
      intervals,
      layoutCards: layout.cards,
      outcomes,
      finalGate: result.finalGate?.status ?? null,
      merged: result.merged,
      exitCode: teamExitCode(result),
    };
  } finally {
    s.board.close();
  }
}

void describe("plan-board fixture metric (C7)", () => {
  void it("layered proxy beats serial under virtual clocks, outcomes equal, rerun identical", async (t) => {
    // Layout preconditions (exact, from the plans themselves).
    const layeredLayout = planBoardLayout(layeredPlan());
    assert.equal(layeredLayout.layers, 2);
    assert.deepEqual(layeredLayout.cards.map((c) => c.layer), [0, 0, 1]);
    const serialLayout = planBoardLayout(serialPlan());
    assert.equal(serialLayout.layers, 1);
    assert.deepEqual(
      serialLayout.cards.map((c) => c.serialDependsOn),
      [[], ["a"], ["a", "b"]],
      "serial plan must chain every pair",
    );

    const serial = await runOnce("serial", "run-metric1");
    const layered = await runOnce("layered", "run-metric2");

    assert.equal(serial.proxy, 3);
    assert.equal(layered.proxy, 2);
    assert.ok(layered.proxy < serial.proxy, "layered proxy must beat serial proxy");
    assert.equal(serial.maxParallel, 1);
    assert.equal(layered.maxParallel, 2);
    assert.equal(layered.layers, 2);

    const outcomesEqual =
      JSON.stringify(serial.outcomes) === JSON.stringify(layered.outcomes) &&
      serial.finalGate === layered.finalGate &&
      serial.finalGate === "passed";
    assert.equal(outcomesEqual, true);

    // Determinism: a fresh pair of runs in this same test reproduces the numbers.
    const serial2 = await runOnce("serial", "run-metric4");
    const layered2 = await runOnce("layered", "run-metric3");
    assert.deepEqual(
      { serial: { proxy: serial2.proxy, maxParallel: serial2.maxParallel }, layered: { proxy: layered2.proxy, maxParallel: layered2.maxParallel } },
      { serial: { proxy: serial.proxy, maxParallel: serial.maxParallel }, layered: { proxy: layered.proxy, maxParallel: layered.maxParallel } },
    );
    assert.deepEqual(layered2.intervals, layered.intervals);
    assert.deepEqual(serial2.intervals, serial.intervals);

    const payload = {
      layers: layered.layers,
      maxParallel: { serial: serial.maxParallel, layered: layered.maxParallel },
      proxy: { serial: serial.proxy, layered: layered.proxy },
      cards: layered.layoutCards.map((card) => ({
        cardId: card.cardId,
        layer: card.layer,
        dependsOn: card.dependsOn,
        serialDependsOn: card.serialDependsOn,
        ...(card.files === undefined ? {} : { files: card.files }),
      })),
      outcomesEqual,
    };
    // Reference-only artifact location under os.tmpdir(); numbers live in the diagnostic.
    const artifactPath = path.join(fanoutTempDir("deus-fanout-metric-"), "plan-board-metric.json");
    fs.writeFileSync(artifactPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
    t.diagnostic(JSON.stringify(payload, null, 2));
    t.diagnostic(`artifact (os.tmpdir, reference only): ${artifactPath}`);
    t.diagnostic(`intervals serial=${JSON.stringify(serial.intervals)} layered=${JSON.stringify(layered.intervals)}`);
  });
});
