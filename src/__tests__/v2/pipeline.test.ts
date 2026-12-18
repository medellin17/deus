import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { missionResumeCommand } from "../../v2/cli.ts";
import {
  loadMissionContract,
  readApprovalFile,
  writeApprovalFile,
} from "../../v2/mission.ts";
import {
  isRunCostKnown,
  loadRunState,
  runDirFor,
  runPipeline,
  writeRunSummary,
  type RunPipelineOptions,
} from "../../v2/pipeline.ts";
import type {
  Executor,
  ExecutorInput,
  GateResult,
  PipelineStepDef,
  RunState,
  StepExecution,
} from "../../v2/types.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-v2-test-"));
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

class FakeExecutor implements Executor {
  readonly prompts: string[] = [];
  readonly inputs: ExecutorInput[] = [];
  calls: string[] = [];
  private readonly behavior: (
    input: ExecutorInput,
    call: number,
  ) => StepExecution | Promise<StepExecution>;

  constructor(behavior: (input: ExecutorInput, call: number) => StepExecution | Promise<StepExecution>) {
    this.behavior = behavior;
  }

  async run(input: ExecutorInput): Promise<StepExecution> {
    this.calls.push(input.step.id);
    this.prompts.push(input.prompt);
    this.inputs.push(input);
    return this.behavior(input, this.calls.length);
  }
}

function baseOptions(
  steps: PipelineStepDef[],
  executor: Executor,
  overrides: Partial<RunPipelineOptions> = {},
): RunPipelineOptions {
  const dir = tempDir();
  return {
    steps,
    pipeline: "test",
    task: "fix the bug",
    runId: "run-test",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    model: "opencode-go/deepseek-v4.1-flash#max",
    timeoutMs: 1000,
    executor,
    ...overrides,
  };
}

