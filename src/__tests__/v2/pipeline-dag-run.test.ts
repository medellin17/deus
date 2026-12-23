import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  loadRunState,
  runDirFor,
  runPipeline,
  type PipelineProgress,
  type RunPipelineOptions,
} from "../../v2/pipeline.ts";
import { printHumanResult } from "../../v2/cli.ts";
import { loadMissionContract } from "../../v2/mission.ts";
import type {
  Executor,
  ExecutorInput,
  PlanNode,
  StepExecution,
} from "../../v2/types.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-v2-dag-test-"));
  tempDirs.push(dir);
  return dir;
}

function gitRepo(): string {
  const dir = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "deus-test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "deus@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "base.txt"), "1\n", "utf-8");
  fs.mkdirSync(path.join(dir, ".deus"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".deus", ".gitignore"), "*\n", "utf-8");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function ok(input: ExecutorInput, text: string, cost = 0.001): StepExecution {
  return {
    stepId: input.step.id,
    agent: input.step.agent,
    sessionID: `ses-${input.step.id}`,
    status: "succeeded",
    text,
    transcript: text,
    cost,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    durationMs: 10,
    permissionDecisions: [],
  };
}

function failed(input: ExecutorInput, error: string): StepExecution {
  return {
    ...ok(input, ""),
    status: "failed",
    error,
    cost: 0,
  };
}

/** FakeExecutor с подсчётом одновременных вызовов (для волн и change-соло). */
class TrackingExecutor implements Executor {
  readonly calls: string[] = [];
  readonly prompts: string[] = [];
  readonly inputs: ExecutorInput[] = [];
  /** Активность пула в момент старта каждого вызова. */
  readonly concurrency: number[] = [];
  maxConcurrent = 0;
  private active = 0;
  private readonly behavior: (
    input: ExecutorInput,
    call: number,
  ) => StepExecution | Promise<StepExecution>;

  constructor(
    behavior: (input: ExecutorInput, call: number) => StepExecution | Promise<StepExecution>,
  ) {
    this.behavior = behavior;
  }

  async run(input: ExecutorInput): Promise<StepExecution> {
    const call = this.calls.length + 1;
    this.active += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.active);
    this.concurrency.push(this.active);
    this.calls.push(input.step.id);
    this.prompts.push(input.prompt);
    this.inputs.push(input);
    try {
      return await this.behavior(input, call);
    } finally {
      this.active -= 1;
    }
  }
}

function dagOptions(
  nodes: PlanNode[],
  executor: Executor,
  overrides: Partial<RunPipelineOptions> = {},
): RunPipelineOptions {
  const dir = gitRepo();
  return {
    steps: [],
    pipeline: "test",
    task: "fix the bug",
    runId: "run-test",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    model: "opencode-go/deepseek-v4.1-flash#max",
    timeoutMs: 1000,
    executor,
    dag: { goal: "dag goal", nodes },
    ...overrides,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolveValue) => {
    resolve = resolveValue;
  });
  return { promise, resolve };
}

const ROOTS_ABCD: PlanNode[] = [
  { id: "a", agent: "a", mode: "analyze", task: "A", dependsOn: [] },
  { id: "b", agent: "b", mode: "analyze", task: "B", dependsOn: ["a"] },
  { id: "c", agent: "c", mode: "analyze", task: "C", dependsOn: ["b"] },
  { id: "d", agent: "d", mode: "analyze", task: "D", dependsOn: [] },
];

function missionObj(assumptions: unknown[] = []): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "m1",
    title: "Mission title",
    goal: "Goal",
    non_goals: [],
    invariants: ["invariant one"],
    acceptance: [{ id: "A1", check: "npm test", evidence: "exit 0" }],
    assumptions,
    budgets: { max_cost_usd: 1, max_hours: 1, max_attempts_per_task: 1, max_tasks: 1, max_waves: 1 },
    decision_rights: { human: ["goal"], agent: ["implementation"] },
    deviation_policy: { D1: "continue_and_log", D2: "continue_and_log_and_recheck", D3: "checkpoint", D4: "stop" },
    checkpoints: ["before_first_change"],
    protected_surfaces: [".git"],
    workspace: { allow: ["src/**"] },
  };
}

function setupMission(dir: string, assumptions: unknown[]) {
  const missionDir = path.join(dir, ".deus", "missions", "m1");
  fs.mkdirSync(missionDir, { recursive: true });
  const filePath = path.join(missionDir, "mission.json");
  const approvalPath = path.join(missionDir, "mission.approval.json");
  fs.writeFileSync(filePath, `${JSON.stringify(missionObj(assumptions), null, 2)}\n`, "utf-8");
  const loaded = loadMissionContract(filePath);
  const option: NonNullable<RunPipelineOptions["mission"]> = {
    contract: loaded.contract,
    hash: loaded.hash,
    filePath,
    approvalPath,
    approve: true,
  };
  return { option };
}

