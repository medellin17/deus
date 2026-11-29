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
  buildStackPlannerPrompt,
  buildStackReviewerPrompt,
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

function stackPlan(goal = "Build the example"): string {
  return JSON.stringify({
    goal,
    cards: [
      {
        id: "implement",
        title: "Implement the example",
        why: "The SPEC requires the example",
        what: "Add the example and its regression test",
        how: ["Implement the example", "Add a focused test"],
        dependsOn: [],
        degradation: "No partial rollout is introduced",
        checks: ["npm test", "npm run typecheck"],
        rollback: "Revert the example commit",
      },
    ],
  });
}

function review(
  verdict: "pass" | "changes_requested" | "blocked",
  problem = "The plan misses an acceptance check",
): string {
  return JSON.stringify({
    verdict,
    findings:
      verdict === "pass"
        ? []
        : [
            {
              severity: "major",
              file: "PLAN.md",
              line: 1,
              problem,
              required_change: "Add the missing acceptance check",
            },
          ],
    evidence: ["PLAN.md reviewed against SPEC.md"],
  });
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

  void it("approves the current SPEC hash and plans without repeating architect", async () => {
    const firstExecutor = new FakeExecutor((input) => ok(input, draft("# draft")));
    const options = baseOptions(firstExecutor);
    await runStack(options);

    const edited = "# SPEC: user edited\n\nApproved content.\n";
    fs.writeFileSync(path.join(options.workDir, "SPEC.md"), edited, "utf-8");
    const secondExecutor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? stackPlan() : review("pass")),
    );
    const result = await runStack({
      ...options,
      executor: secondExecutor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.stack?.phase, "implementing");
    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /C5/);
    assert.deepEqual(secondExecutor.calls, ["plan", "plan-review"]);
    if (result.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(result.state.stack.spec.hash, hash(edited));
    assert.equal(result.state.stack.approval.hash, hash(edited));
    assert.equal(fs.readFileSync(path.join(options.workDir, "SPEC.md"), "utf-8"), edited);
    assert.equal(loadRunState(options.projectDir, options.runId).stack?.phase, "implementing");
  });

  void it("rejects a SPEC changed after approval before any later phase runs", async () => {
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "discover" ? draft("# approved") : input.step.id === "plan" ? stackPlan() : review("pass")),
    );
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

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /changed after approval/);
    assert.deepEqual(executor.calls, ["discover", "plan", "plan-review"]);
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

