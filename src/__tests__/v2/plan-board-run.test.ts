import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import type { Board } from "../../v2/board.ts";
import { buildTeamGraph, type TeamGraph } from "../../v2/board-graph.ts";
import { finalGateReportPath } from "../../v2/final-gate.ts";
import type { PlanBoardMapping } from "../../v2/plan-board-core.ts";
import type { StackPlan } from "../../v2/stack-plan.ts";
import { loadTeamRun, teamRecordFile } from "../../v2/team-state.ts";
import { teamExitCode } from "../../v2/team.ts";
import {
  FANOUT_OK_CHECKS,
  applyFanoutPlan,
  cleanupFanoutTemps,
  fanoutBoard,
  fanoutCard,
  fanoutGit,
  filesByCard,
  journalExecutor,
  makeFanoutRepo,
  runFanoutTeam,
  taskIdByCard,
  writeFanoutPlan,
  type JournalEntry,
} from "./plan-board-fixture.ts";

void after(() => cleanupFanoutTemps());

interface FanoutRun {
  repo: string;
  board: Board;
  teamId: string;
  teamName: string;
  mapping: PlanBoardMapping;
  byCard: Map<string, string>;
}

/** Repo + adapter + reopened board, ready for runCodingTeam. Caller closes board. */
function setupFanout(plan: StackPlan, maxParallel = 2): FanoutRun {
  const repo = makeFanoutRepo();
  const probe = fanoutBoard(repo);
  const teamName = probe.teamName;
  probe.board.close();

  const planFile = writeFanoutPlan(repo, plan);
  const mapping = applyFanoutPlan(repo, planFile, maxParallel);

  const reopened = fanoutBoard(repo);
  assert.equal(reopened.teamId, probe.teamId);
  return {
    repo,
    board: reopened.board,
    teamId: reopened.teamId,
    teamName,
    mapping,
    byCard: taskIdByCard(mapping),
  };
}

function standardPlan(): StackPlan {
  return {
    goal: "Ship ABC",
    cards: [
      fanoutCard({ id: "a", files: ["src/a.ts"] }),
      fanoutCard({ id: "b", files: ["src/b.ts"] }),
      fanoutCard({ id: "c", dependsOn: ["a", "b"], files: ["src/c.ts"] }),
    ],
  };
}

function graphOf(s: FanoutRun): TeamGraph {
  const team = s.board.getTeamByName(s.teamName);
  assert.ok(team);
  return buildTeamGraph({
    team: { teamId: team.teamId, name: team.name, status: team.status },
    tasks: s.board.list({ teamId: s.teamId }),
    now: Date.now(),
  });
}

function entryByCard(journal: JournalEntry[], cardId: string): JournalEntry {
  const entry = journal.find((e) => e.cardId === cardId);
  assert.ok(entry, `journal must contain card ${cardId}`);
  assert.ok(entry.finishSeq !== undefined, `card ${cardId} must have finished`);
  return entry;
}

