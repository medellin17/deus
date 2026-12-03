import assert from "node:assert";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { loadRunState, runDirFor } from "../../v2/pipeline.ts";
import type { StackAgents, StackRole } from "../../v2/roles.ts";
import type { StackPlan, StackPlanCard } from "../../v2/stack-plan.ts";
import {
  assertSingleCardRevision,
  assertStackDocumentsUnchanged,
  buildArchitectPrompt,
  buildStackCardPlanPrompt,
  buildStackCardReviewPrompt,
  buildStackClosePrompt,
  buildStackImplementPrompt,
  buildStackPlannerPrompt,
  buildStackReviewerPrompt,
  buildStackVerifierPrompt,
  confirmSpecStatus,
  mergeSingleCardRevision,
  parseArchitectDraft,
  runStack,
  type RunStackOptions,
} from "../../v2/stack.ts";
import type { Executor, ExecutorInput, RunState, StepExecution } from "../../v2/types.ts";

const tempDirs: string[] = [];
const agents: Record<StackRole, string> = {
  architect: "architect",
  planner: "planner",
  reviewer: "reviewer",
  implementer: "implementer",
  verifier: "verifier",
};

const localAgents: StackAgents = {
  ...agents,
  implementerLocal: "implementer-local",
  implementerLocalModel: "bonsai/bonsai#xhigh",
};

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-stack-"));
  tempDirs.push(dir);
  return dir;
}