void describe("runStack planner and plan review", () => {
  void it("renders PLAN.md, saves hashes and accepts a passing review before implementation", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft("# approved spec")));
    const options = baseOptions(discoverExecutor);
    await runStack(options);

    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? stackPlan("Accepted goal") : review("pass")),
    );
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /C5/);
    assert.equal(result.state.stack?.phase, "implementing");
    assert.deepEqual(executor.calls, ["plan", "plan-review"]);
    assert.equal(executor.calls.includes("implement"), false);
    assert.deepEqual(result.state.steps.map((step) => step.role), ["architect", "planner", "reviewer"]);
    assert.equal(result.state.steps[2].verdict?.verdict, "pass");
    assert.equal(result.state.plan?.length, 1);
    assert.equal(result.state.plan?.[0].agent, "implementer");

    const planMarkdown = fs.readFileSync(path.join(options.workDir, "PLAN.md"), "utf-8");
    const planJson = JSON.parse(fs.readFileSync(path.join(options.workDir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Accepted goal");
    assert.match(planMarkdown, /^# PLAN: Accepted goal/);
    if (result.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(result.state.stack.plan.hash, hash(planMarkdown));
    assert.equal(result.state.stack.planRework, 0);

    const runDir = runDirFor(options.projectDir, options.runId);
    assert.equal(fs.existsSync(path.join(runDir, "step-01-plan.md")), true);
    assert.equal(fs.existsSync(path.join(runDir, "step-02-plan-review.md")), true);
    assert.match(fs.readFileSync(path.join(runDir, "plan-review.md"), "utf-8"), /Verdict: pass/);
    assert.match(fs.readFileSync(path.join(runDir, "step-02-plan-review.md"), "utf-8"), /Structured verdict/);
    assert.match(fs.readFileSync(path.join(runDir, "run.md"), "utf-8"), /PLAN accepted/);

    for (const input of executor.inputs) {
      for (const action of ["edit", "shell", "subagent"]) {
        assert.ok(input.step.permissions?.some((rule) => rule.action === action && rule.effect === "deny"));
      }
    }
  });

  void it("sends changes_requested back to planner once and accepts the revised plan", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);

    let planCalls = 0;
    let reviewCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        planCalls++;
        return ok(input, stackPlan(planCalls === 1 ? "Initial goal" : "Revised goal"));
      }
      reviewCalls++;
      return ok(input, reviewCalls === 1 ? review("changes_requested") : review("pass"));
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.stack?.phase, "implementing");
    assert.deepEqual(executor.calls, ["plan", "plan-review", "plan", "plan-review"]);
    assert.match(executor.inputs[2].prompt, /missing acceptance check/);
    assert.match(fs.readFileSync(path.join(options.workDir, "PLAN.md"), "utf-8"), /Revised goal/);
    if (result.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(result.state.stack.planRework, 1);
    const plan = result.state.steps.find((step) => step.stepId === "plan");
    const reviewer = result.state.steps.find((step) => step.stepId === "plan-review");
    assert.equal(plan?.attempt, 2);
    assert.equal(plan?.priorCost, 0.001);
    assert.equal(reviewer?.attempt, 2);
    assert.equal(reviewer?.priorCost, 0.001);
    assert.equal(result.state.cost, 0.005);
  });

  void it("blocks after a second changes_requested verdict", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? stackPlan() : review("changes_requested")),
    );

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.equal(result.state.stack?.phase, "plan_review");
    assert.match(result.state.error ?? "", /rework limit reached/);
    assert.deepEqual(executor.calls, ["plan", "plan-review", "plan", "plan-review"]);
    assert.equal(executor.calls.includes("implement"), false);
  });

  void it("stops immediately on a blocked reviewer verdict", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? stackPlan() : review("blocked")),
    );

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /Verdict: blocked/);
    assert.deepEqual(executor.calls, ["plan", "plan-review"]);
  });

  void it("fails on invalid planner JSON without reviewing or implementing", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);
    const executor = new FakeExecutor((input) => ok(input, "not a plan"));

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.stack?.phase, "planning");
    assert.match(result.state.error ?? "", /invalid stack plan/);
    assert.deepEqual(executor.calls, ["plan"]);
    assert.equal(fs.existsSync(path.join(options.workDir, "PLAN.md")), false);
    assert.equal(fs.existsSync(path.join(options.workDir, "plan.json")), false);
  });

  void it("fails on invalid reviewer verdict instead of accepting the plan", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? stackPlan() : "Looks good to me"),
    );

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.stack?.phase, "plan_review");
    assert.match(result.state.error ?? "", /invalid verdict/);
    assert.deepEqual(executor.calls, ["plan", "plan-review"]);
    assert.equal(result.state.steps[2].status, "failed");
    assert.equal(result.state.steps[2].verdict, undefined);
  });

  void it("rejects a changed PLAN hash before implementation", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? stackPlan() : review("pass")),
    );
    await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
    fs.appendFileSync(path.join(options.workDir, "PLAN.md"), "Tampered.\n", "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const result = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(options.projectDir, options.runId),
    });

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /PLAN.md hash changed/);
    assert.deepEqual(resumeExecutor.calls, []);
    assert.equal(result.state.stack?.phase, "implementing");
  });

  void it("rejects a PLAN changed during review before accepting the verdict", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      fs.appendFileSync(path.join(options.workDir, "PLAN.md"), "Changed during review.\n", "utf-8");
      return ok(input, review("pass"));
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.stack?.phase, "plan_review");
    assert.match(result.state.error ?? "", /PLAN.md hash changed/);
    assert.equal(result.state.steps[2].verdict, undefined);
  });

  void it("resumes plan review without repeating a successful planner", async () => {
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor);
    await runStack(options);
    const firstExecutor = new FakeExecutor((input) =>
      input.step.id === "plan"
        ? ok(input, stackPlan())
        : { ...ok(input, ""), status: "failed", error: "review provider failed" },
    );
    const first = await runStack({
      ...options,
      executor: firstExecutor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
    assert.equal(first.state.status, "failed");
    assert.equal(first.state.stack?.phase, "plan_review");

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const result = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(options.projectDir, options.runId),
    });

    assert.equal(result.state.stack?.phase, "implementing");
    assert.deepEqual(resumeExecutor.calls, ["plan-review"]);
    assert.equal(result.state.steps.find((step) => step.stepId === "plan-review")?.attempt, 2);
  });

  void it("builds structured planner and reviewer prompts", () => {
    const planner = buildStackPlannerPrompt("Task", "# SPEC", "Verdict: changes_requested");
    assert.match(planner, /# SPEC/);
    assert.match(planner, /cards/);
    assert.match(planner, /dependsOn/);
    assert.match(planner, /changes_requested/);

    const reviewer = buildStackReviewerPrompt("# SPEC", "# PLAN", "a".repeat(64));
    assert.match(reviewer, /# SPEC/);
    assert.match(reviewer, /# PLAN/);
    assert.match(reviewer, /a{64}/);
    assert.match(reviewer, /changes_requested/);
  });
});
