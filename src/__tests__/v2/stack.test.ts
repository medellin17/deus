import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { loadRunState, runDirFor } from "../../v2/pipeline.ts";
import type { StackRole } from "../../v2/roles.ts";
import {
  buildArchitectPrompt,
  parseArchitectDraft,
  runStack,
  type RunStackOptions,
} from "../../v2/stack.ts";
import type { Executor, ExecutorInput, StepExecution } from "../../v2/types.ts";

const tempDirs: string[] = [];
const agents: Record<StackRole, string> = {
  architect: "architect",
  planner: "planner",
  reviewer: "reviewer",
  implementer: "implementer",
  verifier: "verifier",
};

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-stack-"));
  tempDirs.push(dir);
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

class FakeExecutor implements Executor {
  readonly calls: string[] = [];
  readonly inputs: ExecutorInput[] = [];

  constructor(
    private readonly behavior: (
      input: ExecutorInput,
      call: number,
    ) => StepExecution | Promise<StepExecution>,
  ) {}

  async run(input: ExecutorInput): Promise<StepExecution> {
    this.calls.push(input.step.id);
    this.inputs.push(input);
    return this.behavior(input, this.calls.length);
  }
}

function draft(spec = "# SPEC: example\n\nBuild the example safely.", questions: string[] = []): string {
  return JSON.stringify({ spec_markdown: spec, questions });
}

function baseOptions(
  executor: Executor,
  overrides: Partial<RunStackOptions> = {},
): RunStackOptions {
  const dir = tempDir();
  return {
    agents,
    task: "Build the example",
    runId: "run-stack",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    model: "opencode-go/deepseek-v4.1-flash#max",
    timeoutMs: 1000,
    executor,
    ...overrides,
  };
}

function hash(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

void describe("parseArchitectDraft", () => {
  void it("accepts clean or fenced JSON and preserves questions", () => {
    const text = draft("# SPEC\n\nDo the work.", ["Which runtime?"]);
    assert.deepEqual(parseArchitectDraft(text), {
      specMarkdown: "# SPEC\n\nDo the work.\n",
      questions: ["Which runtime?"],
    });
    assert.equal(parseArchitectDraft(`\`\`\`json\n${text}\n\`\`\``).questions[0], "Which runtime?");
  });

  void it("rejects prose, partial JSON and invalid schema", () => {
    assert.throws(() => parseArchitectDraft(`Result: ${draft()}`), /one JSON object/);
    assert.throws(() => parseArchitectDraft('{"spec_markdown":"x"}'), /questions/);
    assert.throws(() => parseArchitectDraft('{"spec_markdown":"","questions":[]}'), /spec_markdown/);
    assert.throws(
      () => parseArchitectDraft(JSON.stringify({ spec_markdown: "x", questions: [1] })),
      /questions\[0\]/,
    );
  });

  void it("does not confuse JSON examples inside the SPEC with response fields", () => {
    const spec = '# SPEC\n\nExample payload: {"questions":[],"spec_markdown":"example"}';
    assert.equal(parseArchitectDraft(draft(spec)).specMarkdown, `${spec}\n`);
  });
});

void describe("runStack discover and SPEC approval", () => {
  void it("persists discover, SPEC, questions and waits without calling planner", async () => {
    const executor = new FakeExecutor((input) => ok(input, draft("# SPEC\n\nShip it.", ["Which DB?"])));
    const options = baseOptions(executor);

    const result = await runStack(options);

    assert.equal(result.state.status, "waiting");
    assert.equal(result.state.stack?.phase, "awaiting_spec");
    assert.deepEqual(executor.calls, ["discover"]);
    assert.equal(executor.calls.includes("planner"), false);
    assert.equal(executor.inputs[0].step.agent, "architect");
    assert.equal(result.state.steps[0].role, "architect");
    for (const action of ["edit", "shell", "subagent"]) {
      assert.ok(
        executor.inputs[0].step.permissions?.some(
          (rule) => rule.action === action && rule.effect === "deny",
        ),
      );
    }

    const spec = "# SPEC\n\nShip it.\n";
    assert.equal(fs.readFileSync(path.join(options.workDir, "SPEC.md"), "utf-8"), spec);
    assert.equal(result.state.stack?.phase === "awaiting_spec" && result.state.stack.spec.hash, hash(spec));
    assert.equal(result.state.stack?.phase === "awaiting_spec" && result.state.stack.questions[0], "Which DB?");

    const runDir = runDirFor(options.projectDir, options.runId);
    const persisted = loadRunState(options.projectDir, options.runId);
    assert.equal(persisted.status, "waiting");
    assert.equal(persisted.stack?.phase, "awaiting_spec");
    assert.equal(fs.existsSync(path.join(runDir, "run.json.tmp")), false);
    assert.equal(fs.existsSync(path.join(runDir, "step-00-discover.md")), true);
    assert.equal(fs.existsSync(path.join(runDir, "plan.json")), false);
    assert.match(fs.readFileSync(path.join(runDir, "run.md"), "utf-8"), /SPEC questions/);
    assert.match(fs.readFileSync(path.join(runDir, "step-00-discover.md"), "utf-8"), /Role: `architect`/);
  });

  void it("resumes a waiting SPEC without repeating architect", async () => {
    const firstExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(firstExecutor);
    const first = await runStack(options);
    const before = fs.readFileSync(path.join(options.workDir, "SPEC.md"), "utf-8");

    const secondExecutor = new FakeExecutor((input) => ok(input, draft("# changed")));
    const second = await runStack({
      ...options,
      executor: secondExecutor,
      resume: loadRunState(options.projectDir, options.runId),
    });

    assert.equal(second.state.status, "waiting");
    assert.equal(second.state.stack?.phase, "awaiting_spec");
    assert.deepEqual(secondExecutor.calls, []);
    assert.equal(fs.readFileSync(path.join(options.workDir, "SPEC.md"), "utf-8"), before);
    assert.equal(first.state.steps.length, 1);
  });

  void it("approves the current SPEC hash and enters planning without repeating architect", async () => {
    const firstExecutor = new FakeExecutor((input) => ok(input, draft("# draft")));
    const options = baseOptions(firstExecutor);
    await runStack(options);

    const edited = "# SPEC: user edited\n\nApproved content.\n";
    fs.writeFileSync(path.join(options.workDir, "SPEC.md"), edited, "utf-8");
    const secondExecutor = new FakeExecutor((input) => ok(input, draft("# should not run")));
    const result = await runStack({
      ...options,
      executor: secondExecutor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.stack?.phase, "planning");
    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /C4/);
    assert.deepEqual(secondExecutor.calls, []);
    if (result.state.stack?.phase !== "planning") assert.fail("expected planning phase");
    assert.equal(result.state.stack.spec.hash, hash(edited));
    assert.equal(result.state.stack.approval.hash, hash(edited));
    assert.equal(fs.readFileSync(path.join(options.workDir, "SPEC.md"), "utf-8"), edited);
    assert.equal(loadRunState(options.projectDir, options.runId).stack?.phase, "planning");
  });

  void it("rejects a SPEC changed after approval before any later phase runs", async () => {
    const executor = new FakeExecutor((input) => ok(input, draft("# approved")));
    const options = baseOptions(executor);
    await runStack(options);
    await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
    fs.writeFileSync(path.join(options.workDir, "SPEC.md"), "# tampered\n", "utf-8");

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /changed after approval/);
    assert.deepEqual(executor.calls, ["discover"]);
  });

  void it("does not rerun a completed discover when the SPEC file is missing", async () => {
    const executor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(executor);
    await runStack(options);
    fs.unlinkSync(path.join(options.workDir, "SPEC.md"));

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.equal(result.state.stack?.phase, "awaiting_spec");
    assert.match(result.state.error ?? "", /SPEC file is missing/);
    assert.deepEqual(executor.calls, ["discover"]);
  });
});