function gitRepo(extraIgnore = ""): string {
  const dir = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "stack-test@example.invalid"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Stack Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), [".deus/", extraIgnore].filter(Boolean).join("\n") + "\n", "utf-8");
  fs.writeFileSync(path.join(dir, "README.md"), "# Example\n", "utf-8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: dir });
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function ok(input: ExecutorInput, text: string, cost = 0.001): StepExecution {
  return {
    stepId: input.step.id,
    agent: input.step.agent,
    model: "test/model#high",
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

function planCard(id: string, title = `Implement ${id}`): StackPlanCard {
  return {
    id,
    title,
    why: "The SPEC requires this card",
    what: `Add ${id} and its regression evidence`,
    how: [`Implement ${id}`, "Add a focused check"],
    dependsOn: [],
    degradation: "No partial rollout is introduced",
    checks: ["Run the configured project checks"],
    rollback: `Revert the ${id} changes`,
  };
}

function stackPlan(goal = "Build the example", cards: StackPlanCard[] = [planCard("implement")]): string {
  return JSON.stringify({ goal, cards });
}

function mechanicalCard(id: string): StackPlanCard {
  return { ...planCard(id), kind: "mechanical" };
}

function revisedPlan(what = "Implement the card using only the standard library"): string {
  return stackPlan("Build the example", [
    { ...planCard("implement"), what, how: ["Use the standard library", "Add a focused check"] },
  ]);
}

function blockedReport(
  card = "implement",
  defect: "impossible" | "plan" | "spec" | "needs-exploration" = "plan",
): string {
  return JSON.stringify({
    status: "blocked",
    defect,
    card,
    evidence: ["package.json:1 — the required package is absent and the SPEC forbids new dependencies"],
    conflict: "The card requires an external package that the SPEC non-goals forbid",
    minimal_fix: "Revise the card to use the standard library",
  });
}

function stopImplementation(input: ExecutorInput): StepExecution {
  return {
    ...ok(input, ""),
    status: "failed",
    error: "implementation stopped after plan acceptance",
  };
}

function review(
  verdict: "pass" | "changes_requested" | "blocked",
  problem = "The plan misses an acceptance check",
  defect: "code" | "plan" | "spec" | "environment" | "none" = verdict === "pass"
    ? "none"
    : verdict === "blocked"
      ? "spec"
      : "plan",
): string {
  return JSON.stringify({
    verdict,
    defect,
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

function verifyVerdict(
  verdict: "pass" | "changes_requested" | "blocked",
  problem = "The implementation misses an acceptance check",
  defect: "code" | "plan" | "spec" | "environment" | "none" = verdict === "pass"
    ? "none"
    : verdict === "blocked"
      ? "environment"
      : "code",
): string {
  return JSON.stringify({
    verdict,
    defect,
    findings:
      verdict === "pass"
        ? []
        : [
            {
              severity: "major",
              file: "src/example.ts",
              line: 1,
              problem,
              required_change: "Fix the implementation and add focused evidence",
            },
          ],
    evidence: ["Card diff and gate evidence reviewed"],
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

void describe("confirmSpecStatus", () => {
  void it("rewrites a draft status and preserves every other byte", () => {
    const before = "# SPEC\n\n> Status: draft — ждёт подтверждения\n\nBody.\n";
    const after = "# SPEC\n\n> Status: confirmed\n\nBody.\n";
    assert.equal(confirmSpecStatus(before), after);
  });

  void it("inserts a confirmed status after the heading when the line is missing", () => {
    assert.equal(
      confirmSpecStatus("# SPEC\n\nBody.\n"),
      "# SPEC\n> Status: confirmed\n\nBody.\n",
    );
  });

  void it("keeps an already confirmed status unchanged", () => {
    const text = "# SPEC\n> Status: confirmed\n\nBody.\n";
    assert.equal(confirmSpecStatus(text), text);
  });

  void it("preserves CRLF when rewriting or inserting the status", () => {
    assert.equal(
      confirmSpecStatus("# SPEC\r\n\r\n> Status: draft — x\r\n\r\nBody.\r\n"),
      "# SPEC\r\n\r\n> Status: confirmed\r\n\r\nBody.\r\n",
    );
    assert.equal(
      confirmSpecStatus("# SPEC\r\n\r\nBody.\r\n"),
      "# SPEC\r\n> Status: confirmed\r\n\r\nBody.\r\n",
    );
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

  void it("persists an explicit model across a waiting resume", async () => {
    const firstExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(firstExecutor, {
      model: "opencode-go/hungerg-free",
      modelExplicit: true,
    });
    await runStack(options);

    const persisted = loadRunState(options.projectDir, options.runId);
    assert.equal(persisted.model, "opencode-go/hungerg-free");
    assert.equal(persisted.modelExplicit, true);

    const secondExecutor = new FakeExecutor((input) => ok(input, draft("# changed")));
    await runStack({
      ...options,
      executor: secondExecutor,
      resume: persisted,
      modelExplicit: true,
    });

    assert.deepEqual(secondExecutor.calls, []);
    assert.equal(loadRunState(options.projectDir, options.runId).modelExplicit, true);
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
    const approved = "# SPEC: user edited\n> Status: confirmed\n\nApproved content.\n";
    const secondExecutor = new FakeExecutor((input) => {
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, input.step.id === "plan" ? stackPlan() : review("pass"));
    });
    const result = await runStack({
      ...options,
      executor: secondExecutor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.stack?.phase, "implementing");
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /implementation stopped/);
    assert.deepEqual(secondExecutor.calls, ["plan", "plan-review", "implement-implement"]);
    if (result.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(result.state.stack.spec.hash, hash(approved));
    assert.equal(result.state.stack.approval.hash, hash(approved));
    assert.equal(fs.readFileSync(path.join(options.workDir, "SPEC.md"), "utf-8"), approved);
    assert.equal(loadRunState(options.projectDir, options.runId).stack?.phase, "implementing");
  });

  void it("persists and passes open questions accepted at approval", async () => {
    const firstExecutor = new FakeExecutor((input) =>
      ok(
        input,
        draft("# SPEC\n\n> Status: draft — ждёт подтверждения\n\nShip it.", ["Which DB?"]),
      ),
    );
    const options = baseOptions(firstExecutor);
    await runStack(options);

    const secondExecutor = new FakeExecutor((input) => {
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, input.step.id === "plan" ? stackPlan() : review("pass"));
    });
    const result = await runStack({
      ...options,
      executor: secondExecutor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    const runDir = runDirFor(options.projectDir, options.runId);
    assert.equal(
      fs.readFileSync(path.join(runDir, "questions.md"), "utf-8"),
      "# SPEC questions\n\n> Task: Build the example\n\n1. Which DB?\n",
    );
    assert.match(secondExecutor.inputs[0].prompt, /Which DB\?/);
    assert.match(secondExecutor.inputs[0].prompt, /как допущениями/);
    assert.match(secondExecutor.inputs[1].prompt, /открытыми вопросами/);
    assert.equal(result.state.stack?.phase, "implementing");
    assert.match(
      fs.readFileSync(path.join(options.workDir, "SPEC.md"), "utf-8"),
      /> Status: confirmed/,
    );
  });

  void it("rejects a SPEC changed after approval before any later phase runs", async () => {
    const executor = new FakeExecutor((input) => {
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(
        input,
        input.step.id === "discover" ? draft("# approved") : input.step.id === "plan" ? stackPlan() : review("pass"),
      );
    });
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
    assert.deepEqual(executor.calls, ["discover", "plan", "plan-review", "implement-implement"]);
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

    const executor = new FakeExecutor((input) => {
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, input.step.id === "plan" ? stackPlan("Accepted goal") : review("pass"));
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /implementation stopped/);
    assert.equal(result.state.stack?.phase, "implementing");
    assert.deepEqual(executor.calls, ["plan", "plan-review", "implement-implement"]);
    assert.deepEqual(result.state.steps.map((step) => step.role), ["architect", "planner", "reviewer", "implementer"]);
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

    for (const input of executor.inputs.filter((item) => item.step.agent !== agents.implementer)) {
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
      if (input.step.agent === agents.implementer) return stopImplementation(input);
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
    assert.equal(result.state.status, "failed");
    assert.deepEqual(executor.calls, ["plan", "plan-review", "plan", "plan-review", "implement-implement"]);
    assert.match(executor.inputs[2].prompt, /missing acceptance check/);
    assert.match(fs.readFileSync(path.join(options.workDir, "PLAN.md"), "utf-8"), /Revised goal/);

    // The canonical artifact is the latest attempt; the attempt it replaced
    // must survive under its own name, or the reason for the rework is lost.
    const runDir = runDirFor(options.projectDir, options.runId);
    assert.match(
      fs.readFileSync(path.join(runDir, "step-01-plan-attempt-1.md"), "utf-8"),
      /Initial goal/,
    );
    assert.match(
      fs.readFileSync(path.join(runDir, "step-02-plan-review-attempt-1.md"), "utf-8"),
      /changes_requested/,
    );
    assert.match(
      fs.readFileSync(path.join(runDir, "step-02-plan-review.md"), "utf-8"),
      /Verdict: pass/,
    );
    if (result.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(result.state.stack.planRework, 1);
    const plan = result.state.steps.find((step) => step.stepId === "plan");
    const reviewer = result.state.steps.find((step) => step.stepId === "plan-review");
    assert.equal(plan?.attempt, 2);
    assert.equal(plan?.priorCost, 0.001);
    assert.equal(reviewer?.attempt, 2);
    assert.equal(reviewer?.priorCost, 0.001);
    assert.equal(result.state.cost, 0.006);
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
    const executor = new FakeExecutor((input) => {
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, input.step.id === "plan" ? stackPlan() : review("pass"));
    });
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

    const resumeExecutor = new FakeExecutor((input) =>
      input.step.agent === agents.implementer ? stopImplementation(input) : ok(input, review("pass")),
    );
    const result = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(options.projectDir, options.runId),
    });

    assert.equal(result.state.stack?.phase, "implementing");
    assert.deepEqual(resumeExecutor.calls, ["plan-review", "implement-implement"]);
    assert.equal(result.state.steps.find((step) => step.stepId === "plan-review")?.attempt, 2);
  });

  void it("builds structured planner and reviewer prompts", () => {
    const planner = buildStackPlannerPrompt("Task", "# SPEC", "Verdict: changes_requested");
    assert.match(planner, /# SPEC/);
    assert.match(planner, /cards/);
    assert.match(planner, /dependsOn/);
    assert.match(planner, /changes_requested/);
    assert.match(planner, /SPEC\.md, PLAN\.md и plan\.json — runner-owned артефакты/);
    assert.match(planner, /Не включай их в diff карточек/);
    assert.match(planner, /не требуй их отсутствия, неизменности или чистого git status/);

    const reviewer = buildStackReviewerPrompt("# SPEC", "# PLAN", "a".repeat(64));
    assert.match(reviewer, /# SPEC/);
    assert.match(reviewer, /# PLAN/);
    assert.match(reviewer, /a{64}/);
    assert.match(reviewer, /changes_requested/);
  });
});

void describe("runStack cards, gate, verify and close", () => {
  void it("runs cards in order, gates before verify and writes close evidence", async () => {
    const dir = gitRepo("gate-runs.log\n");
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);

    const secondCard = { ...planCard("card-two", "Implement the second card"), dependsOn: ["card-one"] };
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan("Two cards", [planCard("card-one"), secondCard]));
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "card-one.txt"), "one\n", "utf-8");
      } else if (input.step.id === "verify-card-one") {
        assert.equal(fs.readFileSync(path.join(dir, "gate-runs.log"), "utf-8"), "xx");
      } else if (input.step.id === "implement-card-two") {
        fs.writeFileSync(path.join(dir, "card-two.txt"), "two\n", "utf-8");
      } else if (input.step.id === "verify-card-two") {
        assert.equal(fs.readFileSync(path.join(dir, "gate-runs.log"), "utf-8"), "xxx");
      } else if (input.step.id === "close") {
        assert.equal(fs.existsSync(path.join(dir, "card-one.txt")), true);
        assert.equal(fs.existsSync(path.join(dir, "card-two.txt")), true);
      }
      return ok(input, input.step.id === "close" ? "Documentation and invariants are current" : verifyVerdict("pass"));
    });
    const result = await runStack({
      ...options,
      executor,
      checks: [{ name: "trace", command: `node -e "require('fs').appendFileSync('gate-runs.log','x')"` }],
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded");
    assert.equal(result.state.stack?.phase, "closing");
    assert.equal(result.state.apply, undefined);
    assert.deepEqual(executor.calls, [
      "plan",
      "plan-review",
      "implement-card-one",
      "verify-card-one",
      "implement-card-two",
      "verify-card-two",
      "close",
    ]);
    assert.deepEqual(
      result.state.steps.map((step) => step.role),
      ["architect", "planner", "reviewer", "implementer", "verifier", "implementer", "verifier", "implementer"],
    );
    assert.equal(result.state.baseline?.status, "passed");
    for (const step of result.state.steps.filter((item) => item.role === "implementer")) {
      assert.equal(step.gate?.status, "passed");
    }
    assert.equal(fs.readFileSync(path.join(dir, "gate-runs.log"), "utf-8"), "xxxx");
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.ok(result.state.stack.closedAt);
    assert.match(result.state.stack.preCardFingerprint ?? "", /^[a-f0-9]{64}$/);

    const runDir = runDirFor(dir, options.runId);
    const verification = fs.readFileSync(path.join(runDir, "card-01-card-one-verification.md"), "utf-8");
    assert.match(verification, /Model: `test\/model#high`/);
    assert.match(verification, /Verdict: pass/);
    assert.match(verification, /Gate: \*\*passed\*\*/);
    assert.match(verification, /card-01-card-one-diff\.md/);
    const firstDiff = fs.readFileSync(path.join(runDir, "card-01-card-one-diff.md"), "utf-8");
    assert.match(firstDiff, /### untracked file: card-one\.txt/);
    assert.match(firstDiff, /\none\n/);
    assert.match(executor.inputs[3].prompt, /### untracked file: card-one\.txt/);
    assert.match(fs.readFileSync(path.join(runDir, "card-02-card-two-verification.md"), "utf-8"), /card-02-card-two-diff\.md/);
    const close = fs.readFileSync(path.join(runDir, "close-report.md"), "utf-8");
    assert.match(close, /\| 1 \| card-one \| pass \| passed \| test\/model#high \|/);
    assert.match(close, /\| 2 \| card-two \| pass \| passed \| test\/model#high \|/);
    assert.match(close, /Documentation and invariants are current/);
    assert.match(fs.readFileSync(path.join(runDir, "run.md"), "utf-8"), /Current card: 2\/2/);
    assert.match(fs.readFileSync(path.join(runDir, "run.md"), "utf-8"), /Closed at:/);
  });

  void it("does not count runner-owned SPEC and PLAN as an idle card change", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    const executor = new FakeExecutor((input) => {
      if (input.step.agent === agents.implementer) return ok(input, "Nothing to change");
      return ok(input, input.step.id === "plan" ? stackPlan() : review("pass"));
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.stack?.phase, "implementing");
    assert.match(result.state.error ?? "", /produced no changes/);
    assert.deepEqual(executor.calls, ["plan", "plan-review", "implement-implement"]);
    assert.equal(executor.calls.includes("verify-implement"), false);
    assert.equal(executor.calls.includes("close"), false);
    const persisted = loadRunState(dir, options.runId);
    if (persisted.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.match(persisted.stack.preCardFingerprint ?? "", /^[a-f0-9]{64}$/);
  });

  void it("persists interruption after a paid card attempt without verify or close", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    const controller = new AbortController();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      fs.writeFileSync(path.join(dir, "implementation.txt"), "partial\n", "utf-8");
      controller.abort();
      return ok(input, "partial implementation");
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      signal: controller.signal,
    });

    assert.equal(result.state.status, "interrupted");
    assert.equal(result.state.stack?.phase, "implementing");
    assert.equal(result.state.steps.at(-1)?.status, "failed");
    assert.equal(executor.calls.includes("verify-implement"), false);
    assert.equal(executor.calls.includes("close"), false);
    assert.equal(result.state.apply, undefined);
    assert.equal(loadRunState(dir, options.runId).status, "interrupted");
  });

  void it("keeps gate retry separate from verifier rework and carries attempt cost", async () => {
    const dir = gitRepo("armed\npassed\n");
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    let implementCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implementCalls++;
        if (implementCalls === 2) {
          const pending = loadRunState(dir, options.runId).steps.find(
            (step) => step.stepId === "implement-implement",
          );
          assert.equal(pending?.status, "failed");
          assert.equal(pending?.error, "gate retry attempt pending");
        }
        fs.writeFileSync(
          path.join(dir, "implementation.txt"),
          implementCalls === 1 ? "first\n" : "first\nsecond\n",
          "utf-8",
        );
        fs.writeFileSync(path.join(dir, "armed"), "ready\n", "utf-8");
      }
      return ok(input, input.step.id === "close" ? "Closed" : verifyVerdict("pass"));
    });
    const result = await runStack({
      ...options,
      executor,
      checks: [{
        name: "armed-check",
        command: `node -e "const fs=require('fs');if(fs.existsSync('armed')&&!fs.existsSync('passed')){fs.writeFileSync('passed','x');process.exit(1)}"`,
      }],
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded");
    assert.equal(implementCalls, 2);
    assert.match(executor.inputs[3].prompt, /Gate retry feedback/);
    assert.match(executor.inputs[3].prompt, /Status: failed/);
    const implement = result.state.steps.find((step) => step.stepId === "implement-implement");
    assert.equal(implement?.attempt, 2);
    assert.equal(implement?.priorCost, 0.001);
    assert.equal(implement?.gate?.status, "passed");
    const runDir = runDirFor(dir, options.runId);
    const firstAttemptArtifact = path.join(runDir, "step-03-implement-implement-attempt-1.md");
    assert.ok(fs.existsSync(firstAttemptArtifact), fs.readdirSync(runDir).join("\n"));
    assert.match(
      fs.readFileSync(firstAttemptArtifact, "utf-8"),
      /\*\*failed\*\* `armed-check`/,
    );
  });

  void it("returns verifier findings to the same card once and then closes", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    let implementCalls = 0;
    let verifyCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implementCalls++;
        if (implementCalls === 2) {
          const pending = loadRunState(dir, options.runId).steps.find(
            (step) => step.stepId === "implement-implement",
          );
          assert.equal(pending?.status, "failed");
          assert.equal(pending?.error, "card rework attempt pending");
        }
        fs.writeFileSync(path.join(dir, "implementation.txt"), `${implementCalls}\n`, "utf-8");
      } else if (input.step.id === "verify-implement") {
        verifyCalls++;
        return ok(input, verifyVerdict(verifyCalls === 1 ? "changes_requested" : "pass"));
      }
      return ok(input, "Closed without additional docs changes");
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.deepEqual(executor.calls, [
      "plan",
      "plan-review",
      "implement-implement",
      "verify-implement",
      "implement-implement",
      "verify-implement",
      "close",
    ]);
    assert.match(executor.inputs[4].prompt, /Rework verifier findings/);
    assert.match(executor.inputs[4].prompt, /misses an acceptance check/);
    const implement = result.state.steps.find((step) => step.stepId === "implement-implement");
    assert.equal(implement?.attempt, 2);
    assert.equal(implement?.priorCost, 0.001);
    const runDir = runDirFor(dir, options.runId);
    assert.match(
      fs.readFileSync(path.join(runDir, "step-04-verify-implement-attempt-1.md"), "utf-8"),
      /Verdict: changes_requested/,
    );
  });

  void it("blocks a second verifier changes_requested without close", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    let implementCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implementCalls++;
        fs.writeFileSync(path.join(dir, "implementation.txt"), `${implementCalls}\n`, "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") return ok(input, verifyVerdict("changes_requested"));
      return ok(input, "must not close");
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.equal(result.state.stack?.phase, "verifying");
    assert.match(result.state.error ?? "", /card rework limit reached/);
    assert.equal(implementCalls, 2);
    assert.equal(executor.calls.includes("close"), false);
    assert.equal(result.state.apply, undefined);
  });

  void it("fails closed on blocked or invalid verifier output", async () => {
    for (const output of [verifyVerdict("blocked"), "Looks good to me"]) {
      const dir = gitRepo();
      const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
      const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
      await runStack(options);
      const executor = new FakeExecutor((input) => {
        if (input.step.id === "plan") return ok(input, stackPlan());
        if (input.step.id === "plan-review") return ok(input, review("pass"));
        if (input.step.id === "implement-implement") {
          fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
          return ok(input, "implemented");
        }
        if (input.step.id === "verify-implement") return ok(input, output);
        return ok(input, "must not close");
      });
      const result = await runStack({
        ...options,
        executor,
        resume: loadRunState(dir, options.runId),
        approveSpec: true,
      });
      assert.equal(result.state.stack?.phase, "verifying");
      assert.equal(executor.calls.includes("close"), false);
      if (output === "Looks good to me") {
        assert.equal(result.state.status, "failed");
        assert.match(result.state.error ?? "", /invalid verdict/);
      } else {
        assert.equal(result.state.status, "blocked");
        assert.match(result.state.error ?? "", /Verdict: blocked/);
      }
    }
  });

  void it("initializes a legacy C4 implementing checkpoint without card metadata", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    const boundaryExecutor = new FakeExecutor((input) => {
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, input.step.id === "plan" ? stackPlan() : review("pass"));
    });
    await runStack({
      ...options,
      executor: boundaryExecutor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    const legacy = loadRunState(dir, options.runId);
    legacy.steps = legacy.steps.filter((step) => step.role !== "implementer");
    legacy.status = "blocked";
    legacy.error = "stack implementation is not implemented yet (C5)";
    if (legacy.stack?.phase !== "implementing") assert.fail("expected implementing checkpoint");
    delete legacy.stack.currentCard;
    delete legacy.stack.cardRework;
    delete legacy.stack.cardPlanRework;
    delete legacy.stack.verifiedPlanHash;
    delete legacy.stack.gateAttempt;
    delete legacy.stack.preCardFingerprint;
    delete legacy.stack.reworkFeedback;
    delete legacy.stack.gateFeedback;
    fs.writeFileSync(
      path.join(runDirFor(dir, options.runId), "run.json"),
      `${JSON.stringify(legacy, null, 2)}\n`,
      "utf-8",
    );

    const resumeExecutor = new FakeExecutor((input) => {
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
      }
      return ok(input, input.step.id === "verify-implement" ? verifyVerdict("pass") : "Closed");
    });
    const result = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(resumeExecutor.calls, ["implement-implement", "verify-implement", "close"]);
  });

  void it("resumes verification without repeating a gated implementation", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    const firstExecutor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      return { ...ok(input, ""), status: "failed", error: "verifier provider failed" };
    });
    const first = await runStack({
      ...options,
      executor: firstExecutor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(first.state.status, "failed");
    assert.equal(first.state.stack?.phase, "verifying");

    const resumeExecutor = new FakeExecutor((input) =>
      ok(input, input.step.id === "verify-implement" ? verifyVerdict("pass") : "Closed"),
    );
    const result = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(resumeExecutor.calls, ["verify-implement", "close"]);
    const verify = result.state.steps.find((step) => step.stepId === "verify-implement");
    assert.equal(verify?.attempt, 2);
    assert.equal(verify?.priorCost, 0.001);
    assert.equal(result.state.cost, 0.007);
  });

  void it("resumes a failed close without repeating accepted cards", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    const firstExecutor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") return ok(input, verifyVerdict("pass"));
      return { ...ok(input, ""), status: "failed", error: "close provider failed" };
    });
    const first = await runStack({
      ...options,
      executor: firstExecutor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(first.state.status, "failed");
    assert.equal(first.state.stack?.phase, "closing");

    const resumeExecutor = new FakeExecutor((input) => ok(input, "Closed on resume"));
    const result = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(result.state.status, "succeeded");
    assert.deepEqual(resumeExecutor.calls, ["close"]);
    const close = result.state.steps.find((step) => step.stepId === "close");
    assert.equal(close?.attempt, 2);
    assert.equal(close?.priorCost, 0.001);
    assert.equal(result.state.cost, 0.007);
    assert.match(fs.readFileSync(path.join(runDirFor(dir, options.runId), "close-report.md"), "utf-8"), /Closed on resume/);
  });

  void it("rejects a PLAN changed by implementation before verification", async () => {
    const dir = gitRepo();
    const discoverExecutor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(discoverExecutor, { projectDir: dir, workDir: dir });
    await runStack(options);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        fs.appendFileSync(path.join(dir, "PLAN.md"), "Tampered by implementation.\n", "utf-8");
      }
      return ok(input, verifyVerdict("pass"));
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.equal(result.state.stack?.phase, "implementing");
    assert.match(result.state.error ?? "", /PLAN.md hash changed/);
    assert.equal(executor.calls.includes("verify-implement"), false);
    assert.equal(executor.calls.includes("close"), false);
    assert.throws(() => assertStackDocumentsUnchanged(result.state), /PLAN.md hash changed/);
  });

  void it("builds card, verifier and close prompts with their distinct contracts", () => {
    const card = planCard("example");
    const implement = buildStackImplementPrompt("Task", "# SPEC", "# PLAN", card, 0, "Verdict: changes_requested");
    assert.match(implement, /Текущая карточка 1/);
    assert.match(implement, /Rework verifier findings/);
    assert.match(implement, /Не меняй SPEC.md/);

    const verifier = buildStackVerifierPrompt("# SPEC", "# PLAN", card, 0, "### git diff", {
      status: "passed",
      checks: [],
      durationMs: 1,
    });
    assert.match(verifier, /Только чтение/);
    assert.match(verifier, /### git diff/);
    assert.match(verifier, /Status: passed/);
    assert.match(verifier, /changes_requested/);

    const reworkPlan = buildStackCardPlanPrompt("Task", "# SPEC", "# PLAN", card, 0, "Verdict: changes_requested\nDefect: plan");
    assert.match(reworkPlan, /Измени ровно одну карточку/);
    assert.match(reworkPlan, /"defect":"spec"/);
    assert.match(reworkPlan, /Defect: plan/);

    const reworkReview = buildStackCardReviewPrompt("# SPEC", "# PLAN", card, 0, "Defect: plan");
    assert.match(reworkReview, /проверяешь только пересмотренную карточку/);
    assert.match(reworkReview, /defect=plan/);

    const close = buildStackClosePrompt("Task", "# SPEC", "# PLAN", "Verdict: pass", "### git diff");
    assert.match(close, /Evidence принятых карточек/);
    assert.match(close, /close не требует обязательного diff/);
  });
});

void describe("assertSingleCardRevision", () => {
  function plan(cards: StackPlanCard[] = [planCard("one"), planCard("two")], goal = "Goal"): StackPlan {
    return JSON.parse(stackPlan(goal, cards)) as StackPlan;
  }

  void it("accepts exactly one changed card", () => {
    const before = plan();
    const after = plan([planCard("one"), { ...planCard("two"), what: "A revised card" }]);
    assert.doesNotThrow(() => assertSingleCardRevision(before, after, 1));
  });

  void it("rejects goal, order, count and unrelated changes", () => {
    const before = plan();
    assert.throws(
      () => assertSingleCardRevision(before, plan([planCard("one"), planCard("two")], "Other"), 1),
      /plan goal/,
    );
    assert.throws(
      () => assertSingleCardRevision(before, plan([planCard("two"), planCard("one")]), 1),
      /card 1 id/,
    );
    assert.throws(
      () => assertSingleCardRevision(before, plan([planCard("one")]), 0),
      /number of cards/,
    );
    assert.throws(
      () =>
        assertSingleCardRevision(
          before,
          plan([{ ...planCard("one"), what: "unrelated" }, { ...planCard("two"), what: "target" }]),
          1,
        ),
      /unrelated card "one"/,
    );
    assert.throws(() => assertSingleCardRevision(before, plan(), 1), /unchanged/);
  });

  void it("accepts a legacy rework where the planner tags untouched cards", () => {
    const before = plan();
    const after = plan([
      { ...planCard("one"), kind: "exploratory" },
      { ...planCard("two"), what: "A revised card" },
    ]);
    assert.doesNotThrow(() => assertSingleCardRevision(before, after, 1));
    const merged = mergeSingleCardRevision(before, after, 1);
    assert.equal(merged.cards[0].kind, undefined);
    assert.equal(merged.cards[1].what, "A revised card");
    assert.equal(merged.cards[0].id, "one");
  });

  void it("accepts a kind-only reclassification of the target card", () => {
    const before = plan([mechanicalCard("one"), planCard("two")]);
    const after = plan([{ ...mechanicalCard("one"), kind: "exploratory" }, planCard("two")]);
    assert.doesNotThrow(() => assertSingleCardRevision(before, after, 0));
  });
});

void describe("runStack defect routing", () => {
  async function discover(dir: string): Promise<RunStackOptions> {
    const options = baseOptions(new FakeExecutor((input) => ok(input, draft())), {
      projectDir: dir,
      workDir: dir,
    });
    await runStack(options);
    return options;
  }

  void it("routes a plan defect to one planner revision and re-verifies the card", async () => {
    const dir = gitRepo();
    const options = await discover(dir);
    let implementCalls = 0;
    let verifyCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implementCalls++;
        if (implementCalls === 1) fs.writeFileSync(path.join(dir, "implementation.txt"), "old card\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") {
        verifyCalls++;
        return ok(
          input,
          verifyVerdict(
            verifyCalls === 1 ? "changes_requested" : "pass",
            "The card requires work outside the SPEC",
            verifyCalls === 1 ? "plan" : "none",
          ),
        );
      }
      if (input.step.id === "card-plan-implement") return ok(input, revisedPlan());
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(executor.calls.filter((id) => id === "card-plan-implement").length, 1);
    assert.equal(executor.calls.filter((id) => id === "card-plan-review-implement").length, 1);
    assert.equal(implementCalls, 2);
    assert.equal(verifyCalls, 2);
    assert.equal(executor.calls.includes("close"), true);
    const plannerInput = executor.inputs.find((input) => input.step.id === "card-plan-implement");
    assert.match(plannerInput?.prompt ?? "", /Измени ровно одну карточку/);
    assert.match(plannerInput?.prompt ?? "", /defect: plan/i);
    assert.equal(result.state.stack?.phase, "closing");
  });

  void it("blocks a second plan defect on the same card without a second planner", async () => {
    const dir = gitRepo();
    const options = await discover(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implementation\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") {
        return ok(input, verifyVerdict("changes_requested", "Still a bad card", "plan"));
      }
      if (input.step.id === "card-plan-implement") return ok(input, revisedPlan());
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /card plan rework limit reached/);
    assert.equal(executor.calls.filter((id) => id === "card-plan-implement").length, 1);
    assert.equal(executor.calls.includes("close"), false);
  });

  void it("blocks verifier spec and environment defects without planner or implementer", async () => {
    for (const defect of ["spec", "environment"] as const) {
      const dir = gitRepo();
      const options = await discover(dir);
      let implementCalls = 0;
      const executor = new FakeExecutor((input) => {
        if (input.step.id === "plan") return ok(input, stackPlan());
        if (input.step.id === "plan-review") return ok(input, review("pass"));
        if (input.step.id === "implement-implement") {
          implementCalls++;
          fs.writeFileSync(path.join(dir, "implementation.txt"), "implementation\n", "utf-8");
          return ok(input, "implemented");
        }
        if (input.step.id === "verify-implement") {
          return ok(
            input,
            defect === "spec"
              ? verifyVerdict("changes_requested", "A spec conflict", "spec")
              : verifyVerdict("blocked", "Gate evidence is missing", "environment"),
          );
        }
        return ok(input, "must not run");
      });

      const result = await runStack({
        ...options,
        executor,
        resume: loadRunState(dir, options.runId),
        approveSpec: true,
      });

      assert.equal(result.state.status, "blocked");
      assert.match(
        result.state.error ?? "",
        defect === "spec" ? /card verify defect: spec/ : /Defect: environment/,
      );
      assert.equal(implementCalls, 1);
      assert.equal(executor.calls.some((id) => id.startsWith("card-plan")), false);
      assert.equal(executor.calls.includes("close"), false);
    }
  });

  void it("rejects a planner that changes the goal and keeps the accepted plan", async () => {
    const dir = gitRepo();
    const options = await discover(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implementation\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") {
        return ok(input, verifyVerdict("changes_requested", "Bad card", "plan"));
      }
      if (input.step.id === "card-plan-implement") {
        const card = { ...planCard("implement"), what: "Revised" };
        return ok(input, stackPlan("A different goal", [card]));
      }
      return ok(input, "must not run");
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /changed the plan goal/);
    assert.equal(executor.calls.includes("card-plan-review-implement"), false);
    assert.doesNotThrow(() => assertStackDocumentsUnchanged(result.state));
  });

  void it("routes an implementer BLOCKED report through the planner", async () => {
    const dir = gitRepo();
    const options = await discover(dir);
    let implementCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implementCalls++;
        if (implementCalls === 1) return ok(input, blockedReport());
        fs.writeFileSync(path.join(dir, "implementation.txt"), "standard library\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "card-plan-implement") return ok(input, revisedPlan());
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      if (input.step.id === "verify-implement") return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(implementCalls, 2);
    assert.equal(executor.calls.filter((id) => id === "card-plan-implement").length, 1);
    const plannerInput = executor.inputs.find((input) => input.step.id === "card-plan-implement");
    assert.match(plannerInput?.prompt ?? "", /defect: plan/);
  });

  void it("resumes replanning without paying the planner twice", async () => {
    const dir = gitRepo();
    const options = await discover(dir);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implementation\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") {
        return ok(input, verifyVerdict("changes_requested", "Bad card", "plan"));
      }
      if (input.step.id === "card-plan-implement") return ok(input, revisedPlan());
      if (input.step.id === "card-plan-review-implement") {
        return { ...ok(input, ""), status: "failed", error: "reviewer provider failed" };
      }
      return ok(input, "must not run");
    });
    const failed = await runStack({
      ...options,
      executor: first,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(failed.state.status, "failed");
    assert.equal(failed.state.stack?.phase, "replanning");
    assert.equal(first.calls.filter((id) => id === "card-plan-implement").length, 1);

    const second = new FakeExecutor((input) => {
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") return ok(input, "implemented");
      if (input.step.id === "verify-implement") return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const resumed = await runStack({
      ...options,
      executor: second,
      resume: loadRunState(dir, options.runId),
    });

    assert.equal(resumed.state.status, "succeeded", resumed.state.error ?? "unexpected status");
    assert.deepEqual(second.calls, [
      "card-plan-review-implement",
      "implement-implement",
      "verify-implement",
      "close",
    ]);
  });

  void it("blocks an implementer SPEC report without planner", async () => {
    const dir = gitRepo();
    const options = await discover(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") return ok(input, blockedReport("implement", "spec"));
      return ok(input, "must not run");
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /Implementer blocked card implement/);
    assert.equal(executor.calls.some((id) => id.startsWith("card-plan")), false);
    assert.equal(executor.calls.includes("verify-implement"), false);
  });
});

void describe("runStack implementer split", () => {
  async function startedRun(dir: string): Promise<RunStackOptions> {
    const options = baseOptions(new FakeExecutor((input) => ok(input, draft())), {
      projectDir: dir,
      workDir: dir,
    });
    const first = await runStack(options);
    assert.equal(first.state.status, "waiting");
    return options;
  }

  void it("routes mechanical cards to the local agent and others to the paid one", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [
      mechanicalCard("mech"),
      { ...planCard("explore"), kind: "exploratory" },
      planCard("legacy"),
    ]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id.startsWith("implement-")) {
        fs.writeFileSync(path.join(dir, `${input.step.id}.txt`), "implemented\n", "utf-8");
        return { ...ok(input, "implemented"), model: input.step.model ?? "test/model#high" };
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    const implement = executor.inputs.filter((input) => input.step.id.startsWith("implement-"));
    assert.deepEqual(
      implement.map((input) => [input.step.id, input.step.agent]),
      [
        ["implement-mech", "implementer-local"],
        ["implement-explore", "implementer"],
        ["implement-legacy", "implementer"],
      ],
    );
    const artifact = fs.readFileSync(
      path.join(runDirFor(dir, options.runId), "card-01-mech-diff.md"),
      "utf-8",
    );
    assert.match(artifact, /Implementer: `implementer-local`/);
    assert.match(artifact, /Model: `bonsai\/bonsai#xhigh`/);
  });

  void it("escalates one local block, checkpoints the paid call and carries feedback", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    let pendingState: RunState | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        pendingState = loadRunState(dir, options.runId);
        fs.writeFileSync(path.join(dir, "paid.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(
      executor.inputs.filter((input) => input.step.id === "implement-mech").length,
      2,
    );
    assert.equal(pendingState?.stack?.phase, "implementing");
    assert.equal(
      pendingState?.stack?.phase === "implementing" ? pendingState.stack.cardEscalated : undefined,
      true,
    );
    const pendingStep = pendingState?.steps.find((step) => step.stepId === "implement-mech");
    assert.equal(pendingStep?.status, "failed");
    assert.equal(pendingStep?.error, "escalation pending");
    const paid = executor.inputs.filter((input) => input.step.id === "implement-mech").at(-1);
    assert.match(paid?.prompt ?? "", /Escalation feedback/);
    assert.match(paid?.prompt ?? "", /required package is absent/);
    const escalationArtifact = fs.readFileSync(
      path.join(runDirFor(dir, options.runId), "step-03-implement-mech-escalation-pending.md"),
      "utf-8",
    );
    assert.match(escalationArtifact, /escalation pending/);
  });

  void it("resumes an escalation without calling the local agent again", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        return { ...ok(input, ""), status: "failed", error: "paid provider failed" };
      }
      return ok(input, "must not run");
    });
    const failed = await runStack({
      ...options,
      agents: localAgents,
      executor: first,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(failed.state.status, "failed");
    assert.equal(failed.state.stack?.phase, "implementing");
    const failedStack = failed.state.stack;
    assert.equal(
      failedStack?.phase === "implementing" ? failedStack.cardEscalated : undefined,
      true,
    );

    const second = new FakeExecutor((input) => {
      if (input.step.id === "implement-mech") {
        fs.writeFileSync(path.join(dir, "paid.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const resumed = await runStack({
      ...options,
      agents: localAgents,
      executor: second,
      resume: loadRunState(dir, options.runId),
    });

    assert.equal(resumed.state.status, "succeeded", resumed.state.error ?? "unexpected status");
    assert.equal(second.calls.includes("implement-mech"), true);
    assert.equal(
      second.inputs.some(
        (input) => input.step.id === "implement-mech" && input.step.agent === "implementer-local",
      ),
      false,
    );
  });

  void it("gives the paid implementer a fresh gate retry after a local escalation", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    let localCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          localCalls++;
          if (localCalls === 1) {
            fs.writeFileSync(path.join(dir, "local.txt"), "local\n", "utf-8");
            return ok(input, "local attempt");
          }
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        const paidCalls = executor.inputs.filter(
          (item) => item.step.id === "implement-mech" && item.step.agent === "implementer",
        ).length;
        fs.writeFileSync(path.join(dir, `paid-${paidCalls}.txt`), "paid\n", "utf-8");
        return ok(input, "paid attempt");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      checks: [{ name: "paid-second-attempt", command: "test -f paid-2.txt" }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(localCalls, 2);
    assert.equal(
      executor.inputs.filter(
        (input) => input.step.id === "implement-mech" && input.step.agent === "implementer",
      ).length,
      2,
    );
  });

  void it("does not fail the paid call for an empty diff after a local attempt", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          fs.writeFileSync(path.join(dir, "local.txt"), "local\n", "utf-8");
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        return ok(input, "accepted the local diff");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(
      executor.calls.filter((id) => id === "implement-mech").length,
      2,
    );
  });

  void it("routes a paid needs-exploration report to one plan rework", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    const revised = stackPlan("Build the example", [
      { ...mechanicalCard("mech"), kind: "exploratory" },
    ]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        if (!executor.calls.includes("card-plan-mech")) {
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        fs.writeFileSync(path.join(dir, "paid.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "card-plan-mech") return ok(input, revised);
      if (input.step.id === "card-plan-review-mech") return ok(input, review("pass"));
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(executor.calls.filter((id) => id === "card-plan-mech").length, 1);
    assert.equal(executor.calls.filter((id) => id === "implement-mech").length, 3);
  });

  void it("sends a mechanical verify failure to the paid implementer", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    let verifies = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        const name = input.step.agent === "implementer-local" ? "local" : "paid";
        fs.writeFileSync(path.join(dir, `${name}.txt`), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-mech") {
        verifies++;
        return ok(input, verifies === 1 ? verifyVerdict("changes_requested", "Bad", "code") : verifyVerdict("pass"));
      }
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    const implement = executor.inputs.filter((input) => input.step.id === "implement-mech");
    assert.deepEqual(implement.map((input) => input.step.agent), ["implementer-local", "implementer"]);
  });

  void it("fails at planning when a mechanical card has no local agent or model", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    const noAgent = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      return ok(input, "must not run");
    });
    const failed = await runStack({
      ...options,
      executor: noAgent,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(failed.state.status, "failed");
    assert.match(failed.state.error ?? "", /implementer-local.*not available/);
    assert.equal(noAgent.calls.includes("plan-review"), false);
    assert.equal(fs.existsSync(path.join(dir, "plan.json")), false);

    const noModel = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      return ok(input, "Closed");
    });
    const modelFailure = await runStack({
      ...options,
      agents: { ...agents, implementerLocal: "implementer-local" },
      executor: noModel,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(modelFailure.state.status, "failed");
    assert.match(modelFailure.state.error ?? "", /has no model/);

    const explicit = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      return { ...ok(input, ""), status: "failed", error: "stop after review" };
    });
    const explicitRun = await runStack({
      ...options,
      agents: { ...agents, implementerLocal: "implementer-local" },
      executor: explicit,
      modelExplicit: true,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(explicit.calls.includes("plan-review"), true);
    assert.notEqual(explicitRun.state.error, modelFailure.state.error);
  });

  void it("checks A4 again on a plan_review and implementing resume", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    const reviewFailure = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return { ...ok(input, ""), status: "failed", error: "review failed" };
      return ok(input, "must not run");
    });
    const atReview = await runStack({
      ...options,
      agents: localAgents,
      executor: reviewFailure,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(atReview.state.stack?.phase, "plan_review");

    const resumeReview = new FakeExecutor((input) => ok(input, "must not run"));
    const reviewBlocked = await runStack({
      ...options,
      executor: resumeReview,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(reviewBlocked.state.status, "failed");
    assert.match(reviewBlocked.state.error ?? "", /implementer-local.*not available/);
    assert.equal(resumeReview.calls.includes("plan-review"), false);

    const implementFailure = new FakeExecutor((input) => {
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        return { ...ok(input, ""), status: "failed", error: "local provider failed" };
      }
      return ok(input, "must not run");
    });
    const atImplement = await runStack({
      ...options,
      agents: localAgents,
      executor: implementFailure,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(atImplement.state.stack?.phase, "implementing");

    const resumeImplement = new FakeExecutor((input) => ok(input, "must not run"));
    const implementBlocked = await runStack({
      ...options,
      executor: resumeImplement,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(implementBlocked.state.status, "failed");
    assert.match(implementBlocked.state.error ?? "", /implementer-local.*not available/);
    assert.equal(resumeImplement.calls.includes("implement-mech"), false);
  });

  void it("repairs a stale plan mirror from the checkpoint route", async () => {
    const dir = gitRepo();
    const options = await startedRun(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech")]);
    const failedLocal = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        return { ...ok(input, ""), status: "failed", error: "local provider failed" };
      }
      return ok(input, "must not run");
    });
    await runStack({
      ...options,
      agents: localAgents,
      executor: failedLocal,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    const runFile = path.join(runDirFor(dir, options.runId), "run.json");
    const raw = JSON.parse(fs.readFileSync(runFile, "utf-8")) as {
      plan: Array<{ agent: string }>;
    };
    raw.plan[0].agent = "implementer";
    fs.writeFileSync(runFile, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");

    const resumed = new FakeExecutor((input) => {
      if (input.step.id === "implement-mech") {
        fs.writeFileSync(path.join(dir, "paid.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const result = await runStack({
      ...options,
      agents: localAgents,
      executor: resumed,
      resume: loadRunState(dir, options.runId),
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    const implement = resumed.inputs.find((input) => input.step.id === "implement-mech");
    assert.equal(implement?.step.agent, "implementer-local");
    assert.equal(result.state.plan?.[0].agent, "implementer-local");
  });
});

void describe("runStack card ceiling", () => {
  async function started(dir: string): Promise<RunStackOptions> {
    const options = baseOptions(new FakeExecutor((input) => ok(input, draft())), {
      projectDir: dir,
      workDir: dir,
    });
    const first = await runStack(options);
    assert.equal(first.state.status, "waiting");
    return options;
  }

  function cards(count: number): StackPlanCard[] {
    return Array.from({ length: count }, (_, index) => planCard(`card-${index + 1}`));
  }

  function flow(dir: string, planText: () => string): FakeExecutor {
    return new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, planText());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id.startsWith("implement-")) {
        fs.writeFileSync(path.join(dir, `${input.step.id}.txt`), "x\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "closed");
    });
  }

  void it("turns too many cards into one plan rework instead of a failed run", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    let plannerCalls = 0;
    const executor = flow(dir, () => {
      plannerCalls++;
      return plannerCalls === 1
        ? stackPlan("Nine cards", cards(9))
        : stackPlan("Two cards", [planCard("card-1"), planCard("card-2")]);
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(plannerCalls, 2);
    const secondPrompt = executor.inputs.filter((input) => input.step.id === "plan")[1]?.prompt ?? "";
    assert.match(secondPrompt, /9 карточек при потолке 8/);
    assert.match(secondPrompt, /Объедини связанные карточки/);
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.equal(result.state.stack.planRework, 0);
    assert.equal(
      result.state.stack.planLimitRework,
      true,
      "the card-limit rework must not consume the reviewer rework budget",
    );
  });

  void it("keeps the reviewer plan rework after a card-limit rework", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    let plannerCalls = 0;
    let reviews = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        plannerCalls++;
        return ok(
          input,
          plannerCalls === 1 ? stackPlan("Nine cards", cards(9)) : stackPlan("One card", [planCard("card-1")]),
        );
      }
      if (input.step.id === "plan-review") {
        reviews++;
        return ok(input, reviews === 1 ? review("changes_requested") : review("pass"));
      }
      if (input.step.id.startsWith("implement-")) {
        fs.writeFileSync(path.join(dir, `${input.step.id}.txt`), "x\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "closed");
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(plannerCalls, 3);
    assert.equal(reviews, 2);
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.equal(result.state.stack.planRework, 1);
  });

  void it("blocks on the second plan that still exceeds the ceiling", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = flow(dir, () => stackPlan("Nine cards", cards(9)));

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /plan rework limit reached/);
    assert.equal(
      executor.inputs.filter((input) => input.step.id === "plan").length,
      2,
    );
  });
});

void describe("runStack agent budgets", () => {
  async function started(dir: string): Promise<RunStackOptions> {
    const options = baseOptions(new FakeExecutor((input) => ok(input, draft())), {
      projectDir: dir,
      workDir: dir,
    });
    const first = await runStack(options);
    assert.equal(first.state.status, "waiting");
    return options;
  }

  function flowExecutor(
    dir: string,
    config: {
      cards?: number;
      implementCost?: number;
      closeCost?: number;
      implement?: (input: ExecutorInput) => StepExecution;
    } = {},
  ): FakeExecutor {
    const cards =
      (config.cards ?? 2) === 1
        ? [planCard("card-one")]
        : [planCard("card-one"), { ...planCard("card-two"), dependsOn: ["card-one"] }];
    return new FakeExecutor((input) => {
      const known = (result: StepExecution) => ({ ...result, costKnown: true });
      if (input.step.id === "plan") return known(ok(input, stackPlan("Cards", cards)));
      if (input.step.id === "plan-review") return known(ok(input, review("pass")));
      if (input.step.id.startsWith("implement-")) {
        if (config.implement) return config.implement(input);
        fs.writeFileSync(path.join(dir, `${input.step.id}.txt`), "x\n", "utf-8");
        return known(ok(input, "implemented", config.implementCost ?? 0));
      }
      if (input.step.id.startsWith("verify-")) return known(ok(input, verifyVerdict("pass")));
      return known(ok(input, "closed", config.closeCost ?? 0));
    });
  }

  function implementerBudget(limit: number) {
    return (agent: string) => (agent === "implementer" ? { maxCost: limit } : undefined);
  }

  void it("stops before the next session when the agent budget is spent", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = flowExecutor(dir, { implementCost: 0.2, closeCost: 0.2 });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor: implementerBudget(0.3),
    });

    assert.equal(result.state.status, "failed");
    assert.match(
      result.state.error ?? "",
      /agent budget reached before close: implementer ~\$0\.4000 >= \$0\.3000/,
    );
    assert.equal(executor.calls.includes("close"), false);
    assert.deepEqual(result.state.stack?.agentUsage?.implementer, {
      cost: 0.4,
      costKnown: true,
      sessions: 2,
    });
    assert.match(
      fs.readFileSync(path.join(runDirFor(dir, options.runId), "run.md"), "utf-8"),
      /agent budget/,
    );
  });

  void it("applies the lower agent cap even when the run cap is higher", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = flowExecutor(dir, { implementCost: 0.1 });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      maxCost: 0.25,
      budgetFor: implementerBudget(0.1),
    });

    assert.equal(result.state.status, "failed");
    assert.match(
      result.state.error ?? "",
      /agent budget reached before implement-card-two: implementer ~\$0\.1000 >= \$0\.1000/,
    );
    assert.equal(executor.calls.includes("implement-card-two"), false);
  });

  void it("stops when the agent cost is unknown", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = flowExecutor(dir, {
      cards: 1,
      implement: (input) => {
        fs.writeFileSync(path.join(dir, "card.txt"), "x\n", "utf-8");
        return { ...ok(input, "implemented", 0.05), costKnown: false };
      },
    });

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor: implementerBudget(1),
    });

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /agent cost is unknown for implementer/);
    assert.equal(executor.calls.includes("close"), false);
    assert.equal(result.state.stack?.agentUsage?.implementer?.costKnown, false);
  });

  void it("counts sessions and stops before the extended limit", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = flowExecutor(dir, {});

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor: (agent) => (agent === "implementer" ? { maxSteps: 2 } : undefined),
    });

    assert.equal(result.state.status, "failed");
    assert.match(
      result.state.error ?? "",
      /agent step limit reached before close: implementer 2 >= 2/,
    );
    assert.equal(executor.calls.includes("close"), false);
  });

  void it("does not count a session that failed before it opened", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const failed = flowExecutor(dir, {
      cards: 1,
      implementCost: 0.1,
      implement: (input) => ({
        ...ok(input, "", 0),
        sessionID: "",
        status: "failed",
        text: "",
        transcript: "",
        error: "build: workspace does not exist: gone",
        costKnown: true,
      }),
    });

    const first = await runStack({
      ...options,
      executor: failed,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor: implementerBudget(0.5),
    });

    assert.equal(first.state.status, "failed");
    assert.match(first.state.error ?? "", /workspace does not exist/);
    assert.equal(first.state.stack?.agentUsage?.implementer, undefined);

    const retry = flowExecutor(dir, { cards: 1, implementCost: 0.1, closeCost: 0.1 });
    const resumed = await runStack({
      ...options,
      executor: retry,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor: implementerBudget(0.5),
    });

    assert.equal(resumed.state.status, "succeeded", resumed.state.error ?? "unexpected status");
    assert.ok(retry.calls.includes("implement-card-one"));
    assert.ok(retry.calls.includes("close"));
  });

  void it("keeps a budget stop deterministic on resume", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = flowExecutor(dir, { implementCost: 0.2, closeCost: 0.2 });
    const budgetFor = implementerBudget(0.3);

    const stopped = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor,
    });
    assert.equal(stopped.state.status, "failed");

    const resumedExecutor = flowExecutor(dir, { implementCost: 0.2, closeCost: 0.2 });
    const resumed = await runStack({
      ...options,
      executor: resumedExecutor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor,
    });

    assert.equal(resumed.state.status, "failed");
    assert.match(resumed.state.error ?? "", /agent budget reached before close/);
    assert.deepEqual(resumedExecutor.calls, []);
  });

  void it("rebuilds agent usage from a legacy checkpoint and warns", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const pathToState = path.join(runDirFor(dir, options.runId), "run.json");
    const legacy = JSON.parse(fs.readFileSync(pathToState, "utf-8"));
    delete legacy.stack.agentUsage;
    fs.writeFileSync(pathToState, JSON.stringify(legacy, null, 2), "utf-8");

    const logs: string[] = [];
    const executor = flowExecutor(dir, { cards: 1 });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      onLog: (line) => logs.push(line),
      budgetFor: implementerBudget(1),
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.ok(
      logs.some((line) => /legacy checkpoint; cost and sessions are approximate/.test(line)),
      logs.join("\n"),
    );
  });

  void it("keeps escalated card costs with the agent that spent them", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        return ok(input, stackPlan("Build the example", [mechanicalCard("mech")]));
      }
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          return ok(input, blockedReport("mech", "needs-exploration"), 0.1);
        }
        fs.writeFileSync(path.join(dir, "mech.txt"), "x\n", "utf-8");
        return ok(input, "implemented", 0.2);
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "closed", 0.05);
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor: implementerBudget(10),
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.deepEqual(result.state.stack?.agentUsage?.["implementer-local"], {
      cost: 0.1,
      costKnown: true,
      sessions: 1,
    });
    assert.deepEqual(result.state.stack?.agentUsage?.implementer, {
      cost: 0.25,
      costKnown: true,
      sessions: 2,
    });
  });

  void it("does not let an unknown local cost poison the paid agent", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        return ok(input, stackPlan("Build the example", [mechanicalCard("mech")]));
      }
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          return { ...ok(input, blockedReport("mech", "needs-exploration"), 0.05), costKnown: false };
        }
        fs.writeFileSync(path.join(dir, "mech.txt"), "x\n", "utf-8");
        return ok(input, "implemented", 0.2);
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "closed", 0.05);
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
      budgetFor: implementerBudget(10),
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(result.state.stack?.agentUsage?.["implementer-local"]?.costKnown, false);
    assert.equal(result.state.stack?.agentUsage?.implementer?.costKnown, true);
    assert.ok(executor.calls.includes("close"));
  });
});