function maxConcurrency(entries: JournalEntry[]): number {
  const events: { seq: number; delta: number }[] = [];
  for (const e of entries) {
    assert.ok(e.finishSeq !== undefined);
    events.push({ seq: e.startSeq, delta: 1 }, { seq: e.finishSeq as number, delta: -1 });
  }
  events.sort((a, b) => a.seq - b.seq || b.delta - a.delta);
  let current = 0;
  let peak = 0;
  for (const event of events) {
    current += event.delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

function gitOk(cwd: string, ...args: string[]): boolean {
  return spawnSync("git", args, { cwd }).status === 0;
}

void describe("plan-board team-run fan-out (C6)", () => {
  void it("runs the layer in parallel and waits for both before the next layer", async () => {
    const s = setupFanout(standardPlan());
    try {
      // Board before the run: 3 tasks, C depends on A and B, all session flow.
      const tasks = s.board.list({ teamId: s.teamId });
      assert.equal(tasks.length, 3);
      const taskC = tasks.find((t) => t.boardTaskId === s.byCard.get("c"));
      assert.ok(taskC);
      assert.deepEqual(taskC.dependsOn, [s.byCard.get("a"), s.byCard.get("b")]);
      assert.ok(tasks.every((t) => t.flow === "session" && t.status === "backlog"));

      const { executor, journal } = journalExecutor({
        files: filesByCard(s.mapping),
        taskIds: s.byCard,
        barrierCards: ["a", "b"],
        barrierTimeoutMs: 5_000,
      });
      const result = await runFanoutTeam(s.board, s.repo, s.teamId, "run-fanout1", executor, {
        maxParallel: 2,
      });

      assert.equal(result.merged, 3, JSON.stringify(result.tasks));
      assert.equal(teamExitCode(result), 0);
      assert.ok(tasks.every((t) => s.board.getTask(t.boardTaskId)?.status === "done"));

      const a = entryByCard(journal, "a");
      const b = entryByCard(journal, "b");
      const c = entryByCard(journal, "c");
      // A/B intervals overlap (barrier guarantees both started), peak >= 2.
      assert.ok(maxConcurrency([a, b]) >= 2, "A and B must overlap");
      assert.ok(a.startSeq < (b.finishSeq as number) && b.startSeq < (a.finishSeq as number));
      // C starts only after both A and B finished their sessions.
      assert.ok(c.startSeq > (a.finishSeq as number) && c.startSeq > (b.finishSeq as number));
      // Session path only: journal task ids are the adapter's board tasks.
      assert.equal(a.taskId, s.byCard.get("a"));
      assert.equal(b.taskId, s.byCard.get("b"));
      assert.equal(c.taskId, s.byCard.get("c"));
    } finally {
      s.board.close();
    }
  });

  void it("serializes overlapping or undeclared files in one layer", async () => {
    const plan: StackPlan = {
      goal: "Ship undeclared AB",
      cards: [fanoutCard({ id: "a" }), fanoutCard({ id: "b" })],
    };
    const s = setupFanout(plan);
    try {
      const refB = s.mapping.tasks.find((t) => t.cardId === "b");
      assert.ok(refB);
      assert.deepEqual(refB.serialDependsOn, ["a"]);
      assert.deepEqual(refB.dependsOn, []);

      const graph = graphOf(s);
      assert.deepEqual(graph.ready, [s.byCard.get("a")], "before the run only A is ready");

      const { executor, journal } = journalExecutor({
        files: filesByCard(s.mapping),
        taskIds: s.byCard,
        delayMs: 20,
      });
      const result = await runFanoutTeam(s.board, s.repo, s.teamId, "run-fanout2", executor, {
        maxParallel: 2,
      });

      assert.equal(result.merged, 2, JSON.stringify(result.tasks));
      const a = entryByCard(journal, "a");
      const b = entryByCard(journal, "b");
      assert.ok(
        b.startSeq > (a.finishSeq as number),
        "B must start only after A finished (undeclared files serialize)",
      );
      // Undeclared cards got deterministic files from the executor.
      assert.deepEqual(a.files, ["src/a.ts"]);
      assert.deepEqual(b.files, ["src/b.ts"]);
    } finally {
      s.board.close();
    }
  });

  void it("serializes unordered overlapping cards across layers", async () => {
    const plan: StackPlan = {
      goal: "Ship P A B",
      cards: [
        fanoutCard({ id: "p", files: ["src/p.ts"] }),
        fanoutCard({ id: "a", files: ["src/a.ts"] }),
        fanoutCard({ id: "b", dependsOn: ["p"], files: ["src/a.ts"] }),
      ],
    };
    const s = setupFanout(plan);
    try {
      const refB = s.mapping.tasks.find((t) => t.cardId === "b");
      assert.ok(refB);
      assert.deepEqual(refB.dependsOn, ["p"]);
      assert.deepEqual(refB.serialDependsOn, ["a"], "cross-layer serial edge B->A");

      const graph = graphOf(s);
      const taskA = s.byCard.get("a") as string;
      const taskB = s.byCard.get("b") as string;
      assert.ok(
        graph.edges.some((e) => e.from === taskA && e.to === taskB),
        "graph must show the B->A serial dependency",
      );
      assert.ok(graph.ready.includes(taskA));
      assert.ok(!graph.ready.includes(taskB), "B is not ready before A is done");

      const { executor, journal } = journalExecutor({
        files: filesByCard(s.mapping),
        taskIds: s.byCard,
        delayMs: 20,
      });
      const result = await runFanoutTeam(s.board, s.repo, s.teamId, "run-fanout3", executor, {
        maxParallel: 2,
      });

      assert.equal(result.merged, 3, JSON.stringify(result.tasks));
      const a = entryByCard(journal, "a");
      const b = entryByCard(journal, "b");
      assert.ok(
        b.startSeq > (a.finishSeq as number),
        "B must not start before A completes (serial edge B->A)",
      );
    } finally {
      s.board.close();
    }
  });

  void it("keeps merge serialized and runs the per-card post-merge gate", async () => {
    const s = setupFanout(standardPlan());
    const gateLog = `${s.repo}.gate.log`;
    process.env.DEUS_GATE_LOG = gateLog;
    try {
      const baseline = fanoutGit(s.repo, "rev-parse", "HEAD");
      const progress: string[] = [];
      const { executor, journal } = journalExecutor({
        files: filesByCard(s.mapping),
        taskIds: s.byCard,
      });
      const result = await runFanoutTeam(s.board, s.repo, s.teamId, "run-fanout4", executor, {
        maxParallel: 2,
        checks: [
          {
            name: "gate-head",
            command: 'printf "%s\\n" "$(git rev-parse HEAD)" >> "$DEUS_GATE_LOG" && test -f readme.md',
          },
        ],
        onProgress: (line) => progress.push(line),
      });

      assert.equal(result.merged, 3, JSON.stringify(result.tasks));
      assert.equal(teamExitCode(result), 0);
      assert.equal(result.finalGate?.status, "passed");
      const finalGateFile = path.join(s.repo, finalGateReportPath("run-fanout4"));
      assert.ok(fs.existsSync(finalGateFile), "final-gate.json must be written");
      const report = JSON.parse(fs.readFileSync(finalGateFile, "utf-8")) as {
        status: string;
        mergedCards: { id: string }[];
      };
      assert.equal(report.status, "passed");
      assert.equal(report.mergedCards.length, 3);

      // Merge commits: exactly one --no-ff (2 parents) per merged card.
      const merges = fanoutGit(s.repo, "log", "--merges", "--format=%H", `${baseline}..HEAD`)
        .split("\n")
        .filter(Boolean)
        .reverse();
      assert.equal(merges.length, result.merged);
      for (const merge of merges) {
        const parents = fanoutGit(s.repo, "rev-list", "--parents", "-n", "1", merge).split(/\s+/);
        assert.equal(parents.length, 3, `merge ${merge} must have two parents (--no-ff)`);
      }
      // Chain: each merge is ancestor of the next; first-parent line is monotone.
      for (let i = 0; i + 1 < merges.length; i += 1) {
        assert.ok(gitOk(s.repo, "merge-base", "--is-ancestor", merges[i], merges[i + 1]));
      }
      const firstParent = fanoutGit(s.repo, "rev-list", "--first-parent", `${baseline}..HEAD`)
        .split("\n")
        .filter(Boolean)
        .reverse();
      assert.deepEqual(firstParent, merges);

      // Gate log: the post-merge gate of M_i saw HEAD == M_i before the next
      // merge existed; the filtered sequence is the merge chain (final gate
      // repeats the last merge HEAD).
      // result.tasks[].commit is a short sha; merge commits above are full.
      const commitToTask = new Map(
        merges.map((m) => {
          const task = result.tasks.find((t) => t.commit !== undefined && m.startsWith(t.commit));
          assert.ok(task, `merge ${m} must map to a result task`);
          return [m, task.boardTaskId] as const;
        }),
      );
      assert.equal(commitToTask.size, 3);
      const gateHeads = fs.readFileSync(gateLog, "utf-8").split("\n").filter(Boolean);
      const mergeGateHeads = gateHeads.filter((h) => merges.includes(h));
      // Monotone in the merge chain: a later merge's HEAD never appears in the
      // gate log before an earlier merge's gate has run (consecutive repeats
      // are the next round's baseline / the final gate re-seeing that HEAD).
      const mergeIndex = merges.map((m, i) => [m, i] as const);
      const indexOf = new Map(mergeIndex);
      const seen = mergeGateHeads.map((h) => indexOf.get(h) as number);
      for (let i = 0; i + 1 < seen.length; i += 1) {
        assert.ok(seen[i] <= seen[i + 1], `gate log must be monotone in merges: ${mergeGateHeads.join(",")}`);
      }
      assert.deepEqual([...new Set(mergeGateHeads)], merges);
      // Progress/journalling agrees: merged lines appear in merge-chain order.
      const mergedProgress = progress
        .filter((line) => line.endsWith(": merged"))
        .map((line) => /task (\S+): merged/.exec(line)?.[1]);
      assert.ok(mergedProgress.every((id) => id !== undefined));
      assert.deepEqual(
        mergedProgress,
        merges.map((m) => commitToTask.get(m)),
      );
      assert.equal(journal.length, 3);
    } finally {
      delete process.env.DEUS_GATE_LOG;
      s.board.close();
    }
  });

  void it("isolates one failing card", async () => {
    const s = setupFanout(standardPlan());
    try {
      const { executor, journal } = journalExecutor({
        files: filesByCard(s.mapping),
        taskIds: s.byCard,
        extraFiles: new Map([["b", ["broken.txt"]]]),
      });
      const result = await runFanoutTeam(s.board, s.repo, s.teamId, "run-fanout5", executor, {
        maxParallel: 2,
        checks: [
          { name: "readme", command: "test -f readme.md" },
          { name: "clean", command: "test ! -f broken.txt" },
        ],
      });

      assert.equal(result.merged, 1, JSON.stringify(result.tasks));
      assert.equal(teamExitCode(result), 2);
      const taskA = s.byCard.get("a") as string;
      const taskB = s.byCard.get("b") as string;
      const taskC = s.byCard.get("c") as string;
      // A merged and is done; B stayed for review/blocked; C never started.
      assert.equal(s.board.getTask(taskA)?.status, "done");
      assert.ok(["review", "blocked"].includes(s.board.getTask(taskB)?.status ?? ""));
      assert.notEqual(s.board.getTask(taskC)?.status, "done");
      assert.ok(!journal.some((e) => e.cardId === "c"), "dependent C must not start");
      // Neighbour not rolled back: A's file is on the main tree.
      assert.equal(fs.readFileSync(path.join(s.repo, "src/a.ts"), "utf-8"), "a: src/a.ts\n");
      assert.equal(fs.existsSync(path.join(s.repo, "broken.txt")), false);
      assert.equal(fs.existsSync(path.join(s.repo, "src/b.ts")), false);

      // team.json contains both A and B outcomes.
      const record = loadTeamRun(s.repo, "run-fanout5");
      assert.ok(record);
      const recordIds = record.tasks.map((t) => t.boardTaskId);
      assert.ok(recordIds.includes(taskA) && recordIds.includes(taskB));
      const rawRecord = JSON.parse(fs.readFileSync(teamRecordFile(s.repo, "run-fanout5"), "utf-8"));
      assert.ok(Array.isArray(rawRecord.tasks) && rawRecord.tasks.length >= 2);
    } finally {
      s.board.close();
    }
  });

  void it("keeps C18 final gate semantics on aggregate failure", async () => {
    const s = setupFanout(standardPlan());
    try {
      let externalHead = "";
      let broke = false;
      const onMergedOnce = (line: string) => {
        if (!broke && line.endsWith(": merged")) {
          broke = true;
          fanoutGit(s.repo, "rm", "-q", "readme.md");
          fanoutGit(s.repo, "commit", "-qm", "external break");
          externalHead = fanoutGit(s.repo, "rev-parse", "HEAD");
        }
      };
      const { executor } = journalExecutor({
        files: filesByCard(s.mapping),
        taskIds: s.byCard,
      });
      const result = await runFanoutTeam(s.board, s.repo, s.teamId, "run-fanout6", executor, {
        maxParallel: 2,
        checks: FANOUT_OK_CHECKS,
        onProgress: onMergedOnce,
      });

      assert.ok(broke, "external break must land after the first merge");
      assert.ok(result.merged >= 1, JSON.stringify(result.tasks));
      assert.equal(result.finalGate?.status, "failed");
      assert.equal(teamExitCode(result), 1);
      const finalGateFile = path.join(s.repo, finalGateReportPath("run-fanout6"));
      assert.ok(fs.existsSync(finalGateFile), "final-gate.json must be written");
      // The final gate does not roll back merges: HEAD stays at the post-break head.
      assert.equal(fanoutGit(s.repo, "rev-parse", "HEAD"), externalHead);
      assert.equal(result.finalGate?.status === "failed" ? result.finalGate.head : "", externalHead);
    } finally {
      s.board.close();
    }
  });

  void it("creates no stack runs and no verify steps", async () => {
    const s = setupFanout(standardPlan());
    try {
      const { executor } = journalExecutor({
        files: filesByCard(s.mapping),
        taskIds: s.byCard,
      });
      const result = await runFanoutTeam(s.board, s.repo, s.teamId, "run-fanout7", executor, {
        maxParallel: 2,
      });
      assert.equal(result.merged, 3, JSON.stringify(result.tasks));

      // All tasks are session flow; no stack sessions ran.
      const tasks = s.board.list({ teamId: s.teamId });
      assert.ok(tasks.every((t) => t.flow === "session"));
      assert.ok(result.tasks.every((t) => t.sessionID !== undefined));

      // No `.deus/runs/run-*/<task>/card.json` stack checkpoints anywhere.
      const runsDir = path.join(s.repo, ".deus", "runs");
      const found: string[] = [];
      const walk = (dir: string): void => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else found.push(path.relative(runsDir, full));
        }
      };
      walk(runsDir);
      assert.ok(found.length > 0, "run artifacts must exist (sanity)");
      assert.ok(
        !found.some((f) => f.endsWith(`${path.sep}card.json`) || f === "card.json"),
        `no card.json stack checkpoints allowed, found: ${found.join(",")}`,
      );
      // Only run-level files (<runId>/<file>), no per-task stack directories.
      assert.ok(
        found.every((f) => f.split(path.sep).length === 2),
        `only run-level files under .deus/runs, found: ${found.join(",")}`,
      );
    } finally {
      s.board.close();
    }
  });
});