void describe("runStack failure and resume", () => {
  void it("fails closed on invalid architect output and does not write SPEC", async () => {
    const executor = new FakeExecutor((input) => ok(input, "Here is the spec: ..."));
    const options = baseOptions(executor);

    const result = await runStack(options);

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.stack?.phase, "discover");
    assert.match(result.state.error ?? "", /invalid SPEC draft/);
    assert.equal(fs.existsSync(path.join(options.workDir, "SPEC.md")), false);
    assert.equal(result.state.steps[0].status, "failed");
  });

  void it("repeats only unfinished discover and carries its prior cost", async () => {
    const firstExecutor = new FakeExecutor((input) => ({
      ...ok(input, ""),
      status: "failed",
      error: "provider failed",
      cost: 0.002,
    }));
    const options = baseOptions(firstExecutor);
    const first = await runStack(options);
    assert.equal(first.state.status, "failed");

    const secondExecutor = new FakeExecutor((input) => ok(input, draft(), 0.003));
    const second = await runStack({
      ...options,
      executor: secondExecutor,
      resume: loadRunState(options.projectDir, options.runId),
    });

    assert.equal(second.state.status, "waiting");
    assert.deepEqual(secondExecutor.calls, ["discover"]);
    assert.equal(second.state.steps.length, 1);
    assert.equal(second.state.steps[0].attempt, 2);
    assert.equal(second.state.steps[0].priorCost, 0.002);
    assert.equal(second.state.cost, 0.005);
    assert.equal(second.state.costKnown, true);
  });

  void it("persists an interrupted checkpoint on abort", async () => {
    const controller = new AbortController();
    const executor = new FakeExecutor((input) => {
      controller.abort();
      return ok(input, draft());
    });
    const options = baseOptions(executor, { signal: controller.signal });

    const result = await runStack(options);

    assert.equal(result.state.status, "interrupted");
    assert.equal(result.state.stack?.phase, "discover");
    assert.equal(result.state.steps[0].status, "failed");
    assert.equal(loadRunState(options.projectDir, options.runId).status, "interrupted");
    assert.equal(fs.existsSync(path.join(options.workDir, "SPEC.md")), false);
  });

  void it("does not turn unknown cost into zero under a cost cap", async () => {
    const executor = new FakeExecutor((input) => ({
      ...ok(input, draft()),
      cost: undefined,
      costKnown: false,
    }));
    const options = baseOptions(executor, { maxCost: 1 });

    const result = await runStack(options);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost is unknown/);
    assert.equal(result.state.costKnown, false);
  });

  void it("builds a read-only structured discover prompt", () => {
    const prompt = buildArchitectPrompt("Do the thing");
    assert.match(prompt, /Do the thing/);
    assert.match(prompt, /Только чтение/);
    assert.match(prompt, /spec_markdown/);
    assert.match(prompt, /questions/);
  });
});