void describe("runPipeline DAG branch", () => {
  void it("runs analyze branches in parallel waves and synthesizes parents", async () => {
    const nodes: PlanNode[] = [
      { id: "recon-a", agent: "a", mode: "analyze", task: "A {task}", dependsOn: [] },
      { id: "recon-b", agent: "b", mode: "analyze", task: "B", dependsOn: [] },
      { id: "recon-c", agent: "c", mode: "analyze", task: "C", dependsOn: [] },
      { id: "recon-d", agent: "d", mode: "analyze", task: "D", dependsOn: [] },
      {
        id: "synth",
        agent: "s",
        mode: "analyze",
        task: "S\n{prev}",
        dependsOn: ["recon-a", "recon-b"],
        join: "synthesize",
      },
    ];
    // Барьер: три корня должны быть в полёте одновременно, четвёртый ждёт.
    const gate = deferred();
    let arrived = 0;
    const executor = new TrackingExecutor(async (input) => {
      if (
        input.step.id === "recon-a" ||
        input.step.id === "recon-b" ||
        input.step.id === "recon-c"
      ) {
        arrived += 1;
        if (arrived === 3) gate.resolve();
        await gate.promise;
      }
      return ok(input, `out-${input.step.id}`);
    });
    const options = dagOptions(nodes, executor);

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(executor.maxConcurrent, 3);
    assert.deepEqual(executor.calls, [
      "recon-a",
      "recon-b",
      "recon-c",
      "recon-d",
      "synth",
    ]);
    assert.deepEqual(
      executor.calls.filter((id) => id === "synth"),
      ["synth"],
    );

    const synthPrompt = executor.prompts[executor.calls.indexOf("synth")];
    assert.ok(synthPrompt.includes("## recon-a"), synthPrompt);
    assert.ok(synthPrompt.includes("## recon-b"), synthPrompt);
    assert.ok(synthPrompt.indexOf("out-recon-a") < synthPrompt.indexOf("out-recon-b"));

    const runDir = runDirFor(options.projectDir, options.runId);
    for (const node of nodes) {
      assert.ok(fs.existsSync(path.join(runDir, `step-${node.id}.md`)), node.id);
    }
    assert.ok(!fs.existsSync(path.join(runDir, "step-00-recon-a.md")));

    const runMd = fs.readFileSync(path.join(runDir, "run.md"), "utf-8");
    for (const node of nodes) assert.ok(runMd.includes(node.id), node.id);
    assert.match(runMd, /\| synth \| succeeded \|/);

    const persisted = loadRunState(options.projectDir, options.runId);
    assert.equal(persisted.dag?.parallel, 3);
    assert.equal(persisted.dag?.nodes.length, 5);
    // Каждый вызов получает таймаут прогона: per-node таймаутов в DAG нет.
    assert.ok(
      executor.inputs.every((input) => input.timeoutMs === options.timeoutMs),
      `every node call must carry the run timeoutMs (${options.timeoutMs})`,
    );
    assert.deepEqual(
      Object.keys(persisted.nodeStatus ?? {}).sort(),
      ["recon-a", "recon-b", "recon-c", "recon-d", "synth"],
    );
    assert.equal(result.state.nodeStatus?.synth, "succeeded");

    const planJson = JSON.parse(
      fs.readFileSync(path.join(runDir, "plan.json"), "utf-8"),
    ) as { goal: string; nodes: PlanNode[] };
    assert.equal(planJson.goal, "dag goal");
    assert.equal(planJson.nodes.length, 5);
  });

  void it("builds a concat join in code without a session", async () => {
    const nodes: PlanNode[] = [
      { id: "a", agent: "a", mode: "analyze", task: "A", dependsOn: [] },
      { id: "b", agent: "b", mode: "analyze", task: "B", dependsOn: [] },
      { id: "join", mode: "analyze", dependsOn: ["a", "b"], join: "concat" },
    ];
    const executor = new TrackingExecutor((input) => ok(input, `out-${input.step.id}`, 0.01));
    const options = dagOptions(nodes, executor);

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(executor.calls, ["a", "b"]);
    const join = result.state.steps.find((step) => step?.stepId === "join");
    assert.ok(join);
    assert.equal(join.agent, "join");
    assert.equal(join.sessionID, "");
    assert.equal(join.status, "succeeded");
    assert.equal(join.cost, 0);
    assert.equal(join.costKnown, true);
    assert.ok(join.text.includes("## a"));
    assert.ok(join.text.includes("## b"));
    assert.ok(join.text.indexOf("out-a") < join.text.indexOf("out-b"));
    assert.ok(Math.abs((result.state.cost ?? 0) - 0.02) < 1e-9);
    assert.equal(result.state.nodeStatus?.join, "succeeded");

    const artifact = fs.readFileSync(
      path.join(runDirFor(options.projectDir, options.runId), "step-join.md"),
      "utf-8",
    );
    assert.ok(artifact.includes("## a"));
    assert.ok(artifact.includes("out-b"));
  });

  void it("runs a ready change node alone while an analyze waits", async () => {
    const nodes: PlanNode[] = [
      { id: "scan", agent: "s", mode: "analyze", task: "scan", dependsOn: [] },
      { id: "fix", agent: "f", mode: "change", task: "fix", dependsOn: [] },
      { id: "verify", agent: "v", mode: "analyze", task: "verify", dependsOn: ["fix"] },
    ];
    const executor = new TrackingExecutor((input) => {
      if (input.step.id === "fix") {
        fs.writeFileSync(path.join(input.workDir, "fix.txt"), "1", "utf-8");
      }
      return ok(input, `out-${input.step.id}`);
    });
    const options = dagOptions(nodes, executor);

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    // Change-узел стартует первым и один: рядом с ним analyze не идёт.
    assert.equal(executor.calls[0], "fix");
    assert.equal(executor.concurrency[0], 1);
    assert.ok(executor.calls.indexOf("verify") > executor.calls.indexOf("fix"));
    assert.equal(result.state.nodeStatus?.fix, "succeeded");
  });

  void it("runs two change nodes strictly sequentially", async () => {
    const nodes: PlanNode[] = [
      { id: "fix1", agent: "f", mode: "change", task: "fix1", dependsOn: [] },
      { id: "fix2", agent: "f", mode: "change", task: "fix2", dependsOn: ["fix1"] },
      { id: "verify", agent: "v", mode: "analyze", task: "verify", dependsOn: ["fix2"] },
    ];
    const executor = new TrackingExecutor((input) => {
      fs.writeFileSync(path.join(input.workDir, `${input.step.id}.txt`), "1", "utf-8");
      return ok(input, `out-${input.step.id}`);
    });
    const options = dagOptions(nodes, executor);

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(executor.maxConcurrent, 1);
    assert.deepEqual(executor.calls, ["fix1", "fix2", "verify"]);
    assert.equal(result.state.steps.find((step) => step?.stepId === "fix2")?.gate, undefined);
  });

  void it("retries a change node behind a failing gate", async () => {
    const nodes: PlanNode[] = [
      { id: "fix", agent: "f", mode: "change", task: "fix", dependsOn: [] },
      { id: "verify", agent: "v", mode: "analyze", task: "verify", dependsOn: ["fix"] },
    ];
    const executor = new TrackingExecutor((input, call) => {
      fs.writeFileSync(path.join(input.workDir, `${input.step.id}-${call}.txt`), "1", "utf-8");
      if (input.step.id === "fix" && call === 2) {
        fs.writeFileSync(path.join(input.workDir, "ok"), "1", "utf-8");
      }
      return ok(input, `out-${input.step.id}`);
    });
    const options = dagOptions(nodes, executor, {
      baseline: false,
      checks: [{ name: "check", command: "test -f ok" }],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(executor.calls, ["fix", "fix", "verify"]);
    const fix = result.state.steps.find((step) => step?.stepId === "fix");
    assert.equal(fix?.attempt, 2);
    assert.equal(fix?.gate?.status, "passed");
    assert.match(executor.prompts[1], /Проверка не прошла/);

    const runDir = runDirFor(options.projectDir, options.runId);
    assert.ok(fs.existsSync(path.join(runDir, "step-fix-attempt-1.md")));
    assert.ok(fs.existsSync(path.join(runDir, "step-fix.md")));
  });

  void it("blocks descendants of a failed node and finishes the independent branch", async () => {
    const executor = new TrackingExecutor((input) =>
      input.step.id === "b" ? failed(input, "boom") : ok(input, `out-${input.step.id}`),
    );
    const options = dagOptions(ROOTS_ABCD, executor);

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /failed: b/);
    assert.match(result.state.error ?? "", /blocked: c/);
    // Blocked-потомок не получает сессию и артефакт; независимая ветка доиграна.
    assert.deepEqual(executor.calls, ["a", "d", "b"]);
    assert.equal(result.state.nodeStatus?.a, "succeeded");
    assert.equal(result.state.nodeStatus?.d, "succeeded");
    assert.equal(result.state.nodeStatus?.b, "failed");
    assert.equal(result.state.nodeStatus?.c, "blocked");
    assert.ok(
      !fs.existsSync(path.join(runDirFor(options.projectDir, options.runId), "step-c.md")),
    );

    // Resume-путь: JSON превращает невыполненные слоты в null, и сводка
    // обязана напечатать error, а не упасть на step.gate.
    const persisted = loadRunState(options.projectDir, options.runId);
    const lines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      printHumanResult({
        runDir: runDirFor(options.projectDir, options.runId),
        state: persisted,
      });
    } finally {
      console.error = originalError;
    }
    assert.match(lines.join("\n"), /error:/);
  });

  void it("resumes by node id: skips succeeded, repeats failed, unblocks after parent", async () => {
    const firstExecutor = new TrackingExecutor((input) =>
      input.step.id === "b" ? failed(input, "boom") : ok(input, `out-${input.step.id}`),
    );
    const firstOptions = dagOptions(ROOTS_ABCD, firstExecutor);
    const first = await runPipeline(firstOptions);
    assert.equal(first.state.status, "failed");

    const events: PipelineProgress[] = [];
    const secondExecutor = new TrackingExecutor((input) => ok(input, `retry-${input.step.id}`));
    const second = await runPipeline({
      ...firstOptions,
      executor: secondExecutor,
      resume: loadRunState(firstOptions.projectDir, firstOptions.runId),
      onProgress: (event) => events.push(event),
    });

    assert.equal(second.state.status, "succeeded");
    // Succeeded-узлы не вызываются; failed повторяется; blocked снимается
    // после успеха родителя и исполняется.
    assert.deepEqual(secondExecutor.calls, ["b", "c"]);
    assert.equal(second.state.steps.find((step) => step?.stepId === "a")?.text, "out-a");
    assert.equal(second.state.steps.find((step) => step?.stepId === "d")?.text, "out-d");
    assert.deepEqual(
      Object.keys(second.state.nodeStatus ?? {}).sort(),
      ["a", "b", "c", "d"],
    );
    for (const id of ["a", "b", "c", "d"]) {
      assert.equal(second.state.nodeStatus?.[id], "succeeded");
    }
    const skipped = events.flatMap((event) =>
      event.type === "step-skip" ? [event.step.id] : [],
    );
    assert.deepEqual(skipped.sort(), ["a", "d"]);
  });

  void it("marks in-flight nodes interrupted on abort and repeats them on resume", async () => {
    const nodes: PlanNode[] = [
      { id: "fast", agent: "a", mode: "analyze", task: "F", dependsOn: [] },
      { id: "slow", agent: "b", mode: "analyze", task: "S", dependsOn: [] },
    ];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30);
    try {
      const firstExecutor = new TrackingExecutor(async (input) => {
        if (input.step.id === "slow") {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return ok(input, `out-${input.step.id}`);
      });
      const firstOptions = dagOptions(nodes, firstExecutor, { signal: controller.signal });
      const first = await runPipeline(firstOptions);

      assert.equal(first.state.status, "interrupted");
      assert.equal(first.state.error, "run interrupted");
      assert.equal(first.state.nodeStatus?.fast, "succeeded");
      assert.equal(first.state.nodeStatus?.slow, "interrupted");

      const secondExecutor = new TrackingExecutor((input) => ok(input, `retry-${input.step.id}`));
      const second = await runPipeline({
        ...firstOptions,
        signal: undefined,
        executor: secondExecutor,
        resume: loadRunState(firstOptions.projectDir, firstOptions.runId),
      });

      assert.equal(second.state.status, "succeeded");
      assert.deepEqual(secondExecutor.calls, ["slow"]);
      assert.equal(second.state.nodeStatus?.slow, "succeeded");
      assert.equal(second.state.nodeStatus?.fast, "succeeded");
    } finally {
      clearTimeout(timer);
    }
  });

  void it("enforces max cost between waves and keeps per-node cost", async () => {
    const nodes: PlanNode[] = [
      { id: "a", agent: "a", mode: "analyze", task: "A", dependsOn: [] },
      { id: "b", agent: "b", mode: "analyze", task: "B", dependsOn: [] },
      { id: "c", agent: "c", mode: "analyze", task: "C", dependsOn: ["a"] },
    ];
    const executor = new TrackingExecutor((input) => ok(input, `out-${input.step.id}`, 0.5));
    const options = dagOptions(nodes, executor, { maxCost: 0.6 });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost cap reached after wave/);
    // Волна 1 отработала целиком, следующая волна не стартовала.
    assert.deepEqual(executor.calls, ["a", "b"]);
    assert.ok(Math.abs((result.state.cost ?? 0) - 1) < 1e-9);
    assert.equal(result.state.steps.find((step) => step?.stepId === "a")?.cost, 0.5);
    const persisted = loadRunState(options.projectDir, options.runId);
    assert.equal(persisted.steps.find((step) => step?.stepId === "a")?.cost, 0.5);
  });

  void it("reports unknown cost and refuses it under a cap", async () => {
    const nodes: PlanNode[] = [
      { id: "a", agent: "a", mode: "analyze", task: "A", dependsOn: [] },
    ];
    const unknownCost = (input: ExecutorInput): StepExecution => ({
      ...ok(input, "done"),
      cost: undefined,
      costKnown: false,
    });

    const options = dagOptions(nodes, new TrackingExecutor(unknownCost));
    const plain = await runPipeline(options);

    assert.equal(plain.state.status, "succeeded");
    assert.equal(plain.state.costKnown, false);
    const runMd = fs.readFileSync(
      path.join(runDirFor(options.projectDir, options.runId), "run.md"),
      "utf-8",
    );
    assert.match(runMd, /Cost: unknown/);
    assert.match(runMd, /\| a \| succeeded \| unknown \| `step-a\.md` \|/);

    const capped = await runPipeline(
      dagOptions(nodes, new TrackingExecutor(unknownCost), { maxCost: 0.1 }),
    );
    assert.equal(capped.state.status, "failed");
    assert.match(capped.state.error ?? "", /cost is unknown/);
  });

  void it("aborts as interrupted even when max cost is reached", async () => {
    const nodes: PlanNode[] = [
      { id: "slow", agent: "a", mode: "analyze", task: "A", dependsOn: [] },
    ];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20);
    const executor = new TrackingExecutor(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return ok(input, "done", 0.2);
    });
    const options = dagOptions(nodes, executor, { maxCost: 0.1, signal: controller.signal });

    try {
      const result = await runPipeline(options);

      assert.equal(result.state.status, "interrupted");
      assert.equal(result.state.error, "run interrupted");
      assert.equal(result.state.nodeStatus?.slow, "interrupted");
    } finally {
      clearTimeout(timer);
    }
  });

  void it("keeps a finished run successful when cost equals the cap", async () => {
    const nodes: PlanNode[] = [
      { id: "a", agent: "a", mode: "analyze", task: "A", dependsOn: [] },
    ];
    const executor = new TrackingExecutor((input) => ok(input, "done", 0.5));
    const options = dagOptions(nodes, executor, { maxCost: 0.5 });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.cost, 0.5);
  });

  void it("stops before the next wave when cost equals the cap", async () => {
    const nodes: PlanNode[] = [
      { id: "a", agent: "a", mode: "analyze", task: "A", dependsOn: [] },
      { id: "b", agent: "b", mode: "analyze", task: "B", dependsOn: ["a"] },
    ];
    const executor = new TrackingExecutor((input) => ok(input, "done", 0.5));
    const options = dagOptions(nodes, executor, { maxCost: 0.5 });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost cap reached after wave/);
    assert.deepEqual(executor.calls, ["a"]);
  });

  void it("waits on the mission gate before a DAG change node after analyze", async () => {
    const nodes: PlanNode[] = [
      { id: "recon", agent: "a", mode: "analyze", task: "look", dependsOn: [] },
      { id: "fix", agent: "f", mode: "change", task: "change code", dependsOn: ["recon"] },
      { id: "review", agent: "v", mode: "analyze", task: "review", dependsOn: ["fix"] },
    ];
    const executor = new TrackingExecutor((input) => {
      if (input.step.id === "fix") fs.writeFileSync(path.join(input.workDir, "changed.txt"), "1");
      return ok(input, `out-${input.step.id}`);
    });
    const base = dagOptions(nodes, executor);
    const mission = setupMission(base.projectDir, [
      { id: "S1", text: "t", status: "unverified", load_bearing: true, evidence: null },
    ]);
    const result = await runPipeline({ ...base, mission: mission.option });

    assert.equal(result.state.status, "waiting");
    assert.deepEqual(executor.calls, ["recon"]);
    assert.match(result.state.error ?? "", /S1/);
    assert.match(result.state.error ?? "", /before_first_change/);
    assert.equal(result.state.nodeStatus?.recon, "succeeded");
    assert.notEqual(result.state.nodeStatus?.fix, "succeeded");
    assert.equal(fs.existsSync(path.join(base.projectDir, "changed.txt")), false);
  });
});