void describe("runPipeline", () => {
  void it("runs steps in order and substitutes task/prev", async () => {
    const steps: PipelineStepDef[] = [
      { id: "one", agent: "a", task: "First: {task}" },
      { id: "two", agent: "b", task: "Second: {task}\nPrev:\n{prev}" },
    ];
    const executor = new FakeExecutor((input) => ({
      ...ok(input, `out-${input.step.id}`),
      model: "test/model#high",
    }));
    const options = baseOptions(steps, executor);

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(executor.calls, ["one", "two"]);
    assert.equal(executor.prompts[0], "First: fix the bug");
    assert.match(executor.prompts[1], /out-one/);

    const runDir = runDirFor(options.projectDir, options.runId);
    assert.ok(fs.existsSync(path.join(runDir, "run.json")));
    assert.ok(fs.existsSync(path.join(runDir, "run.md")));
    assert.ok(fs.existsSync(path.join(runDir, "step-00-one.md")));
    assert.ok(fs.existsSync(path.join(runDir, "step-01-two.md")));
    assert.match(
      fs.readFileSync(path.join(runDir, "step-00-one.md"), "utf-8"),
      /- Model: `test\/model#high`/,
    );
    assert.match(fs.readFileSync(path.join(runDir, "run.md"), "utf-8"), /test\/model#high/);

    const persisted = loadRunState(options.projectDir, options.runId);
    assert.equal(persisted.steps.length, 2);
    assert.equal(persisted.steps[1].text, "out-two");
  });

  void it("prints the session cwd only for a path workspace", async () => {
    const steps: PipelineStepDef[] = [
      { id: "scoped", agent: "a", task: "x" },
      { id: "plain", agent: "b", task: "y" },
    ];
    const executor = new FakeExecutor((input) => ({
      ...ok(input, `out-${input.step.id}`),
      cwd: input.step.id === "scoped" ? "/work/services/api" : undefined,
    }));
    const options = baseOptions(steps, executor);

    await runPipeline(options);

    const runDir = runDirFor(options.projectDir, options.runId);
    assert.match(
      fs.readFileSync(path.join(runDir, "step-00-scoped.md"), "utf-8"),
      /- Cwd: `\/work\/services\/api`/,
    );
    assert.doesNotMatch(
      fs.readFileSync(path.join(runDir, "step-01-plain.md"), "utf-8"),
      /- Cwd:/,
    );
  });

  void it("stops on failure and resumes without repeating succeeded steps", async () => {
    const steps: PipelineStepDef[] = [
      { id: "one", agent: "a", task: "First" },
      { id: "two", agent: "b", task: "Second" },
    ];

    const firstExecutor = new FakeExecutor((input) =>
      input.step.id === "two" ? failed(input, "boom") : ok(input, "out-one"),
    );
    const firstOptions = baseOptions(steps, firstExecutor);
    const first = await runPipeline(firstOptions);

    assert.equal(first.state.status, "failed");
    assert.equal(first.state.error, "boom");
    assert.deepEqual(firstExecutor.calls, ["one", "two"]);

    const resumeState = loadRunState(firstOptions.projectDir, firstOptions.runId);
    const secondExecutor = new FakeExecutor((input) =>
      ok(input, `retry-${input.step.id}`),
    );
    const second = await runPipeline({
      ...firstOptions,
      executor: secondExecutor,
      resume: resumeState,
    });

    assert.equal(second.state.status, "succeeded");
    assert.deepEqual(secondExecutor.calls, ["two"]);
    assert.equal(second.state.steps[0].text, "out-one");
    assert.equal(second.state.steps[1].text, "retry-two");
  });

  void it("persists an explicit model pin and renders it in the mission resume command", async () => {
    const steps: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First" }];
    const pin = "opencode-go/subq-savant-1.4-free#max";
    const options = baseOptions(steps, new FakeExecutor((input) => ok(input, "out")), {
      model: pin,
      modelExplicit: true,
    });

    const first = await runPipeline(options);

    assert.equal(first.state.status, "succeeded");
    assert.equal(first.state.modelExplicit, true);
    const persisted = loadRunState(options.projectDir, options.runId);
    assert.equal(persisted.modelExplicit, true);
    const command = missionResumeCommand({ ...persisted, status: "waiting" });
    assert.ok(command.includes(`--model '${pin}'`), command);

    // Resume without the flag keeps the stored pin.
    const { modelExplicit: _explicit, ...withoutFlag } = options;
    const kept = await runPipeline({
      ...withoutFlag,
      executor: new FakeExecutor((input) => ok(input, "again")),
      resume: { ...persisted, status: "waiting", steps: [] },
    });
    assert.equal(kept.state.model, pin);
    assert.equal(kept.state.modelExplicit, true);
    assert.ok(
      missionResumeCommand({ ...kept.state, status: "waiting" }).includes(
        `--model '${pin}'`,
      ),
    );

    // A legacy checkpoint without the field adopts it when the flag is passed.
    const legacy = { ...persisted };
    delete legacy.modelExplicit;
    const adopted = await runPipeline({
      ...options,
      model: "opencode-go/beam-contributor#max",
      executor: new FakeExecutor((input) => ok(input, "adopted")),
      resume: { ...legacy, status: "waiting", steps: [] },
    });
    assert.equal(adopted.state.model, "opencode-go/beam-contributor#max");
    assert.equal(adopted.state.modelExplicit, true);
  });

  void it("stops when the cost limit is exceeded", async () => {
    const steps: PipelineStepDef[] = [
      { id: "one", agent: "a", task: "First" },
      { id: "two", agent: "b", task: "Second" },
    ];
    const executor = new FakeExecutor((input) => ok(input, `out-${input.step.id}`, 0.5));
    const options = baseOptions(steps, executor, { maxCost: 0.1 });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost limit exceeded/);
    assert.deepEqual(executor.calls, ["one"]);
  });

  void it("rejects an unknown capped model before the executor", async () => {
    const executor = new FakeExecutor((input) => ok(input, "done"));
    await assert.rejects(
      runPipeline(baseOptions([{ id: "one", agent: "a", task: "First" }], executor, {
        model: "unknown/model",
        maxCost: 0.1,
      })),
      /cost is unknown for model unknown\/model/,
    );
    assert.deepEqual(executor.calls, []);
  });

  void it("starts no pipeline work for maxCost 0 even with a free model", async () => {
    const executor = new FakeExecutor((input) => ok(input, "done"));
    await assert.rejects(
      runPipeline(baseOptions([{ id: "one", agent: "a", task: "First" }], executor, {
        model: "opencode-go/hungerg-free",
        maxCost: 0,
      })),
      /--max-cost 0 starts no work/,
    );
    assert.deepEqual(executor.calls, []);
  });

  void it("allows exact cap equality for the current task but not the next one", async () => {
    const one = new FakeExecutor((input) => ok(input, "done", 0.5));
    const single = await runPipeline(
      baseOptions([{ id: "one", agent: "a", task: "First" }], one, { maxCost: 0.5 }),
    );
    assert.equal(single.state.status, "succeeded");

    const two = new FakeExecutor((input) => ok(input, "done", 0.5));
    const result = await runPipeline(
      baseOptions(
        [
          { id: "one", agent: "a", task: "First" },
          { id: "two", agent: "b", task: "Second" },
        ],
        two,
        { maxCost: 0.5 },
      ),
    );
    assert.equal(result.state.status, "failed");
    assert.deepEqual(two.calls, ["one"]);
    assert.match(result.state.error ?? "", /cost cap reached before step two/);
  });

  void it("fails an unknown current cost before gate and prints cost=unknown", async () => {
    const dir = tempDir();
    const executor = new FakeExecutor((input) => ({
      ...ok(input, "done"),
      cost: undefined,
      costKnown: false,
    }));
    const result = await runPipeline({
      ...baseOptions([{ id: "one", agent: "a", task: "First", gate: true }], executor, {
        projectDir: dir,
        workDir: dir,
        maxCost: 0.1,
      }),
      baseline: false,
      checks: [{ name: "marker", command: "touch gate-ran" }],
    });
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost is unknown/);
    assert.equal(fs.existsSync(path.join(dir, "gate-ran")), false);
    const runMd = fs.readFileSync(path.join(dir, ".deus", "runs", "run-test", "run.md"), "utf-8");
    const stepMd = fs.readFileSync(
      path.join(dir, ".deus", "runs", "run-test", "step-00-one.md"),
      "utf-8",
    );
    assert.match(runMd, /Cost: unknown/);
    assert.match(stepMd, /Cost: unknown/);
  });

  void it("keeps the cost of a failed attempt across resume", async () => {
    const steps: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First" }];
    const firstOptions = baseOptions(
      steps,
      new FakeExecutor((input) => ({ ...failed(input, "boom"), cost: 0.25 })),
    );

    const first = await runPipeline(firstOptions);
    assert.equal(first.state.status, "failed");
    assert.ok(Math.abs((first.state.cost ?? 0) - 0.25) < 1e-9);

    const second = await runPipeline({
      ...firstOptions,
      executor: new FakeExecutor((input) => ok(input, "done", 0.001)),
      resume: loadRunState(firstOptions.projectDir, firstOptions.runId),
    });

    assert.equal(second.state.status, "succeeded");
    assert.ok(Math.abs((second.state.cost ?? 0) - 0.251) < 1e-9);
  });

  void it("refuses a legacy unknown checkpoint with a cap before a new session", async () => {
    const steps: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First" }];
    const first = await runPipeline(
      baseOptions(steps, new FakeExecutor((input) => failed(input, "boom"))),
    );
    assert.equal(first.state.status, "failed");
    const file = path.join(first.runDir, "run.json");
    const legacy = JSON.parse(fs.readFileSync(file, "utf-8")) as RunState;
    delete legacy.costKnown;
    delete legacy.steps[0].costKnown;
    delete legacy.steps[0].priorCostKnown;
    fs.writeFileSync(file, JSON.stringify(legacy), "utf-8");

    const executor = new FakeExecutor((input) => ok(input, "done"));
    const result = await runPipeline({
      ...baseOptions(steps, executor),
      projectDir: first.state.projectDir,
      workDir: first.state.workDir,
      runId: first.state.runId,
      resume: loadRunState(first.state.projectDir, first.state.runId),
      maxCost: 0.1,
    });
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /checkpoint cost is unknown/);
    assert.deepEqual(executor.calls, []);
  });

  void it("persists an unknown failed attempt before a known retry and keeps aggregate unknown", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First", gate: true }];
    const executor = new FakeExecutor((input, call) => {
      if (call === 1) {
        return { ...ok(input, "first"), cost: undefined, costKnown: false };
      }
      const checkpoint = JSON.parse(
        fs.readFileSync(path.join(dir, ".deus", "runs", "run-test", "run.json"), "utf-8"),
      ) as RunState;
      assert.equal(checkpoint.steps[0].attempt, 1);
      assert.equal(checkpoint.steps[0].costKnown, false);
      assert.equal(checkpoint.costKnown, false);
      fs.writeFileSync(path.join(dir, "ok"), "1", "utf-8");
      return { ...ok(input, "second", 0.2), costKnown: true };
    });

    const result = await runPipeline({
      ...baseOptions(steps, executor, { projectDir: dir, workDir: dir }),
      checks: [{ name: "check", command: "test -f ok" }],
      baseline: false,
    });
    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.steps[0].attempt, 2);
    assert.equal(result.state.steps[0].costKnown, true);
    assert.equal(result.state.steps[0].priorCostKnown, false);
    assert.equal(result.state.costKnown, false);
    assert.ok(Math.abs((result.state.cost ?? 0) - 0.2) < 1e-9);
    assert.ok(
      fs.existsSync(path.join(dir, ".deus", "runs", "run-test", "step-00-one-attempt-1.md")),
    );
  });

  void it("does not double count the carried cost against maxCost", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [
      { id: "one", agent: "a", task: "First", gate: true },
    ];
    const firstOptions = baseOptions(
      steps,
      new FakeExecutor((input) => ({ ...failed(input, "boom"), cost: 0.5 })),
      { projectDir: dir, workDir: dir },
    );

    const first = await runPipeline(firstOptions);
    assert.equal(first.state.status, "failed");

    const secondExecutor = new FakeExecutor((input, call) => {
      if (call === 2) fs.writeFileSync(path.join(dir, "ok"), "1", "utf-8");
      return ok(input, `done-${call}`, 0.1);
    });

    const second = await runPipeline({
      ...firstOptions,
      executor: secondExecutor,
      checks: [{ name: "check", command: "test -f ok" }],
      maxCost: 0.75,
      resume: loadRunState(dir, "run-test"),
    });

    assert.equal(second.state.status, "succeeded", second.state.error ?? "");
    assert.ok(Math.abs((second.state.cost ?? 0) - 0.7) < 1e-9);
  });

  void it("fails a change step that produced no changes", async () => {
    const dir = gitRepo();
    const steps: PipelineStepDef[] = [
      { id: "impl", agent: "a", task: "Do", gate: true, requireChanges: true },
    ];
    const executor = new FakeExecutor((input) => ok(input, "done"));
    const options = baseOptions(steps, executor, { projectDir: dir, workDir: dir });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /no changes/);
  });

  void it("fails the second change step that produced no changes", async () => {
    const dir = gitRepo();
    const steps: PipelineStepDef[] = [
      { id: "a", agent: "x", task: "A", gate: true, requireChanges: true },
      { id: "b", agent: "x", task: "B", gate: true, requireChanges: true },
    ];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "a") {
        fs.writeFileSync(path.join(dir, "a.txt"), "1", "utf-8");
      }
      return ok(input, `out-${input.step.id}`);
    });
    const options = baseOptions(steps, executor, { projectDir: dir, workDir: dir });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /no changes/);
    assert.equal(result.state.steps[0].status, "succeeded");
  });

  void it("does not start work when the signal is already aborted", async () => {
    const steps: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First" }];
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const controller = new AbortController();
    controller.abort();

    const result = await runPipeline({
      ...baseOptions(steps, executor),
      signal: controller.signal,
    });

    assert.equal(result.state.status, "interrupted");
    assert.equal(result.state.error, "run interrupted");
    assert.deepEqual(executor.calls, []);
  });

  void it("does not save an aborted baseline as a red baseline", async () => {
    const steps: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First", gate: true }];
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      const result = await runPipeline({
        ...baseOptions(steps, executor),
        checks: [{ name: "slow", command: "sleep 5" }],
        signal: controller.signal,
      });
      assert.equal(result.state.status, "interrupted");
      assert.equal(result.state.baseline?.status, "skipped");
      assert.deepEqual(executor.calls, []);
    } finally {
      clearTimeout(timer);
    }
  });

  void it("stops a gated step when aborted during checks", async () => {
    const steps: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First", gate: true }];
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      const result = await runPipeline({
        ...baseOptions(steps, executor),
        baseline: false,
        checks: [{ name: "slow", command: "sleep 5" }],
        signal: controller.signal,
      });
      assert.equal(result.state.status, "interrupted");
      assert.equal(result.state.steps[0].error, "run interrupted");
      assert.equal(result.state.steps[0].gate?.aborted, true);
      assert.deepEqual(executor.calls, ["one"]);
    } finally {
      clearTimeout(timer);
    }
  });

  void it("retries a gated step and passes on the second attempt", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const executor = new FakeExecutor((input, call) => {
      if (call === 2) fs.writeFileSync(path.join(dir, "ok"), "1", "utf-8");
      return ok(input, `attempt-${call}`);
    });
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      baseline: false,
      checks: [{ name: "check", command: "test -f ok" }],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.steps[0].attempt, 2);
    assert.equal(result.state.steps[0].gate?.status, "passed");
    assert.deepEqual(executor.calls, ["impl", "impl"]);
    assert.match(executor.prompts[1], /Проверка не прошла/);
    assert.ok(Math.abs((result.state.cost ?? 0) - 0.002) < 1e-9);
    assert.ok(
      fs.existsSync(path.join(runDirFor(dir, "run-test"), "step-00-impl-attempt-1.md")),
    );
  });

  void it("fails a gated step when checks keep failing", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const executor = new FakeExecutor((input) => ok(input, "done"));
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      baseline: false,
      checks: [{ name: "check", command: "false" }],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /check "check" failed/);
    assert.equal(result.state.steps[0].gate?.status, "failed");
    assert.deepEqual(executor.calls, ["impl", "impl"]);
  });

  void it("reuses the gate output when resuming a failed step", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const checks = [{ name: "check", command: "test -f ok" }];
    const firstOptions = baseOptions(
      steps,
      new FakeExecutor((input) => ok(input, "first")),
      { projectDir: dir, workDir: dir, baseline: false, checks },
    );

    const first = await runPipeline(firstOptions);
    assert.equal(first.state.status, "failed");
    assert.equal(first.state.steps[0].gate?.status, "failed");

    const secondExecutor = new FakeExecutor((input) => {
      fs.writeFileSync(path.join(dir, "ok"), "1", "utf-8");
      return ok(input, "second");
    });
    const second = await runPipeline({
      ...firstOptions,
      executor: secondExecutor,
      resume: loadRunState(dir, "run-test"),
    });

    assert.equal(second.state.status, "succeeded");
    assert.match(secondExecutor.prompts[0], /Проверка не прошла/);
    assert.equal(second.state.steps[0].attempt, 1);
  });

  void it("does not fail a step for pre-existing check failures", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const executor = new FakeExecutor((input) => ok(input, "done"));
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      checks: [{ name: "check", command: "echo '✖ old'; exit 1" }],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.baseline?.status, "failed");
    assert.equal(result.state.steps[0].gate?.status, "passed");
    assert.match(
      result.state.steps[0].gate?.warnings?.join(" ") ?? "",
      /same failures/,
    );
    assert.deepEqual(executor.calls, ["impl"]);
  });

  void it("fails on a failure that is not in the baseline", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const executor = new FakeExecutor((input) => {
      fs.writeFileSync(path.join(dir, "new"), "1", "utf-8");
      return ok(input, "done");
    });
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      checks: [
        {
          name: "check",
          command: "if [ -f new ]; then echo '✖ new'; else echo '✖ old'; fi; exit 1",
        },
      ],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /new failures: new/);
    assert.equal(result.state.steps[0].gate?.status, "failed");
    assert.deepEqual(executor.calls, ["impl", "impl"]);
  });

  void it("does not stop at a red baseline check and catches a later regression", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const executor = new FakeExecutor((input) => {
      fs.writeFileSync(path.join(dir, "broken"), "1", "utf-8");
      return ok(input, "done");
    });
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      checks: [
        { name: "test", command: "echo '✖ old'; exit 1" },
        { name: "types", command: "if [ -f broken ]; then echo '✖ new'; exit 1; fi" },
      ],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /types: check was green before the run/);
  });

  void it("passes when a red baseline becomes green", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const executor = new FakeExecutor((input) => {
      fs.writeFileSync(path.join(dir, "fixed"), "1", "utf-8");
      return ok(input, "done");
    });
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      checks: [{ name: "check", command: "test -f fixed" }],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.baseline?.status, "failed");
    assert.equal(result.state.steps[0].gate?.status, "passed");
    assert.equal(result.state.steps[0].gate?.baselineStatus, "failed");
  });

  void it("ignores a stored baseline when comparison is disabled", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do", gate: true }];
    const now = new Date().toISOString();
    const failedStep: StepExecution = {
      stepId: "impl",
      agent: "a",
      sessionID: "ses-old",
      status: "failed",
      text: "",
      transcript: "",
      error: "previous failure",
      startedAt: now,
      endedAt: now,
      durationMs: 1,
      permissionDecisions: [],
    };
    const baseline: GateResult = {
      status: "failed",
      durationMs: 1,
      checks: [
        {
          name: "check",
          command: "echo '✖ old'; exit 1",
          status: "failed",
          exitCode: 1,
          durationMs: 1,
          output: "✖ old",
        },
      ],
    };
    const resume: RunState = {
      version: 1,
      runId: "run-test",
      projectDir: dir,
      workDir: dir,
      worktree: false,
      pipeline: "test",
      task: "fix the bug",
      model: "m",
      status: "failed",
      baseline,
      steps: [failedStep],
      createdAt: now,
      updatedAt: now,
    };
    const executor = new FakeExecutor((input) => ok(input, "done"));
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      baseline: false,
      resume,
      checks: [{ name: "check", command: "echo '✖ old'; exit 1" }],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.steps[0].gate?.status, "failed");
  });

  void it("does not run checks for steps without a gate", async () => {
    const dir = tempDir();
    const steps: PipelineStepDef[] = [{ id: "impl", agent: "a", task: "Do" }];
    const executor = new FakeExecutor((input) => ok(input, "done"));
    const options = baseOptions(steps, executor, {
      projectDir: dir,
      workDir: dir,
      checks: [{ name: "check", command: "false" }],
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.steps[0].gate, undefined);
    assert.deepEqual(executor.calls, ["impl"]);
  });

  void it("runs the planner and executes its plan", async () => {
    const dir = tempDir();
    const plan = {
      goal: "do it",
      steps: [
        { id: "work", agent: "build", mode: "change", task: "change code" },
        { id: "check", agent: "build", mode: "analyze", task: "review" },
      ],
    };
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "work") {
        fs.writeFileSync(path.join(dir, "changed.txt"), "1", "utf-8");
      }
      return input.step.id === "planner"
        ? ok(input, `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``)
        : ok(input, `out-${input.step.id}`);
    });
    const options = baseOptions([], executor, {
      projectDir: dir,
      workDir: dir,
      pipeline: "auto",
      planner: { agents: [{ name: "build" }, { name: "plan" }] },
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.plan?.length, 2);
    assert.equal(result.state.planner?.status, "succeeded");
    assert.deepEqual(executor.calls, ["planner", "work", "check"]);
    assert.ok(fs.existsSync(path.join(runDirFor(dir, "run-test"), "plan.json")));
    assert.ok(fs.existsSync(path.join(runDirFor(dir, "run-test"), "planner.md")));
  });

  void it("retries the planner when its output is invalid", async () => {
    const dir = tempDir();
    const plan = {
      goal: "do it",
      steps: [{ id: "check", agent: "build", mode: "analyze", task: "review" }],
    };
    const executor = new FakeExecutor((input, call) =>
      input.step.id === "planner" && call === 1
        ? ok(input, "not json")
        : ok(input, JSON.stringify(plan)),
    );
    const options = baseOptions([], executor, {
      projectDir: dir,
      workDir: dir,
      pipeline: "auto",
      planner: { agents: [{ name: "build" }] },
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(executor.calls, ["planner", "planner", "check"]);
    assert.match(executor.prompts[1], /не прошёл проверку/);
  });

  void it("fails when the planner never returns a valid plan", async () => {
    const dir = tempDir();
    const executor = new FakeExecutor((input) => ok(input, "still not json"));
    const options = baseOptions([], executor, {
      projectDir: dir,
      workDir: dir,
      pipeline: "auto",
      planner: { agents: [{ name: "build" }] },
    });

    const result = await runPipeline(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /planner failed after 2 attempt/);
    assert.deepEqual(executor.calls, ["planner", "planner"]);
  });

  void it("resumes a planned run from the stored plan", async () => {
    const dir = tempDir();
    const plan = {
      goal: "do it",
      steps: [
        { id: "one", agent: "build", mode: "change", task: "first" },
        { id: "two", agent: "build", mode: "analyze", task: "second" },
      ],
    };
    const firstExecutor = new FakeExecutor((input) =>
      input.step.id === "planner"
        ? ok(input, JSON.stringify(plan))
        : failed(input, "boom"),
    );
    const firstOptions = baseOptions([], firstExecutor, {
      projectDir: dir,
      workDir: dir,
      pipeline: "auto",
      planner: { agents: [{ name: "build" }] },
    });

    const first = await runPipeline(firstOptions);
    assert.equal(first.state.status, "failed");
    assert.equal(first.state.plan?.length, 2);

    const secondExecutor = new FakeExecutor((input) => {
      if (input.step.id === "one") {
        fs.writeFileSync(path.join(dir, "changed.txt"), "1", "utf-8");
      }
      return ok(input, `out-${input.step.id}`);
    });
    const second = await runPipeline({
      ...firstOptions,
      steps: [],
      planner: undefined,
      executor: secondExecutor,
      resume: loadRunState(dir, "run-test"),
    });

    assert.equal(second.state.status, "succeeded");
    assert.deepEqual(secondExecutor.calls, ["one", "two"]);
  });
});

void describe("mission gate in runPipeline", () => {
  const HOLD = "b".repeat(64);

  function missionObj(assumptions: unknown[] = [
    { id: "S2", text: "Node 20+", status: "verified", load_bearing: false, evidence: "package.json engines" },
  ]): Record<string, unknown> {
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

  function setupMission(dir: string, assumptions?: unknown[]) {
    const missionDir = path.join(dir, ".deus", "missions", "m1");
    fs.mkdirSync(missionDir, { recursive: true });
    const filePath = path.join(missionDir, "mission.json");
    const approvalPath = path.join(missionDir, "mission.approval.json");
    const write = (obj: Record<string, unknown>, indent = 2): void => {
      fs.writeFileSync(filePath, `${JSON.stringify(obj, null, indent)}\n`, "utf-8");
    };
    write(missionObj(assumptions));
    const loaded = () => loadMissionContract(filePath);
    const option = (approve: boolean, overrides: Partial<RunPipelineOptions["mission"] & object> = {}) => {
      const l = loaded();
      return { contract: l.contract, hash: l.hash, filePath, approvalPath, approve, ...overrides };
    };
    return { filePath, approvalPath, write, loaded, option };
  }

  function writeResume(
    dir: string,
    mission: unknown,
    extra: Partial<RunState> = {},
  ): RunState {
    const now = new Date().toISOString();
    const state = {
      version: 1,
      runId: "run-test",
      projectDir: dir,
      workDir: dir,
      worktree: false,
      pipeline: "test",
      task: "fix the bug",
      model: "opencode-go/deepseek-v4.1-flash#max",
      status: "waiting",
      steps: [],
      createdAt: now,
      updatedAt: now,
      ...(mission !== undefined ? { mission } : {}),
      ...extra,
    } as unknown as RunState;
    const runDir = runDirFor(dir, "run-test");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(state), "utf-8");
    return loadRunState(dir, "run-test");
  }

  const oneStep: PipelineStepDef[] = [{ id: "one", agent: "a", task: "First" }];

  void it("fresh run without approval: 0 executor calls, waiting, v0 binding saved, no approval file", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const result = await runPipeline(
      baseOptions(oneStep, executor, { projectDir: dir, workDir: dir, mission: m.option(false) }),
    );
    assert.equal(result.state.status, "waiting");
    assert.match(result.state.error ?? "", /unapproved/);
    assert.match(result.state.error ?? "", /--approve-mission/);
    assert.deepEqual(executor.calls, []);
    assert.equal(fs.existsSync(m.approvalPath), false);
    const persisted = loadRunState(dir, "run-test");
    assert.deepEqual(persisted.mission, {
      id: "m1", schemaVersion: 1, contractVersion: 0, hash: m.loaded().hash,
    });
  });

  void it("resume with approve: approval v1 + binding v1, planner called", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const plan = {
      goal: "do it",
      steps: [{ id: "check", agent: "build", mode: "analyze", task: "review" }],
    };
    const plannerOpts = {
      projectDir: dir, workDir: dir, pipeline: "auto",
      planner: { agents: [{ name: "build" }, { name: "plan" }] },
    };
    const firstExecutor = new FakeExecutor((input) => ok(input, "out"));
    const first = await runPipeline(
      baseOptions([], firstExecutor, { ...plannerOpts, mission: m.option(false) }),
    );
    assert.equal(first.state.status, "waiting");
    assert.deepEqual(firstExecutor.calls, []);

    const executor = new FakeExecutor((input) =>
      input.step.id === "planner"
        ? ok(input, JSON.stringify(plan))
        : ok(input, `out-${input.step.id}`),
    );
    const result = await runPipeline({
      ...baseOptions([], executor, { ...plannerOpts, mission: m.option(true) }),
      resume: loadRunState(dir, "run-test"),
    });
    assert.equal(result.state.status, "succeeded", result.state.error ?? "");
    assert.deepEqual(executor.calls, ["planner", "check"]);
    assert.equal(result.state.mission?.contractVersion, 1);
    assert.equal(result.state.mission?.hash, m.loaded().hash);
    const approval = readApprovalFile(m.approvalPath);
    assert.equal(approval?.contractVersion, 1);
    assert.equal(approval?.hash, m.loaded().hash);
  });

  void it("changed byte / reformatted body: without flag waiting/mismatch 0 calls; with flag v2 in approval and binding", async () => {
    for (const mutate of [
      (m: ReturnType<typeof setupMission>) => {
        const obj = missionObj();
        obj.title = "Mission title changed";
        m.write(obj);
      },
      (m: ReturnType<typeof setupMission>) => m.write(missionObj(), 4),
    ]) {
      const dir = tempDir();
      const m = setupMission(dir);
      const oldHash = m.loaded().hash;
      writeApprovalFile(m.approvalPath, { contractVersion: 1, hash: oldHash });
      mutate(m);
      const newHash = m.loaded().hash;
      assert.notEqual(newHash, oldHash);
      const binding = { id: "m1", schemaVersion: 1, contractVersion: 1, hash: oldHash };
      writeResume(dir, binding);

      const noFlagExecutor = new FakeExecutor((input) => ok(input, "out"));
      const noFlag = await runPipeline(
        baseOptions(oneStep, noFlagExecutor, {
          projectDir: dir, workDir: dir, mission: m.option(false),
          resume: loadRunState(dir, "run-test"),
        }),
      );
      assert.equal(noFlag.state.status, "waiting");
      assert.match(noFlag.state.error ?? "", /mismatch/);
      assert.deepEqual(noFlagExecutor.calls, []);
      assert.equal(readApprovalFile(m.approvalPath)?.contractVersion, 1);
      assert.equal(readApprovalFile(m.approvalPath)?.hash, oldHash);

      const flagExecutor = new FakeExecutor((input) => ok(input, "out"));
      const flagged = await runPipeline(
        baseOptions(oneStep, flagExecutor, {
          projectDir: dir, workDir: dir, mission: m.option(true),
          resume: loadRunState(dir, "run-test"),
        }),
      );
      assert.equal(flagged.state.status, "succeeded", flagged.state.error ?? "");
      assert.deepEqual(flagExecutor.calls, ["one"]);
      assert.equal(flagged.state.mission?.contractVersion, 2);
      assert.equal(flagged.state.mission?.hash, newHash);
      assert.equal(readApprovalFile(m.approvalPath)?.contractVersion, 2);
      assert.equal(readApprovalFile(m.approvalPath)?.hash, newHash);
    }
  });

  void it("crash window: approval already v2 under new hash, binding v1, flag raises binding to v2 without rewriting approval", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const h = m.loaded().hash;
    writeApprovalFile(m.approvalPath, { contractVersion: 2, hash: h });
    const approvalBefore = fs.readFileSync(m.approvalPath, "utf-8");
    writeResume(dir, { id: "m1", schemaVersion: 1, contractVersion: 1, hash: HOLD });
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const result = await runPipeline(
      baseOptions(oneStep, executor, {
        projectDir: dir, workDir: dir, mission: m.option(true),
        resume: loadRunState(dir, "run-test"),
      }),
    );
    assert.equal(result.state.status, "succeeded", result.state.error ?? "");
    assert.equal(result.state.mission?.contractVersion, 2);
    assert.equal(result.state.mission?.hash, h);
    assert.equal(fs.readFileSync(m.approvalPath, "utf-8"), approvalBefore);
  });

  void it("substituted approval Va=999 at Vb=1 with same body and flag: reissue v1, not v999", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const h = m.loaded().hash;
    writeApprovalFile(m.approvalPath, { contractVersion: 999, hash: h });
    writeResume(dir, { id: "m1", schemaVersion: 1, contractVersion: 1, hash: h });
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const result = await runPipeline(
      baseOptions(oneStep, executor, {
        projectDir: dir, workDir: dir, mission: m.option(true),
        resume: loadRunState(dir, "run-test"),
      }),
    );
    assert.equal(result.state.mission?.contractVersion, 1);
    assert.equal(readApprovalFile(m.approvalPath)?.contractVersion, 1);
  });

  void it("copied-folder pair Vb=2/Hold, body Hnew, Va=2/Hnew: no flag waiting/mismatch 0 calls; flag => v3 rewrite", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const h = m.loaded().hash;
    writeApprovalFile(m.approvalPath, { contractVersion: 2, hash: h });
    writeResume(dir, { id: "m1", schemaVersion: 1, contractVersion: 2, hash: HOLD });

    const noFlagExecutor = new FakeExecutor((input) => ok(input, "out"));
    const noFlag = await runPipeline(
      baseOptions(oneStep, noFlagExecutor, {
        projectDir: dir, workDir: dir, mission: m.option(false),
        resume: loadRunState(dir, "run-test"),
      }),
    );
    assert.equal(noFlag.state.status, "waiting");
    assert.match(noFlag.state.error ?? "", /mismatch/);
    assert.deepEqual(noFlagExecutor.calls, []);
    assert.equal(readApprovalFile(m.approvalPath)?.contractVersion, 2);

    const flagExecutor = new FakeExecutor((input) => ok(input, "out"));
    const flagged = await runPipeline(
      baseOptions(oneStep, flagExecutor, {
        projectDir: dir, workDir: dir, mission: m.option(true),
        resume: loadRunState(dir, "run-test"),
      }),
    );
    assert.equal(flagged.state.status, "succeeded", flagged.state.error ?? "");
    assert.equal(flagged.state.mission?.contractVersion, 3);
    assert.equal(flagged.state.mission?.hash, h);
    assert.equal(readApprovalFile(m.approvalPath)?.contractVersion, 3);
    assert.equal(readApprovalFile(m.approvalPath)?.hash, h);
  });

  void it("broken binding in resume state: named throw, 0 executor calls", async () => {
    const badBindings: unknown[] = [
      { id: "m1", schemaVersion: 1, contractVersion: "5", hash: HOLD },
      { id: "m1", schemaVersion: 1, contractVersion: -1, hash: HOLD },
      "строка",
      { id: "../x", schemaVersion: 1, contractVersion: 1, hash: HOLD },
    ];
    for (const bad of badBindings) {
      const dir = tempDir();
      const m = setupMission(dir);
      writeResume(dir, bad);
      const executor = new FakeExecutor((input) => ok(input, "out"));
      await assert.rejects(
        runPipeline(
          baseOptions(oneStep, executor, {
            projectDir: dir, workDir: dir, mission: m.option(true),
            resume: loadRunState(dir, "run-test"),
          }),
        ),
        /mission/,
      );
      assert.deepEqual(executor.calls, []);
    }
  });

  void it("body changed between option snapshot and gate with flag: waiting/mismatch, approval not written", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const snapshot = m.option(true);
    const changed = missionObj();
    changed.title = "Changed after snapshot";
    m.write(changed);
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const result = await runPipeline(
      baseOptions(oneStep, executor, {
        projectDir: dir, workDir: dir, mission: snapshot,
      }),
    );
    assert.equal(result.state.status, "waiting");
    assert.match(result.state.error ?? "", /mismatch/);
    assert.deepEqual(executor.calls, []);
    assert.equal(fs.existsSync(m.approvalPath), false);
  });

  void it("approval write impossible (path is a directory): named throw, 0 sessions; retry with fixed path recovers", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    fs.mkdirSync(m.approvalPath);
    const executor = new FakeExecutor((input) => ok(input, "out"));
    await assert.rejects(
      runPipeline(
        baseOptions(oneStep, executor, { projectDir: dir, workDir: dir, mission: m.option(true) }),
      ),
      /mission gate: cannot write mission approval/,
    );
    assert.deepEqual(executor.calls, []);

    fs.rmdirSync(m.approvalPath);
    const retryExecutor = new FakeExecutor((input) => ok(input, "out"));
    const retry = await runPipeline(
      baseOptions(oneStep, retryExecutor, { projectDir: dir, workDir: dir, mission: m.option(true) }),
    );
    assert.equal(retry.state.status, "succeeded", retry.state.error ?? "");
    assert.deepEqual(retryExecutor.calls, ["one"]);
    assert.equal(readApprovalFile(m.approvalPath)?.contractVersion, 1);
  });

  void it("unknown cost in resume state with --max-cost: waiting with saved binding, not failed unknown-cost", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const h = m.loaded().hash;
    const now = new Date().toISOString();
    writeResume(
      dir,
      { id: "m1", schemaVersion: 1, contractVersion: 0, hash: h },
      {
        costKnown: false,
        steps: [{
          stepId: "one", agent: "a", sessionID: "ses-old", status: "failed",
          text: "", transcript: "", error: "boom", costKnown: false,
          startedAt: now, endedAt: now, durationMs: 1, permissionDecisions: [],
        }],
      },
    );
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const result = await runPipeline(
      baseOptions(oneStep, executor, {
        projectDir: dir, workDir: dir, mission: m.option(false), maxCost: 10,
        resume: loadRunState(dir, "run-test"),
      }),
    );
    assert.equal(result.state.status, "waiting");
    assert.match(result.state.error ?? "", /unapproved/);
    assert.doesNotMatch(result.state.error ?? "", /cost is unknown/);
    assert.deepEqual(executor.calls, []);
    assert.deepEqual(loadRunState(dir, "run-test").mission, {
      id: "m1", schemaVersion: 1, contractVersion: 0, hash: h,
    });
  });

  void it("load-bearing blocker: planner+analyze run, first change blocked; flag alone does not unblock; fixing status unblocks", async () => {
    const dir = tempDir();
    const blocker = [{ id: "S1", text: "t", status: "unverified", load_bearing: true, evidence: null }];
    const m = setupMission(dir, blocker);
    const plan = {
      goal: "do it",
      steps: [
        { id: "recon", agent: "build", mode: "analyze", task: "look" },
        { id: "impl", agent: "build", mode: "change", task: "change code" },
        { id: "review", agent: "build", mode: "analyze", task: "review" },
      ],
    };
    const makeExecutor = () => new FakeExecutor((input) => {
      if (input.step.id === "impl") fs.writeFileSync(path.join(dir, "changed.txt"), "1", "utf-8");
      return input.step.id === "planner"
        ? ok(input, JSON.stringify(plan))
        : ok(input, `out-${input.step.id}`);
    });
    const planOpts = {
      projectDir: dir, workDir: dir, pipeline: "auto",
      planner: { agents: [{ name: "build" }, { name: "plan" }] },
    };

    const firstExecutor = makeExecutor();
    const first = await runPipeline(
      baseOptions([], firstExecutor, { ...planOpts, mission: m.option(true) }),
    );
    assert.equal(first.state.status, "waiting");
    assert.deepEqual(firstExecutor.calls, ["planner", "recon"]);
    assert.match(first.state.error ?? "", /S1/);
    assert.match(first.state.error ?? "", /before_first_change/);
    assert.match(first.state.error ?? "", /сначала правьте статус/);
    assert.match(first.state.error ?? "", /mission\.json/);
    assert.equal(first.state.steps[0]?.status, "succeeded");

    // Flag without fixing the assumption status: still blocked, no change call.
    const secondExecutor = makeExecutor();
    const second = await runPipeline({
      ...baseOptions([], secondExecutor, { ...planOpts, mission: m.option(true) }),
      resume: loadRunState(dir, "run-test"),
    });
    assert.equal(second.state.status, "waiting");
    assert.deepEqual(secondExecutor.calls, []);
    assert.match(second.state.error ?? "", /S1/);

    // Fix the assumption status (+evidence) in the body, resume with flag: change runs.
    m.write(missionObj([
      { id: "S1", text: "t", status: "verified", load_bearing: true, evidence: "checked in code" },
    ]));
    const thirdExecutor = makeExecutor();
    const third = await runPipeline({
      ...baseOptions([], thirdExecutor, { ...planOpts, mission: m.option(true) }),
      resume: loadRunState(dir, "run-test"),
    });
    assert.equal(third.state.status, "succeeded", third.state.error ?? "");
    assert.deepEqual(thirdExecutor.calls, ["impl", "review"]);
  });

  void it("old run.json without mission field resumes and finishes as before", async () => {
    const dir = tempDir();
    writeResume(dir, undefined);
    const executor = new FakeExecutor((input) => ok(input, "out"));
    const result = await runPipeline(
      baseOptions(oneStep, executor, {
        projectDir: dir, workDir: dir, resume: loadRunState(dir, "run-test"),
      }),
    );
    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(executor.calls, ["one"]);
    assert.equal(result.state.mission, undefined);
  });

  // Card 5 (U2/U3): a wide mission must not leak into step permissions/agents,
  // and mission budgets must not stop a run (no project --max-cost).
  function writeWideMission(
    m: ReturnType<typeof setupMission>,
    budgets: Record<string, unknown> = missionObj().budgets as Record<string, unknown>,
  ): void {
    const obj = missionObj();
    obj.workspace = { allow: ["**"], deny: [] };
    obj.protected_surfaces = ["**", ".git/**", "secrets/**"];
    obj.budgets = budgets;
    m.write(obj);
  }

  const probePlan = {
    goal: "do it",
    steps: [
      { id: "recon", agent: "build", mode: "analyze", task: "look" },
      { id: "impl", agent: "build", mode: "change", task: "change code" },
      { id: "review", agent: "build", mode: "analyze", task: "review" },
    ],
  };

  function probeExecutor(dir: string, unknownCost = false): FakeExecutor {
    const unknown = (input: ExecutorInput, text: string): StepExecution =>
      unknownCost ? { ...ok(input, text), cost: undefined, costKnown: false } : ok(input, text);
    return new FakeExecutor((input) => {
      if (input.step.id === "impl") fs.writeFileSync(path.join(dir, "changed.txt"), "1", "utf-8");
      return input.step.id === "planner"
        ? unknown(input, JSON.stringify(probePlan))
        : unknown(input, `out-${input.step.id}`);
    });
  }

  void it("U2: wide workspace/protected mission does not change permissions, agents or session count vs no-mission run", async () => {
    const plannerOpts = (dir: string) => ({
      projectDir: dir, workDir: dir, pipeline: "auto",
      planner: { agents: [{ name: "build" }, { name: "plan" }] },
    });

    const dirA = tempDir();
    const execA = probeExecutor(dirA);
    const runA = await runPipeline(baseOptions([], execA, plannerOpts(dirA)));
    assert.equal(runA.state.status, "succeeded", runA.state.error ?? "");

    const dirB = tempDir();
    const m = setupMission(dirB);
    writeWideMission(m);
    const execB = probeExecutor(dirB);
    const runB = await runPipeline(
      baseOptions([], execB, { ...plannerOpts(dirB), mission: m.option(true) }),
    );
    assert.equal(runB.state.status, "succeeded", runB.state.error ?? "");

    // (step.id, step.agent) sequences equal, in order and values.
    assert.deepEqual(
      execB.inputs.map((i) => [i.step.id, i.step.agent]),
      execA.inputs.map((i) => [i.step.id, i.step.agent]),
    );
    assert.deepEqual(execB.inputs.map((i) => i.step.id), ["planner", "recon", "impl", "review"]);
    // ExecutorInput.step.permissions deep-equal in both branches, planner step included.
    assert.deepEqual(
      execB.inputs.map((i) => i.step.permissions),
      execA.inputs.map((i) => i.step.permissions),
    );
    assert.equal(execB.inputs.length, execA.inputs.length);
    assert.deepEqual(execB.calls, execA.calls);

    // Analyze (and planner) steps keep deny edit/shell; change step unchanged.
    for (const exec of [execA, execB]) {
      for (const stepId of ["planner", "recon", "review"]) {
        const perms = exec.inputs.find((i) => i.step.id === stepId)?.step.permissions ?? [];
        assert.ok(
          perms.some((r) => r.action === "edit" && r.resource === "*" && r.effect === "deny"),
          `${stepId} must deny edit`,
        );
        assert.ok(
          perms.some((r) => r.action === "shell" && r.resource === "*" && r.effect === "deny"),
          `${stepId} must deny shell`,
        );
      }
    }
  });

  void it("U3: mission max_cost_usd 0.01 with unknown-cost fake and no project maxCost completes", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const budgets = { ...(missionObj().budgets as Record<string, unknown>), max_cost_usd: 0.01 };
    writeWideMission(m, budgets);
    assert.equal(m.loaded().contract.budgets.max_cost_usd, 0.01);
    const executor = probeExecutor(dir, true);
    const result = await runPipeline(
      baseOptions([], executor, {
        projectDir: dir, workDir: dir, pipeline: "auto",
        planner: { agents: [{ name: "build" }, { name: "plan" }] },
        mission: m.option(true),
      }),
    );
    assert.equal(result.state.status, "succeeded", result.state.error ?? "");
    assert.deepEqual(executor.calls, ["planner", "recon", "impl", "review"]);
  });

  void it("U3 control: same unknown-cost fake with project maxCost fails as before", async () => {
    const dir = tempDir();
    const m = setupMission(dir);
    const budgets = { ...(missionObj().budgets as Record<string, unknown>), max_cost_usd: 0.01 };
    writeWideMission(m, budgets);
    const executor = probeExecutor(dir, true);
    const result = await runPipeline(
      baseOptions([], executor, {
        projectDir: dir, workDir: dir, pipeline: "auto",
        planner: { agents: [{ name: "build" }, { name: "plan" }] },
        mission: m.option(true),
        maxCost: 10,
      }),
    );
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost is unknown/);
  });
});

void describe("run cost knowledge", () => {
  const now = new Date().toISOString();
  const step: StepExecution = {
    stepId: "one",
    agent: "a",
    sessionID: "ses-old",
    status: "failed",
    text: "",
    transcript: "",
    cost: 0,
    startedAt: now,
    endedAt: now,
    durationMs: 1,
    permissionDecisions: [],
  };
  const base: RunState = {
    version: 1,
    runId: "run-test",
    projectDir: "/tmp",
    workDir: "/tmp",
    worktree: false,
    pipeline: "test",
    task: "task",
    model: "m",
    status: "failed",
    steps: [],
    createdAt: now,
    updatedAt: now,
  };

  void it("applies the legacy matrix to aggregate checkpoints", () => {
    assert.equal(isRunCostKnown(base), true);
    assert.equal(isRunCostKnown({ ...base, steps: [step] }), false);
    assert.equal(isRunCostKnown({ ...base, steps: [{ ...step, costKnown: true }] }), true);
    assert.equal(isRunCostKnown({ ...base, steps: [{ ...step, cost: 0.1 }] }), true);
    assert.equal(
      isRunCostKnown({
        ...base,
        steps: [{ ...step, attempt: 2, cost: 0.1, priorCost: 0.5 }],
      }),
      false,
    );
    assert.equal(isRunCostKnown({ ...base, planner: step }), false);
    assert.equal(
      isRunCostKnown({ ...base, apply: { status: "skipped", resolution: step } }),
      false,
    );
  });
});

void describe("run summary", () => {
  const now = new Date().toISOString();
  const step: StepExecution = {
    stepId: "verify-card-one",
    agent: "verifier",
    role: "verifier",
    sessionID: "ses-verify",
    status: "succeeded",
    text: "verified",
    transcript: "verified",
    model: "test/model#high",
    verdict: { verdict: "pass", defect: "none", findings: [], evidence: ["gate passed"] },
    gate: { status: "passed", checks: [], durationMs: 1 },
    startedAt: now,
    endedAt: now,
    durationMs: 1,
    permissionDecisions: [],
  };
  const base: RunState = {
    version: 1,
    runId: "run-summary",
    projectDir: "/tmp",
    workDir: "/tmp",
    worktree: false,
    pipeline: "stack",
    task: "ship it",
    model: "test/model",
    status: "succeeded",
    createdAt: now,
    updatedAt: now,
    steps: [],
  };

  void it("keeps legacy summaries readable and shows an empty verdict column", () => {
    const dir = tempDir();
    writeRunSummary(dir, { ...base, pipeline: "build", steps: [{ ...step, verdict: undefined }] });
    const summary = fs.readFileSync(path.join(dir, "run.md"), "utf-8");

    assert.match(summary, /\| # \| Step \| Agent \| Model \| Checks \| Verdict \| Status \| Duration \|/);
    assert.match(summary, /\| passed \| — \| succeeded \|/);
    assert.doesNotMatch(summary, /Latest verdict/);
    assert.doesNotMatch(summary, /Stack phase/);
  });

  void it("renders stack card progress and the latest structured verdict", () => {
    const dir = tempDir();
    const state: RunState = {
      ...base,
      plan: [{ id: "card-one", agent: "implementer", mode: "change", task: "do it" }],
      steps: [step],
      stack: {
        version: 1,
        phase: "implementing",
        agents: {
          architect: "architect",
          planner: "planner",
          reviewer: "reviewer",
          implementer: "implementer",
          verifier: "verifier",
        },
        spec: { path: "SPEC.md", hash: "a".repeat(64) },
        questions: [],
        approval: { hash: "a".repeat(64), approvedAt: now },
        plan: { path: "PLAN.md", hash: "b".repeat(64) },
        planRework: 0,
        acceptedAt: now,
        currentCard: 0,
        cardRework: 0,
        gateAttempt: 0,
      },
    };
    writeRunSummary(dir, state);
    const summary = fs.readFileSync(path.join(dir, "run.md"), "utf-8");

    assert.match(summary, /Current card: 1\/1/);
    assert.match(summary, /Latest verdict: `pass` — `verify-card-one` \(0 finding\(s\)\)/);
    assert.match(summary, /\| passed \| pass \| succeeded \|/);
  });

  void it("renders the plan fan-out block in run.md without breaking Steps", () => {
    const dir = tempDir();
    const state: RunState = {
      ...base,
      steps: [step],
      stack: {
        version: 1,
        phase: "plan_review",
        agents: {
          architect: "architect",
          planner: "planner",
          reviewer: "reviewer",
          implementer: "implementer",
          verifier: "verifier",
        },
        spec: { path: "SPEC.md", hash: "a".repeat(64) },
        questions: [],
        approval: { hash: "a".repeat(64), approvedAt: now },
        plan: { path: "PLAN.md", hash: "b".repeat(64) },
        planRework: 0,
        lastPlanFanout: {
          generation: 1,
          n: 2,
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
              accent:
                "Акцент: минимальность и откат. Предпочитай меньшие карточки; для каждой карточки явно продумай откат.",
              valid: true,
              total: 17,
              cost: 0,
              costKnown: false,
              model: "planner/model",
              sessionID: "ses-1",
            },
          ],
          scores: [
            { index: 0, specCoverage: 4, atomicity: 4, verifiability: 3, riskAndRollback: 4, comment: "ok" },
            { index: 1, specCoverage: 5, atomicity: 5, verifiability: 4, riskAndRollback: 3, comment: "ok" },
          ],
          winner: 1,
          tieBreak: "unique",
        },
      },
    };
    writeRunSummary(dir, state);
    const summary = fs.readFileSync(path.join(dir, "run.md"), "utf-8");

    assert.match(summary, /## Plan fan-out/);
    assert.match(summary, /\| idx \| accent \| valid \| score \| cost \| model \|/);
    assert.match(summary, /\| 0 \| — \| true \| 15 \| \$0\.0042 \| planner\/model \|/);
    assert.match(summary, /\| 1 \| .* \| true \| 17 \| unknown \| planner\/model \|/);
    assert.match(summary, /- Winner: candidate 2 \(score 17\/20, tie-break unique\)/);
    assert.match(summary, /## Steps/);
    assert.ok(summary.indexOf("## Plan fan-out") < summary.indexOf("## Steps"));
    assert.match(summary, /\| # \| Step \| Agent \| Model \| Checks \| Verdict \| Status \| Duration \|/);
  });
});

void describe("run state loading", () => {
  void it("rejects invalid run ids before touching the filesystem", () => {
    const dir = tempDir();

    for (const runId of ["../../etc", "..", "run-x/../..", "smoke"]) {
      assert.throws(() => runDirFor(dir, runId), /invalid run id/);
      assert.throws(() => loadRunState(dir, runId), /invalid run id/);
    }
  });

  void it("still resolves and loads a valid run id", () => {
    const dir = tempDir();
    const runDir = runDirFor(dir, "run-test");
    assert.equal(runDir, path.join(dir, ".deus", "runs", "run-test"));

    const now = new Date().toISOString();
    const state: RunState = {
      version: 1,
      runId: "run-test",
      projectDir: dir,
      workDir: dir,
      worktree: false,
      pipeline: "test",
      task: "fix the bug",
      model: "m",
      status: "succeeded",
      steps: [],
      createdAt: now,
      updatedAt: now,
    };
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(state), "utf-8");

    const loaded = loadRunState(dir, "run-test");
    assert.equal(loaded.runId, "run-test");
    assert.equal(loaded.status, "succeeded");
  });

  void it("reports a broken run.json as a clear error, not a SyntaxError", () => {
    const dir = tempDir();
    const runDir = runDirFor(dir, "run-test");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "run.json"), "{ not json", "utf-8");

    assert.throws(
      () => loadRunState(dir, "run-test"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /is not valid JSON/);
        assert.ok(!(err instanceof SyntaxError), `unexpected error: ${err.name}`);
        return true;
      },
    );
  });
});
