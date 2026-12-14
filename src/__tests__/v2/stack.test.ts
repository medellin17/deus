import assert from "node:assert";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { FanoutInputError, loadConfig, type FanoutPhaseSettings, type FanoutSettings } from "../../v2/config.ts";
import { FanoutCheckpointError, type FanoutManifest } from "../../v2/fanout.ts";
import {
  PLAN_FANOUT_ACCENTS,
  PLAN_FANOUT_PENDING_ERROR,
  planAccentBlock,
  type PlanFanoutManifest,
} from "../../v2/plan-fanout.ts";
import { isRunCostKnown, loadRunState, runDirFor, totalCost } from "../../v2/pipeline.ts";
import { stackPermissions, type StackAgents, type StackRole } from "../../v2/roles.ts";
import { normalizeRepoPath, type StackPlan, type StackPlanCard } from "../../v2/stack-plan.ts";
import { collectStackChangedPaths, scopeViolations } from "../../v2/stack-card.ts";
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
  type StackProgress,
} from "../../v2/stack.ts";
import type { Executor, ExecutorInput, RunState, StepExecution } from "../../v2/types.ts";
import { parseVerdict } from "../../v2/verdict.ts";
import { stackExitCode } from "../../v2/cli.ts";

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

function mechanicalCard(id: string, files: string[]): StackPlanCard {
  return { ...planCard(id), kind: "mechanical", files };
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
  severity: "critical" | "major" | "minor" | "info" = "major",
): string {
  return JSON.stringify({
    verdict,
    defect,
    findings:
      verdict === "pass"
        ? []
        : [
            {
              severity,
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

  void it("planner prompt requires files for mechanical and keeps them optional for exploratory", () => {
    const planner = buildStackPlannerPrompt("Task", "# SPEC");
    assert.match(planner, /"files":\["\.\.\."\]/);
    assert.match(planner, /files — только литеральные относительные пути/);
    assert.match(planner, /без glob/);
    assert.match(planner, /files обязательное для kind: "mechanical"/);
    assert.match(planner, /для exploratory необязательное/);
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
    delete legacy.stack.preCardBaseline;
    delete legacy.stack.reworkFeedback;
    delete legacy.stack.gateFeedback;
    const legacyPlan = JSON.parse(
      fs.readFileSync(path.join(dir, "plan.json"), "utf-8"),
    ) as { cards: Array<Record<string, unknown>> };
    assert.equal(legacyPlan.cards[0].kind, undefined, "legacy plan carries no kind");
    assert.equal(legacyPlan.cards[0].files, undefined, "legacy plan carries no files");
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
    assert.match(reworkPlan, /files обязателен и непуст для kind: "mechanical"/);
    assert.match(reworkPlan, /литеральные относительные пути без glob/);
    assert.match(reworkPlan, /Для kind: "exploratory" поле files необязательно/);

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
    const before = plan([mechanicalCard("one", ["one.txt"]), planCard("two")]);
    const after = plan([{ ...mechanicalCard("one", ["one.txt"]), kind: "exploratory" }, planCard("two")]);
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

  void it("blocks replanning that returns a mechanical card without files", async () => {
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
        const card = { ...planCard("implement"), kind: "mechanical" as const, what: "Revised without scope" };
        return ok(input, stackPlan("Build the example", [card]));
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
    assert.match(result.state.error ?? "", /mechanical cards must declare files: implement/);
    assert.equal(executor.calls.includes("card-plan-review-implement"), false);
  });

  void it("does not scope-check untouched cards returned by the replanner", async () => {
    const dir = gitRepo();
    const options = await discover(dir);
    let verifyCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        return ok(input, stackPlan("Build the example", [planCard("implement"), planCard("second")]));
      }
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implementation\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") {
        verifyCalls++;
        return ok(
          input,
          verifyVerdict(
            verifyCalls === 1 ? "changes_requested" : "pass",
            verifyCalls === 1 ? "Bad card" : "ok",
            verifyCalls === 1 ? "plan" : "none",
          ),
        );
      }
      if (input.step.id === "card-plan-implement") {
        const target = {
          ...planCard("implement"),
          kind: "mechanical" as const,
          files: ["implementation.txt"],
          what: "Revised target card",
        };
        const neighbour = { ...planCard("second"), kind: "mechanical" as const };
        return ok(input, stackPlan("Build the example", [target, neighbour]));
      }
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      if (input.step.id === "implement-second") {
        fs.writeFileSync(path.join(dir, "second.txt"), "second\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-second") return ok(input, verifyVerdict("pass"));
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
    assert.equal(executor.calls.includes("card-plan-review-implement"), true);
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
      mechanicalCard("mech", ["implement-mech.txt"]),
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["paid.txt"])]);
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["paid.txt"])]);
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["local.txt", "paid-1.txt", "paid-2.txt"])]);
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["local.txt"])]);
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["paid.txt"])]);
    const revised = stackPlan("Build the example", [
      { ...mechanicalCard("mech", ["paid.txt"]), kind: "exploratory" },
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["local.txt", "paid.txt"])]);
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["mech.txt"])]);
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["mech.txt"])]);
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
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["paid.txt"])]);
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

void describe("runStack mechanical scope", () => {
  async function started(dir: string): Promise<RunStackOptions> {
    const options = baseOptions(new FakeExecutor((input) => ok(input, draft())), {
      projectDir: dir,
      workDir: dir,
    });
    const first = await runStack(options);
    assert.equal(first.state.status, "waiting");
    return options;
  }

  function scopeDefectPlan(): string {
    return stackPlan("One card", [{ ...planCard("card-1"), kind: "mechanical" }]);
  }

  function goodMechPlan(): string {
    return stackPlan("One card", [mechanicalCard("card-1", ["implement-card-1.txt"])]);
  }

  function limitPlan(): string {
    return stackPlan(
      "Nine cards",
      Array.from({ length: 9 }, (_, index) => planCard(`card-${index + 1}`)),
    );
  }

  function flow(
    dir: string,
    planForCall: (call: number) => string,
    reviewForCall: (call: number) => string = () => review("pass"),
  ): { executor: FakeExecutor; plannerCalls: () => number; reviews: () => number } {
    let plannerCalls = 0;
    let reviews = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        plannerCalls++;
        return ok(input, planForCall(plannerCalls));
      }
      if (input.step.id === "plan-review") {
        reviews++;
        return ok(input, reviewForCall(reviews));
      }
      if (input.step.id.startsWith("implement-")) {
        fs.writeFileSync(path.join(dir, `${input.step.id}.txt`), "x\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "closed");
    });
    return { executor, plannerCalls: () => plannerCalls, reviews: () => reviews };
  }

  void it("turns a mechanical card without files into one scope rework instead of a failed run", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const { executor, plannerCalls } = flow(dir, (call) => (call === 1 ? scopeDefectPlan() : goodMechPlan()));

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(plannerCalls(), 2);
    const secondPrompt = executor.inputs.filter((input) => input.step.id === "plan")[1]?.prompt ?? "";
    assert.match(secondPrompt, /card-1/);
    assert.match(secondPrompt, /files/);
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.equal(result.state.stack.planRework, 0, "scope rework must not consume the reviewer rework budget");
    assert.equal(result.state.stack.planScopeRework, true);
    assert.notEqual(result.state.stack.planLimitRework, true);
  });

  void it("blocks on the second plan that still omits files for a mechanical card", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const { executor, plannerCalls } = flow(dir, () => scopeDefectPlan());

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /plan rework limit reached/);
    assert.equal(plannerCalls(), 2);
    if (result.state.stack?.phase !== "planning") assert.fail("expected planning phase");
    assert.equal(result.state.stack.planRework, 0);
    assert.equal(result.state.stack.planScopeRework, true);
  });

  void it("reviewer -> limit: both reworks run before the corrected plan is accepted", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const good = stackPlan("One card", [planCard("card-1")]);
    const { executor, plannerCalls, reviews } = flow(
      dir,
      (call) => (call === 2 ? limitPlan() : good),
      (call) => (call === 1 ? review("changes_requested") : review("pass")),
    );

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(plannerCalls(), 3);
    assert.equal(reviews(), 2);
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.equal(result.state.stack.planRework, 1);
    assert.equal(result.state.stack.planLimitRework, true);
    assert.notEqual(result.state.stack.planScopeRework, true);
  });

  void it("reviewer -> scope: both reworks run before the corrected plan is accepted", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const good = stackPlan("One card", [planCard("card-1")]);
    const { executor, plannerCalls, reviews } = flow(
      dir,
      (call) => (call === 2 ? scopeDefectPlan() : call === 3 ? goodMechPlan() : good),
      (call) => (call === 1 ? review("changes_requested") : review("pass")),
    );

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(plannerCalls(), 3);
    assert.equal(reviews(), 2);
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.equal(result.state.stack.planRework, 1);
    assert.equal(result.state.stack.planScopeRework, true);
    assert.notEqual(result.state.stack.planLimitRework, true);
  });

  void it("limit -> scope: both reworks run before the corrected plan is accepted", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const { executor, plannerCalls, reviews } = flow(dir, (call) =>
      call === 1 ? limitPlan() : call === 2 ? scopeDefectPlan() : goodMechPlan(),
    );

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(plannerCalls(), 3);
    assert.equal(reviews(), 1);
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.equal(result.state.stack.planRework, 0);
    assert.equal(result.state.stack.planLimitRework, true);
    assert.equal(result.state.stack.planScopeRework, true);
  });

  void it("scope -> limit: both reworks run before the corrected plan is accepted", async () => {
    const dir = gitRepo();
    const options = await started(dir);
    const good = stackPlan("One card", [planCard("card-1")]);
    const { executor, plannerCalls, reviews } = flow(dir, (call) =>
      call === 1 ? scopeDefectPlan() : call === 2 ? limitPlan() : good,
    );

    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(plannerCalls(), 3);
    assert.equal(reviews(), 1);
    if (result.state.stack?.phase !== "closing") assert.fail("expected closing phase");
    assert.equal(result.state.stack.planRework, 0);
    assert.equal(result.state.stack.planScopeRework, true);
    assert.equal(result.state.stack.planLimitRework, true);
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
        return ok(input, stackPlan("Build the example", [mechanicalCard("mech", ["mech.txt"])]));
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
        return ok(input, stackPlan("Build the example", [mechanicalCard("mech", ["mech.txt"])]));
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

void describe("runStack plan_review fanout", () => {
  function fanout(review: Partial<FanoutPhaseSettings> = {}): FanoutSettings {
    return {
      review: { n: 3, partition: "area", seed: 0, ...review },
      verify: { n: 1, partition: "angle", seed: 0, angles: ["spec", "regressions", "state", "security"] },
    };
  }

  function threeCards(): string {
    return stackPlan("Fan-out goal", [planCard("alpha"), planCard("beta"), planCard("gamma")]);
  }

  function fanoutOptions(
    executor: Executor,
    dir: string,
    review: Partial<FanoutPhaseSettings> = {},
    overrides: Partial<RunStackOptions> = {},
  ): RunStackOptions {
    return baseOptions(executor, {
      projectDir: dir,
      workDir: dir,
      fanout: fanout(review),
      ...overrides,
    });
  }

  async function driveToReview(
    options: RunStackOptions,
    executor: Executor,
    cardPlan = threeCards(),
  ): Promise<Awaited<ReturnType<typeof runStack>>> {
    const discoverExecutor = new FakeExecutor((input) =>
      input.step.id === "discover" ? ok(input, draft("# approved spec")) : ok(input, cardPlan),
    );
    await runStack({ ...options, executor: discoverExecutor });
    return runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
  }

  function nodeCalls(executor: FakeExecutor): ExecutorInput[] {
    return executor.inputs.filter((input) => input.step.id.includes("-node-"));
  }

  function fanoutTables(runMd: string): number {
    return runMd.split("| index | focus |").length - 1;
  }

  void it("passes deus.json fanout settings into runStack", async () => {
    const dir = gitRepo();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({
        fanout: {
          review: { n: 3, partition: "area", seed: 0 },
          verify: { n: 1, partition: "angle", seed: 0, angles: ["spec", "regressions", "state", "security"] },
        },
      }),
      "utf-8",
    );
    const config = loadConfig(dir);
    assert.equal(config.fanout?.review?.n, 3);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = baseOptions(executor, {
      projectDir: dir,
      workDir: dir,
      fanout: config.fanout,
    });

    const result = await driveToReview(options, executor);

    assert.deepEqual(
      nodeCalls(executor).map((input) => input.step.id),
      ["plan-review-g1-node-0", "plan-review-g1-node-1", "plan-review-g1-node-2"],
    );
    assert.equal(result.state.stack?.lastFanout?.[0].n, 3);
    const runMd = fs.readFileSync(path.join(runDirFor(dir, options.runId), "run.md"), "utf-8");
    assert.equal(fanoutTables(runMd), 1);
    assert.match(runMd, /\| aggregate \| — \| pass \| none \| — \| — \|/);
  });

  void it("emits fanout node and aggregate progress events through onProgress", async () => {
    const dir = gitRepo();
    const events: StackProgress[] = [];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir, {}, {
      onProgress: (event) => events.push(event),
    });

    await driveToReview(options, executor);

    const starts = events.filter((event) => event.type === "fanout-node-start");
    assert.deepEqual(
      starts.map((event) => ({
        type: event.type,
        phase: event.phase,
        index: event.index,
        n: event.n,
        focus: event.focus,
      })),
      [
        { type: "fanout-node-start", phase: "plan_review", index: 0, n: 3, focus: ["alpha"] },
        { type: "fanout-node-start", phase: "plan_review", index: 1, n: 3, focus: ["beta"] },
        { type: "fanout-node-start", phase: "plan_review", index: 2, n: 3, focus: ["gamma"] },
      ],
    );
    const ends = events.filter((event) => event.type === "fanout-node-end");
    assert.equal(ends.length, 3);
    for (const event of ends) {
      assert.equal(event.phase, "plan_review");
      assert.equal(event.result.status, "succeeded");
    }
    const aggregates = events.filter((event) => event.type === "fanout-aggregate");
    assert.equal(aggregates.length, 1);
    assert.equal(aggregates[0].type, "fanout-aggregate");
    if (aggregates[0].type === "fanout-aggregate") {
      assert.equal(aggregates[0].result.verdict?.verdict, "pass");
    }
  });

  void it("runs exactly n read-only node sessions and never a synthetic fourth", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    const result = await driveToReview(options, executor);

    const calls = nodeCalls(executor);
    assert.deepEqual(
      calls.map((input) => input.step.id),
      ["plan-review-g1-node-0", "plan-review-g1-node-1", "plan-review-g1-node-2"],
    );
    for (const input of calls) {
      assert.equal(input.step.agent, "reviewer");
      for (const action of ["edit", "shell", "subagent"]) {
        assert.ok(input.step.permissions?.some((rule) => rule.action === action && rule.effect === "deny"));
      }
      assert.match(input.prompt, /## Focus/);
      assert.match(input.prompt, /outside focus/);
    }
    assert.equal(executor.calls.includes("plan-review"), false);
    const aggregate = result.state.steps.find((step) => step.stepId === "plan-review");
    assert.equal(aggregate?.sessionID, "");
    assert.equal(aggregate?.cost, 0);
    assert.equal(aggregate?.attempt, 1);
    assert.equal(result.state.stack?.fanout, undefined);
    assert.equal(result.state.stack?.lastFanout?.length, 1);
    assert.equal(result.state.stack?.lastFanout?.[0].generation, 1);
    assert.equal(result.state.stack?.lastFanout?.[0].nodes.length, 3);
    const runDir = runDirFor(dir, options.runId);
    assert.equal(fs.existsSync(path.join(runDir, "fanout-plan_review.json")), true);
    assert.equal(fs.existsSync(path.join(runDir, "fanout-plan_review.md")), true);
    assert.match(fs.readFileSync(path.join(runDir, "plan-review.md"), "utf-8"), /Verdict: pass/);
    const runMd = fs.readFileSync(path.join(runDir, "run.md"), "utf-8");
    assert.match(runMd, /\| index \| focus \| verdict \| defect \| cost \| model \|/);
    assert.match(runMd, /\| aggregate \| — \| pass \| none \| — \| — \|/);
    assert.equal(fanoutTables(runMd), 1);
  });

  void it("uses the accepted plan card ids in PLAN order as the area pool", async () => {
    const dir = gitRepo();
    let manifest: FanoutManifest | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) {
        manifest = loadRunState(dir, "run-stack").stack?.fanout;
        return ok(input, review("pass"));
      }
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    await driveToReview(options, executor);

    assert.deepEqual(manifest?.pool, ["alpha", "beta", "gamma"]);
    assert.deepEqual(
      manifest?.nodes.map((node) => node.focus),
      [["alpha"], ["beta"], ["gamma"]],
    );
  });

  void it("persists pending slots and rewrites each one to in-flight before its session", async () => {
    const dir = gitRepo();
    const observed: Array<{ stepId: string; error?: string; costKnown?: boolean; pendingCount: number }> = [];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) {
        const disk = loadRunState(dir, "run-stack");
        const slot = disk.steps.find((step) => step.stepId === input.step.id);
        observed.push({
          stepId: input.step.id,
          error: slot?.error,
          costKnown: slot?.costKnown,
          pendingCount: disk.steps.filter((step) => step.error === "fanout node pending").length,
        });
        return ok(input, review("pass"));
      }
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    const result = await driveToReview(options, executor);

    assert.equal(observed.length, 3);
    for (const item of observed) {
      assert.equal(item.error, "fanout node in-flight");
      assert.equal(item.costKnown, false);
    }
    assert.equal(observed[0].pendingCount, 2);
    for (const step of result.state.steps.filter((step) => step.stepId.includes("-node-"))) {
      assert.equal(step.status, "succeeded");
      assert.equal(step.costKnown, true);
      assert.equal(step.attempt, 1);
      assert.equal(step.priorCost, 0);
      assert.equal(step.priorCostKnown, true);
    }
    assert.equal(result.state.costKnown, true);
    assert.equal(isRunCostKnown(result.state), true);
    assert.equal(result.state.stack?.agentUsage?.reviewer?.sessions, 3);
  });

  void it("routes an aggregate changes_requested to one plan rework, then a generation-2 pass", async () => {
    const dir = gitRepo();
    let planCalls = 0;
    let reviewPasses = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        planCalls += 1;
        return ok(input, threeCards());
      }
      if (input.step.id.startsWith("plan-review-g1-")) return ok(input, review("changes_requested"));
      if (input.step.id.startsWith("plan-review-g2-")) {
        reviewPasses += 1;
        return ok(input, review("pass"));
      }
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    const result = await driveToReview(options, executor);

    assert.equal(planCalls, 2);
    assert.equal(reviewPasses, 3);
    assert.equal(result.state.stack?.phase, "implementing");
    const nodeIds = nodeCalls(executor).map((input) => input.step.id);
    assert.deepEqual(nodeIds, [
      "plan-review-g1-node-0", "plan-review-g1-node-1", "plan-review-g1-node-2",
      "plan-review-g2-node-0", "plan-review-g2-node-1", "plan-review-g2-node-2",
    ]);
    assert.equal(result.state.stack?.lastFanout?.length, 1);
    assert.equal(result.state.stack?.lastFanout?.[0].generation, 2);
    assert.equal(result.state.stack?.fanoutGeneration, 2);
    const aggregate = result.state.steps.find((step) => step.stepId === "plan-review");
    assert.equal(aggregate?.attempt, 2);
    assert.equal(aggregate?.verdict?.verdict, "pass");
    const runMd = fs.readFileSync(path.join(runDirFor(dir, options.runId), "run.md"), "utf-8");
    assert.match(runMd, /### plan review generation 2/);
    assert.doesNotMatch(runMd, /### plan review generation 1/);
    assert.equal(fanoutTables(runMd), 1);
  });

  void it("blocks after a second changes_requested, keeps the manifest and resumes without sessions", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("changes_requested"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    const result = await driveToReview(options, executor);

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /rework limit reached/);
    assert.equal(result.state.stack?.fanout?.status, "aggregated");
    assert.equal(result.state.stack?.fanout?.generation, 2);
    assert.equal(result.state.stack?.lastFanout?.length, 1);
    const runMd = fs.readFileSync(path.join(runDirFor(dir, options.runId), "run.md"), "utf-8");
    assert.match(runMd, /### plan review generation 2/);
    assert.doesNotMatch(runMd, /### plan review generation 1/);
    assert.equal(fanoutTables(runMd), 1);

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "blocked");
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("stops immediately on a blocked aggregate and keeps the manifest for a session-free resume", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("blocked", "environment"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    const result = await driveToReview(options, executor);

    assert.equal(result.state.status, "blocked");
    assert.equal(result.state.stack?.fanout?.status, "aggregated");
    assert.equal(result.state.stack?.fanout?.aggregate?.verdict.verdict, "blocked");
    assert.equal(result.state.stack?.lastFanout, undefined);
    const blockedRunMd = fs.readFileSync(path.join(runDirFor(dir, options.runId), "run.md"), "utf-8");
    assert.match(blockedRunMd, /\| aggregate \| — \| blocked \| spec \| — \| — \|/);
    assert.equal(fanoutTables(blockedRunMd), 1);

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "blocked");
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("fails the phase on an invalid node verdict while keeping succeeded nodes", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-1") return ok(input, "not a verdict");
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    const result = await driveToReview(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /invalid verdict/);
    assert.equal(result.state.stack?.phase, "plan_review");
    assert.equal(result.state.stack?.fanout?.status, "running");
    const slots = result.state.steps.filter((step) => step.stepId.includes("-node-"));
    assert.deepEqual(slots.map((step) => step.status).sort(), ["failed", "succeeded", "succeeded"]);
  });

  void it("fails the phase when the worktree fingerprint changes during the wave", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") {
        fs.writeFileSync(path.join(dir, "mutation.txt"), "changed\n", "utf-8");
      }
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    const result = await driveToReview(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /read-only violation/);
    assert.equal(result.state.stack?.phase, "plan_review");
  });

  void it("fails closed when SPEC.md, PLAN.md or plan.json changes during the wave", async () => {
    const mutations: Array<{ name: string; apply: (dir: string) => void; pattern: RegExp }> = [
      {
        name: "SPEC.md",
        apply: (dir) => fs.appendFileSync(path.join(dir, "SPEC.md"), "\ntampered\n", "utf-8"),
        pattern: /SPEC\.md changed|SPEC\.md eager|changed after approval/,
      },
      {
        name: "PLAN.md",
        apply: (dir) => fs.appendFileSync(path.join(dir, "PLAN.md"), "\ntampered\n", "utf-8"),
        pattern: /PLAN\.md/,
      },
      {
        name: "plan.json",
        apply: (dir) => {
          const file = path.join(dir, "plan.json");
          const plan = JSON.parse(fs.readFileSync(file, "utf-8")) as { goal: string };
          plan.goal = "tampered";
          fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`, "utf-8");
        },
        pattern: /PLAN\.md does not match plan\.json|plan\.json is invalid|PLAN\.md/,
      },
    ];

    for (const mutation of mutations) {
      const dir = gitRepo();
      const executor = new FakeExecutor((input) => {
        if (input.step.id === "plan") return ok(input, threeCards());
        if (input.step.id === "plan-review-g1-node-2") mutation.apply(dir);
        if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
        return ok(input, draft("# approved spec"));
      });
      const options = fanoutOptions(executor, dir);

      const result = await driveToReview(options, executor);

      assert.equal(result.state.status, "failed", `${mutation.name} mutation was not caught`);
      assert.match(result.state.error ?? "", mutation.pattern, `${mutation.name} error did not identify the file`);
    }
  });

  void it("fails an aggregated blocked resume when the read-only contract broke meanwhile", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("blocked", "environment"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    fs.writeFileSync(path.join(dir, "late-mutation.txt"), "x\n", "utf-8");
    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "failed");
    assert.match(resumed.state.error ?? "", /read-only violation/);
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects n > plan cards before any fan-out session", async () => {
    const dir = gitRepo();
    const twoCards = stackPlan("Two", [planCard("alpha"), planCard("beta")]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, twoCards);
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);

    await assert.rejects(
      () => driveToReview(options, executor, twoCards),
      (error: unknown) => error instanceof FanoutInputError && error.code === "invalid_input",
    );
    assert.equal(nodeCalls(executor).length, 0);
  });

  void it("rejects maxSteps < n before the wave", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir, {}, {
      budgetFor: (agent) => (agent === "reviewer" ? { maxSteps: 2 } : undefined),
    });

    await assert.rejects(
      () => driveToReview(options, executor),
      (error: unknown) => error instanceof FanoutInputError && /step limit/.test(error.message),
    );
    assert.equal(nodeCalls(executor).length, 0);
  });

  void it("stops before the wave when the reviewer maxCost budget is exhausted", async () => {
    const dir = gitRepo();
    const failing = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") {
        return { ...ok(input, ""), status: "failed", error: "provider failed" };
      }
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(failing, dir);
    await driveToReview(options, failing);

    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack?.agentUsage?.reviewer === undefined) assert.fail("expected reviewer usage");
    checkpoint.stack.agentUsage.reviewer = { cost: 5, costKnown: true, sessions: 3 };
    fs.writeFileSync(
      path.join(runDirFor(dir, options.runId), "run.json"),
      `${JSON.stringify(checkpoint, null, 2)}\n`,
      "utf-8",
    );

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      budgetFor: (agent) => (agent === "reviewer" ? { maxCost: 1 } : undefined),
      resume: loadRunState(dir, options.runId),
    });

    assert.deepEqual(resumeExecutor.calls, []);
    assert.equal(resumed.state.status, "failed");
    assert.match(resumed.state.error ?? "", /budget reached before fanout plan review/);
  });

  void it("stops before the wave when reviewer cost is unknown under an agent cap", async () => {
    const dir = gitRepo();
    const failing = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") {
        return { ...ok(input, ""), status: "failed", error: "provider failed" };
      }
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(failing, dir);
    await driveToReview(options, failing);

    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack?.agentUsage?.reviewer === undefined) assert.fail("expected reviewer usage");
    checkpoint.stack.agentUsage.reviewer = { cost: 1, costKnown: false, sessions: 3 };
    fs.writeFileSync(
      path.join(runDirFor(dir, options.runId), "run.json"),
      `${JSON.stringify(checkpoint, null, 2)}\n`,
      "utf-8",
    );

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      budgetFor: (agent) => (agent === "reviewer" ? { maxCost: 1 } : undefined),
      resume: loadRunState(dir, options.runId),
    });

    assert.deepEqual(resumeExecutor.calls, []);
    assert.equal(resumed.state.status, "failed");
    assert.match(resumed.state.error ?? "", /cost is unknown for reviewer before fanout plan review/);
  });

  void it("counts only remaining nodes on a partial resume (maxSteps = n)", async () => {
    const dir = gitRepo();
    const failing = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") {
        return { ...ok(input, ""), status: "failed", error: "provider failed" };
      }
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(failing, dir, {}, {
      budgetFor: (agent) => (agent === "reviewer" ? { maxSteps: 3 } : undefined),
    });
    await driveToReview(options, failing);

    const checkpoint = loadRunState(dir, options.runId);
    const runDir = runDirFor(dir, options.runId);
    const node = checkpoint.steps.find((step) => step.stepId === "plan-review-g1-node-2");
    assert.ok(node);
    node.status = "failed";
    node.error = "fanout node pending";
    node.cost = 0;
    node.costKnown = true;
    node.attempt = 1;
    node.priorCost = undefined;
    node.priorCostKnown = undefined;
    if (checkpoint.stack?.agentUsage?.reviewer) checkpoint.stack.agentUsage.reviewer.sessions = 2;
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return stopImplementation(input);
    });
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });

    assert.deepEqual(nodeCalls(resumeExecutor).map((input) => input.step.id), ["plan-review-g1-node-2"]);
    assert.equal(resumed.state.status, "failed");
    assert.match(resumed.state.error ?? "", /implementation stopped/);
  });

  function failingNodeTwo(dir: string): FakeExecutor {
    return new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") {
        return { ...ok(input, ""), status: "failed", error: "provider failed" };
      }
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
  }

  void it("rejects a changed fan-out seed on resume without sessions", async () => {
    const dir = gitRepo();
    const options = fanoutOptions(failingNodeTwo(dir), dir);
    await driveToReview(options, options.executor);

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          fanout: fanout({ seed: 1 }),
          executor: resumeExecutor,
          resume: loadRunState(dir, options.runId),
        }),
      (error: unknown) => error instanceof FanoutInputError && /partition\/seed/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("resumes only the failed node at attempt 2 and keeps the known wave cost", async () => {
    const dir = gitRepo();
    const options = fanoutOptions(failingNodeTwo(dir), dir);
    const failed = await driveToReview(options, options.executor);
    assert.equal(failed.state.status, "failed");

    const resumeExecutor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return stopImplementation(input);
    });
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });

    assert.deepEqual(nodeCalls(resumeExecutor).map((input) => input.step.id), ["plan-review-g1-node-2"]);
    const node = resumed.state.steps.find((step) => step.stepId === "plan-review-g1-node-2");
    assert.equal(node?.status, "succeeded");
    assert.equal(node?.attempt, 2);
    assert.equal(node?.priorCost, 0.001);
    assert.equal(node?.priorCostKnown, true);
    const untouched = resumed.state.steps.find((step) => step.stepId === "plan-review-g1-node-1");
    assert.equal(untouched?.attempt, 1);
    // One retry => attempt 2 for node 2; the succeeded nodes are not re-run.
    assert.equal(resumed.state.stack?.agentUsage?.reviewer?.sessions, 4);
    assert.equal(resumed.state.stack?.lastFanout?.[0].aggregate.verdict, "pass");
    assert.equal(resumed.state.costKnown, true);
    assert.equal(isRunCostKnown(resumed.state), true);
    assert.match(resumed.state.error ?? "", /implementation stopped/);
  });

  void it("fails closed on an in-flight crash under a cap and retries it as unknown without one", async () => {
    const dir = gitRepo();
    const options = fanoutOptions(failingNodeTwo(dir), dir);
    await driveToReview(options, options.executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    const node = checkpoint.steps.find((step) => step.stepId === "plan-review-g1-node-2");
    assert.ok(node);
    node.status = "failed";
    node.error = "fanout node in-flight";
    node.cost = undefined;
    node.costKnown = false;
    node.attempt = 1;
    node.priorCost = undefined;
    node.priorCostKnown = undefined;
    if (checkpoint.stack?.fanout === undefined) assert.fail("expected fanout manifest");
    checkpoint.stack.fanout.nodes[2].state = "inflight";
    checkpoint.costKnown = false;
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const capped = new FakeExecutor((input) => ok(input, review("pass")));
    const blocked = await runStack({
      ...options,
      executor: capped,
      maxCost: 5,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(blocked.state.status, "failed");
    assert.match(blocked.state.error ?? "", /checkpoint cost is unknown/);
    assert.deepEqual(capped.calls, []);

    const resumeExecutor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return stopImplementation(input);
    });
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });

    assert.deepEqual(nodeCalls(resumeExecutor).map((input) => input.step.id), ["plan-review-g1-node-2"]);
    const retried = resumed.state.steps.find((step) => step.stepId === "plan-review-g1-node-2");
    assert.equal(retried?.status, "succeeded");
    assert.equal(retried?.attempt, 2);
    assert.equal(retried?.priorCost, 0);
    assert.equal(retried?.priorCostKnown, false);
    // R3a: an unknown prior attempt stays sticky even after a known retry.
    assert.equal(isRunCostKnown(resumed.state), false);
    assert.equal(resumed.state.costKnown, false);
  });

  void it("interrupts the wave on abort and resumes only the interrupted node", async () => {
    const dir = gitRepo();
    const controller = new AbortController();
    const executor = new FakeExecutor(async (input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-1") {
        // Let the other nodes commit first, then abort while this node is in flight.
        await new Promise((resolve) => setImmediate(resolve));
        controller.abort();
        return ok(input, review("pass"));
      }
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir, {}, { signal: controller.signal });
    const result = await driveToReview(options, executor);

    assert.equal(result.state.status, "interrupted");
    const interrupted = result.state.steps.find((step) => step.stepId === "plan-review-g1-node-1");
    assert.equal(interrupted?.status, "failed");
    assert.equal(interrupted?.error, "run interrupted");
    for (const stepId of ["plan-review-g1-node-0", "plan-review-g1-node-2"]) {
      const succeeded = result.state.steps.find((step) => step.stepId === stepId);
      assert.equal(succeeded?.status, "succeeded", `${stepId} should have committed before the abort`);
    }

    const resumeExecutor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return stopImplementation(input);
    });
    const resumed = await runStack({
      ...options,
      signal: undefined,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });

    assert.deepEqual(nodeCalls(resumeExecutor).map((input) => input.step.id), ["plan-review-g1-node-1"]);
    const retried = resumed.state.steps.find((step) => step.stepId === "plan-review-g1-node-1");
    assert.equal(retried?.status, "succeeded");
    assert.equal(retried?.attempt, 2);
    assert.equal(retried?.priorCost, 0.001);
    assert.equal(retried?.priorCostKnown, true);
    assert.equal(resumed.state.stack?.lastFanout?.[0].aggregate.verdict, "pass");
  });

  void it("rejects a resumed aggregate slot whose text does not match the manifest", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("blocked", "environment"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    const aggregate = checkpoint.steps.find((step) => step.stepId === "plan-review");
    assert.ok(aggregate);
    aggregate.text = review("pass");
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          executor: resumeExecutor,
          resume: loadRunState(dir, options.runId),
        }),
      (error: unknown) =>
        error instanceof FanoutCheckpointError &&
        error.code === "invalid_checkpoint" &&
        /does not match/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects a node slot of an orphan generation without a manifest", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    const base = checkpoint.steps.find((step) => step.stepId === "plan-review-g1-node-0");
    assert.ok(base);
    checkpoint.steps.push({ ...base, stepId: "plan-review-g9-node-0" });
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          executor: resumeExecutor,
          resume: loadRunState(dir, options.runId),
        }),
      (error: unknown) =>
        error instanceof FanoutCheckpointError &&
        error.code === "invalid_checkpoint" &&
        /without a manifest/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects enabling fan-out over a legacy plan-review slot without sessions", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir, { n: 1 });
    await driveToReview(options, executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack === undefined) assert.fail("expected stack checkpoint");
    (checkpoint.stack as unknown as { phase: string }).phase = "plan_review";
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          fanout: fanout(),
          executor: resumeExecutor,
          resume: loadRunState(dir, options.runId),
        }),
      (error: unknown) => error instanceof FanoutInputError && /legacy plan-review/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects n=1 re-entry after a completed fan-out plan_review", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack === undefined) assert.fail("expected stack checkpoint");
    (checkpoint.stack as unknown as { phase: string; planRework?: number }).phase = "plan_review";
    (checkpoint.stack as unknown as { planRework?: number }).planRework = 1;
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          fanout: fanout({ n: 1 }),
          executor: resumeExecutor,
          resume: loadRunState(dir, options.runId),
        }),
      (error: unknown) => error instanceof FanoutInputError && /completed fan-out plan_review/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("does not count pending node slots as sessions when agentUsage is missing", async () => {
    const dir = gitRepo();
    const options = fanoutOptions(failingNodeTwo(dir), dir);
    await driveToReview(options, options.executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    const node = checkpoint.steps.find((step) => step.stepId === "plan-review-g1-node-2");
    assert.ok(node);
    node.status = "failed";
    node.error = "fanout node pending";
    node.cost = 0;
    node.costKnown = true;
    node.attempt = 1;
    node.priorCost = undefined;
    node.priorCostKnown = undefined;
    if (checkpoint.stack?.fanout === undefined) assert.fail("expected fanout manifest");
    checkpoint.stack.fanout.nodes[2].state = "pending";
    delete checkpoint.stack.agentUsage;
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return stopImplementation(input);
    });
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      maxCost: 5,
      budgetFor: (agent) => (agent === "reviewer" ? { maxSteps: 3 } : undefined),
      resume: loadRunState(dir, options.runId),
    });

    // A pending (never started) slot is known-zero, so resume under --max-cost is allowed.
    assert.deepEqual(nodeCalls(resumeExecutor).map((input) => input.step.id), ["plan-review-g1-node-2"]);
    assert.match(resumed.state.error ?? "", /implementation stopped/);
  });

  void it("fails an aggregated blocked resume when SPEC.md changed meanwhile", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("blocked", "environment"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    fs.appendFileSync(path.join(dir, "SPEC.md"), "\ntampered\n", "utf-8");
    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "failed");
    assert.match(resumed.state.error ?? "", /SPEC\.md/);
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects a missing or extra node slot as invalid_checkpoint", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") return { ...ok(input, ""), status: "failed", error: "boom" };
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    const runDir = runDirFor(dir, options.runId);
    const missing = loadRunState(dir, options.runId);
    missing.steps = missing.steps.filter((step) => step.stepId !== "plan-review-g1-node-0");
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(missing, null, 2)}\n`, "utf-8");
    await assert.rejects(
      () => runStack({ ...options, executor: new FakeExecutor((input) => ok(input, review("pass"))), resume: loadRunState(dir, options.runId) }),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );

    const extraDir = gitRepo();
    const extraExecutor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") return { ...ok(input, ""), status: "failed", error: "boom" };
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const extraOptions = fanoutOptions(extraExecutor, extraDir);
    await driveToReview(extraOptions, extraExecutor);
    const extraRunDir = runDirFor(extraDir, extraOptions.runId);
    const extra = loadRunState(extraDir, extraOptions.runId);
    extra.steps.push({ ...extra.steps.find((step) => step.stepId === "plan-review-g1-node-0")!, stepId: "plan-review-g1-node-9" });
    fs.writeFileSync(path.join(extraRunDir, "run.json"), `${JSON.stringify(extra, null, 2)}\n`, "utf-8");
    await assert.rejects(
      () => runStack({ ...extraOptions, executor: new FakeExecutor((input) => ok(input, review("pass"))), resume: loadRunState(extraDir, extraOptions.runId) }),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
  });

  void it("rejects a negative fanoutGeneration as invalid_checkpoint", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") return { ...ok(input, ""), status: "failed", error: "boom" };
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack === undefined) assert.fail("expected stack checkpoint");
    checkpoint.stack.fanoutGeneration = -1;
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");
    await assert.rejects(
      () => runStack({ ...options, executor: new FakeExecutor((input) => ok(input, review("pass"))), resume: loadRunState(dir, options.runId) }),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
  });

  void it("rejects an active manifest when review.n drops to 1, without sessions", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review-g1-node-2") return { ...ok(input, ""), status: "failed", error: "boom" };
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    await assert.rejects(
      () => runStack({
        ...options,
        fanout: fanout({ n: 1 }),
        executor: resumeExecutor,
        resume: loadRunState(dir, options.runId),
      }),
      (error: unknown) => error instanceof FanoutInputError && error.code === "invalid_input" && /manifest n=3/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects n=1 after a completed fan-out phase instead of reusing the aggregate", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir);
    await driveToReview(options, executor);

    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack === undefined) assert.fail("expected stack checkpoint");
    // A later rework re-enters plan_review with n=1.
    (checkpoint.stack as unknown as { phase: string; planRework?: number }).phase = "plan_review";
    (checkpoint.stack as unknown as { planRework?: number }).planRework = 1;
    fs.writeFileSync(path.join(runDirFor(dir, options.runId), "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    await assert.rejects(
      () => runStack({
        ...options,
        fanout: fanout({ n: 1 }),
        executor: resumeExecutor,
        resume: loadRunState(dir, options.runId),
      }),
      (error: unknown) => error instanceof FanoutInputError && /completed fan-out/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("keeps strict n=1 behavior when fan-out is configured off", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan("One", [planCard("alpha")]));
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = fanoutOptions(executor, dir, { n: 1 });

    const result = await driveToReview(options, executor, stackPlan("One", [planCard("alpha")]));

    assert.equal(nodeCalls(executor).length, 0);
    assert.ok(executor.calls.includes("plan-review"));
    assert.equal(result.state.stack?.fanout, undefined);
    assert.equal(result.state.stack?.lastFanout, undefined);
    const aggregate = result.state.steps.find((step) => step.stepId === "plan-review");
    assert.equal(aggregate?.sessionID, "ses-plan-review");
  });

  void it("does not derive phantom reviewer sessions from pending or synthetic slots", async () => {
    const dir = gitRepo();
    const discover = new FakeExecutor((input) => ok(input, draft("# approved spec")));
    const options = fanoutOptions(discover, dir);
    await runStack(options);

    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack === undefined) assert.fail("expected stack checkpoint");
    delete checkpoint.stack.agentUsage;
    const now = new Date().toISOString();
    checkpoint.steps.push(
      {
        stepId: "plan-review-g1-node-0",
        agent: "reviewer",
        role: "reviewer",
        sessionID: "",
        status: "failed",
        text: "",
        transcript: "",
        error: "fanout node pending",
        cost: 0,
        costKnown: true,
        attempt: 1,
        startedAt: now,
        endedAt: now,
        durationMs: 0,
        permissionDecisions: [],
      },
      {
        stepId: "plan-review",
        agent: "reviewer",
        role: "reviewer",
        sessionID: "",
        status: "succeeded",
        text: "{}",
        transcript: "{}",
        cost: 0,
        costKnown: true,
        attempt: 1,
        priorCost: 0,
        priorCostKnown: true,
        startedAt: now,
        endedAt: now,
        durationMs: 0,
        permissionDecisions: [],
      },
    );
    // C7 orphan rule: a generation slot must be backed by a summary of the same generation.
    checkpoint.stack.lastFanout = [
      {
        phase: "plan_review",
        generation: 1,
        n: 1,
        partition: "area",
        seed: 0,
        aggregate: JSON.parse(review("pass")),
        aggregateHash: hash("aggregate"),
        nodes: [{ index: 0, focus: ["alpha"], status: "succeeded", verdict: "pass", defect: "none" }],
        hashBefore: { spec: hash("spec"), plan: hash("plan") },
        hashAfter: { spec: hash("spec"), plan: hash("plan") },
        fingerprintBefore: "fingerprint",
        fingerprintAfter: "fingerprint",
        coverage: [],
      },
    ];
    fs.writeFileSync(
      path.join(runDirFor(dir, options.runId), "run.json"),
      `${JSON.stringify(checkpoint, null, 2)}\n`,
      "utf-8",
    );

    const resumed = await runStack({
      ...options,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    const reviewerUsage = resumed.state.stack?.agentUsage?.reviewer;
    assert.equal(reviewerUsage === undefined ? 0 : reviewerUsage.sessions, 0);
  });
});

void describe("runStack verifying fanout", () => {
  const defaultAngles = ["spec", "regressions", "state", "security"];

  function verifyFanout(n: number, angles: string[] = defaultAngles): FanoutSettings {
    return {
      review: { n: 1, partition: "area", seed: 0 },
      verify: { n, partition: "angle", seed: 0, angles: [...angles] },
    };
  }

  function verifyOptions(
    executor: Executor,
    dir: string,
    fanout: FanoutSettings = verifyFanout(3),
    overrides: Partial<RunStackOptions> = {},
  ): RunStackOptions {
    return baseOptions(executor, {
      projectDir: dir,
      workDir: dir,
      fanout,
      ...overrides,
    });
  }

  function oneCard(): string {
    return stackPlan("Verify goal", [planCard("card-one")]);
  }

  async function driveVerify(
    options: RunStackOptions,
    executor: Executor,
    plan = oneCard(),
  ): Promise<Awaited<ReturnType<typeof runStack>>> {
    const discover = new FakeExecutor(
      (input) => ok(input, input.step.id === "discover" ? draft("# approved spec") : plan),
    );
    await runStack({ ...options, executor: discover });
    return runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
  }

  function verifyNodeCalls(executor: FakeExecutor): ExecutorInput[] {
    return executor.inputs.filter(
      (input) => input.step.id.includes("-g") && input.step.id.includes("-node-"),
    );
  }

  function baseBehavior(dir: string) {
    return (input: ExecutorInput): StepExecution => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-card-one" || input.step.id.startsWith("verify-card-one-g")) {
        return ok(input, verifyVerdict("pass"));
      }
      return ok(input, "Closed without additional docs changes");
    };
  }

  void it("runs exactly n verifier sessions over all angles and finds the aggregate by the legacy id", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor(baseBehavior(dir));
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    const calls = verifyNodeCalls(executor);
    assert.deepEqual(
      calls.map((input) => input.step.id),
      ["verify-card-one-g1-node-0", "verify-card-one-g1-node-1", "verify-card-one-g1-node-2"],
    );
    for (const input of calls) {
      assert.equal(input.step.agent, "verifier");
      for (const action of ["edit", "shell", "subagent"]) {
        assert.ok(input.step.permissions?.some((rule) => rule.action === action && rule.effect === "deny"));
      }
      assert.match(input.prompt, /## Focus/);
      assert.match(input.prompt, /outside focus/);
      assert.match(input.prompt, /## Gate evidence/);
    }
    assert.equal(executor.calls.includes("verify-card-one"), false);

    const summary = result.state.stack?.lastFanout?.find((item) => item.phase === "verifying");
    assert.ok(summary);
    const assigned = new Set(summary!.nodes.flatMap((node) => node.focus));
    assert.deepEqual([...assigned].sort(), [...defaultAngles].sort());
    for (const node of summary!.nodes) assert.ok(node.focus.length > 0);
    assert.equal(summary!.generation, 1);
    assert.equal(summary!.card, "card-one");

    const aggregate = result.state.steps.find((step) => step.stepId === "verify-card-one");
    assert.equal(aggregate?.sessionID, "");
    assert.equal(aggregate?.cost, 0);
    assert.equal(aggregate?.attempt, 1);
    assert.equal(aggregate?.verdict?.verdict, "pass");

    const runDir = runDirFor(dir, options.runId);
    assert.equal(fs.existsSync(path.join(runDir, "fanout-verifying-card-one.json")), true);
    assert.equal(fs.existsSync(path.join(runDir, "fanout-verifying-card-one.md")), true);
    assert.equal(fs.existsSync(path.join(runDir, "card-01-card-one-verification.md")), true);
    assert.equal(fs.existsSync(path.join(runDir, "card-01-card-one-diff.md")), true);
    const verification = fs.readFileSync(path.join(runDir, "card-01-card-one-verification.md"), "utf-8");
    assert.match(verification, /Verdict: pass/);
    const closeReport = fs.readFileSync(path.join(runDir, "close-report.md"), "utf-8");
    assert.match(closeReport, /card-one \| pass/);
  });

  void it("stops the run on a blocked(environment) node without apply and resumes without sessions", async () => {
    const dir = gitRepo();
    let verifyCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g")) {
        verifyCalls += 1;
        return ok(input, verifyCalls === 2 ? verifyVerdict("blocked", "Cannot inspect the gate", "environment") : verifyVerdict("pass"));
      }
      return ok(input, "must not close");
    });
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /Verdict: blocked/);
    assert.equal(result.state.stack?.fanout?.status, "aggregated");
    assert.equal(result.state.stack?.fanout?.aggregate?.verdict.verdict, "blocked");
    assert.equal(result.state.stack?.lastFanout, undefined);
    assert.equal(executor.calls.includes("close"), false);
    assert.equal(result.state.apply, undefined);

    const resumeExecutor = new FakeExecutor((input) => ok(input, verifyVerdict("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "blocked");
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("returns a changes_requested(code) to one card rework and verifies again at generation 2", async () => {
    const dir = gitRepo();
    let implementCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        implementCalls += 1;
        fs.writeFileSync(path.join(dir, "implementation.txt"), `${implementCalls}\n`, "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g1-")) {
        return ok(input, verifyVerdict("changes_requested", "Misses an acceptance check", "code"));
      }
      if (input.step.id.startsWith("verify-card-one-g2-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed without additional docs changes");
    });
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(implementCalls, 2);
    const nodeIds = verifyNodeCalls(executor).map((input) => input.step.id);
    assert.deepEqual(nodeIds, [
      "verify-card-one-g1-node-0", "verify-card-one-g1-node-1", "verify-card-one-g1-node-2",
      "verify-card-one-g2-node-0", "verify-card-one-g2-node-1", "verify-card-one-g2-node-2",
    ]);
    assert.equal(result.state.stack?.lastFanout?.length, 1);
    assert.equal(result.state.stack?.lastFanout?.[0].generation, 2);
    assert.equal(result.state.stack?.lastFanout?.[0].card, "card-one");
    assert.equal(result.state.stack?.fanoutGeneration, 2);
    const aggregate = result.state.steps.find((step) => step.stepId === "verify-card-one");
    assert.equal(aggregate?.attempt, 2);
    assert.equal(aggregate?.verdict?.verdict, "pass");
    const runDir = runDirFor(dir, options.runId);
    assert.match(
      fs.readFileSync(path.join(runDir, "fanout-verifying-card-one.json"), "utf-8"),
      /"generation": 2/,
    );
    const runMd = fs.readFileSync(path.join(runDir, "run.md"), "utf-8");
    assert.match(runMd, /### verify card-one generation 2/);
    assert.doesNotMatch(runMd, /### verify card-one generation 1/);
  });

  void it("renders the plan_review summary and the latest verify summary after a card rework", async () => {
    const dir = gitRepo();
    const twoCards = stackPlan("Verify goal", [planCard("card-one"), planCard("card-two")]);
    let implementsOne = 0;
    let verifyOneWaves = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, twoCards);
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.id.startsWith("implement-card-one")) {
        implementsOne += 1;
        fs.writeFileSync(path.join(dir, "card-one.txt"), `${implementsOne}\n`, "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("implement-card-two")) {
        fs.writeFileSync(path.join(dir, "card-two.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g")) {
        verifyOneWaves += 1;
        return ok(
          input,
          verifyOneWaves === 1
            ? verifyVerdict("changes_requested", "Misses an acceptance check", "code")
            : verifyVerdict("pass"),
        );
      }
      if (input.step.id.startsWith("verify-card-two-g")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed without additional docs changes");
    });
    const settings: FanoutSettings = {
      review: { n: 2, partition: "area", seed: 0 },
      verify: { n: 3, partition: "angle", seed: 0, angles: [...defaultAngles] },
    };
    const options = verifyOptions(executor, dir, settings, { projectDir: dir, workDir: dir });

    const result = await driveVerify(options, executor, twoCards);

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(implementsOne, 2);
    // n=3 nodes per wave: the first verify wave requests changes and the
    // re-entry wave passes, so six node sessions run in total.
    assert.equal(verifyOneWaves, 6);
    const phases = result.state.stack?.lastFanout?.map((item) => item.phase).sort();
    assert.deepEqual(phases, ["plan_review", "verifying", "verifying"]);
    // P2: `fanoutGeneration` is a monotonic counter incremented on every new
    // fan-out manifest, not per phase. This run opens plan_review at g1, then
    // verify card-one at g2 (changes_requested → rework), re-enters verify
    // card-one at g3 (pass), and finally verifies card-two at g4.
    const runMd = fs.readFileSync(path.join(runDirFor(dir, options.runId), "run.md"), "utf-8");
    assert.match(runMd, /### plan review generation 1/);
    assert.match(runMd, /### verify card-one generation 3/);
    assert.doesNotMatch(runMd, /### verify card-one generation 2/);
    assert.match(runMd, /### verify card-two generation 4/);
  });

  void it("blocks a repeated changes_requested(code) once cardRework is exhausted and resumes without sessions", async () => {
    const dir = gitRepo();
    let implementCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        implementCalls += 1;
        fs.writeFileSync(path.join(dir, "implementation.txt"), `${implementCalls}\n`, "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g")) {
        return ok(input, verifyVerdict("changes_requested", "Still misses an acceptance check", "code"));
      }
      return ok(input, "must not close");
    });
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /card rework limit reached/);
    assert.equal(implementCalls, 2);
    assert.deepEqual(
      verifyNodeCalls(executor).map((input) => input.step.id),
      [
        "verify-card-one-g1-node-0", "verify-card-one-g1-node-1", "verify-card-one-g1-node-2",
        "verify-card-one-g2-node-0", "verify-card-one-g2-node-1", "verify-card-one-g2-node-2",
      ],
    );
    // R9: the second aggregate keeps the manifest; only generation 1 is summarized.
    assert.equal(result.state.stack?.fanout?.status, "aggregated");
    assert.equal(result.state.stack?.fanout?.generation, 2);
    assert.equal(result.state.stack?.fanout?.aggregate?.verdict.verdict, "changes_requested");
    assert.equal(result.state.stack?.fanout?.aggregate?.verdict.defect, "code");
    assert.equal(result.state.stack?.lastFanout?.length, 1);
    assert.equal(result.state.stack?.lastFanout?.[0].generation, 1);
    assert.equal(executor.calls.includes("close"), false);
    assert.equal(result.state.apply, undefined);

    const resumeExecutor = new FakeExecutor((input) => ok(input, verifyVerdict("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "blocked");
    assert.match(resumed.state.error ?? "", /card rework limit reached/);
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("returns a changes_requested(plan) to one replan and verifies the revised card at generation 2", async () => {
    const dir = gitRepo();
    const revised = stackPlan("Verify goal", [
      { ...planCard("card-one"), what: "Use only the standard library" },
    ]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g1-")) {
        return ok(input, verifyVerdict("changes_requested", "The card violates a SPEC acceptance", "plan"));
      }
      if (input.step.id === "card-plan-card-one") return ok(input, revised);
      if (input.step.id === "card-plan-review-card-one") return ok(input, review("pass"));
      if (input.step.id.startsWith("verify-card-one-g2-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed without additional docs changes");
    });
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.ok(executor.calls.includes("card-plan-card-one"));
    assert.ok(executor.calls.includes("card-plan-review-card-one"));
    assert.deepEqual(
      verifyNodeCalls(executor).map((input) => input.step.id),
      [
        "verify-card-one-g1-node-0", "verify-card-one-g1-node-1", "verify-card-one-g1-node-2",
        "verify-card-one-g2-node-0", "verify-card-one-g2-node-1", "verify-card-one-g2-node-2",
      ],
    );
    assert.equal(result.state.stack?.lastFanout?.length, 1);
    assert.equal(result.state.stack?.lastFanout?.[0].generation, 2);
  });

  void it("stops on a changes_requested(spec) aggregate and resumes without sessions", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g")) {
        return ok(input, verifyVerdict("changes_requested", "The SPEC contradicts itself", "spec"));
      }
      return ok(input, "must not close");
    });
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /card verify defect: spec/);
    assert.equal(result.state.stack?.fanout?.status, "aggregated");
    assert.equal(result.state.stack?.lastFanout, undefined);
    assert.equal(executor.calls.includes("close"), false);

    const resumeExecutor = new FakeExecutor((input) => ok(input, verifyVerdict("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "blocked");
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("fails the phase on an invalid verifier node verdict", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-card-one-g1-node-1") return ok(input, "Looks fine");
      if (input.step.id.startsWith("verify-card-one-g")) return ok(input, verifyVerdict("pass"));
      return ok(input, "must not close");
    });
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /invalid verdict/);
    assert.equal(result.state.stack?.phase, "verifying");
    assert.equal(result.state.stack?.fanout?.status, "running");
    assert.equal(executor.calls.includes("close"), false);
    const statuses = result.state.steps
      .filter((step) => step.stepId.includes("-node-"))
      .map((step) => step.status)
      .sort();
    assert.deepEqual(statuses, ["failed", "succeeded", "succeeded"]);
  });

  void it("blocks when cardPlanRework is exhausted and resumes without sessions", async () => {
    const dir = gitRepo();
    const revised = stackPlan("Verify goal", [
      { ...planCard("card-one"), what: "Use only the standard library" },
    ]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g")) {
        return ok(input, verifyVerdict("changes_requested", "The card violates a SPEC acceptance", "plan"));
      }
      if (input.step.id === "card-plan-card-one") return ok(input, revised);
      if (input.step.id === "card-plan-review-card-one") return ok(input, review("pass"));
      return ok(input, "must not close");
    });
    const options = verifyOptions(executor, dir);

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /card plan rework limit reached/);
    assert.equal(result.state.stack?.fanout?.status, "aggregated");
    assert.equal(executor.calls.includes("close"), false);

    const resumeExecutor = new FakeExecutor((input) => ok(input, verifyVerdict("pass")));
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, options.runId),
    });
    assert.equal(resumed.state.status, "blocked");
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects n=1 re-entry after a completed fan-out verify without sessions", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor(baseBehavior(dir));
    const options = verifyOptions(executor, dir);
    await driveVerify(options, executor);

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack === undefined) assert.fail("expected stack checkpoint");
    (checkpoint.stack as unknown as { phase: string }).phase = "verifying";
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, verifyVerdict("pass")));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          fanout: verifyFanout(1),
          executor: resumeExecutor,
          resume: loadRunState(dir, options.runId),
        }),
      (error: unknown) => error instanceof FanoutInputError && /completed fan-out verifying/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("rejects enabling fan-out over a legacy single verifier slot without sessions", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor(baseBehavior(dir));
    const options = verifyOptions(executor, dir, verifyFanout(1));
    const result = await driveVerify(options, executor);
    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.ok(executor.calls.includes("verify-card-one"));

    const runDir = runDirFor(dir, options.runId);
    const checkpoint = loadRunState(dir, options.runId);
    if (checkpoint.stack === undefined) assert.fail("expected stack checkpoint");
    (checkpoint.stack as unknown as { phase: string }).phase = "verifying";
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    const resumeExecutor = new FakeExecutor((input) => ok(input, verifyVerdict("pass")));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          fanout: verifyFanout(3),
          executor: resumeExecutor,
          resume: loadRunState(dir, options.runId),
        }),
      (error: unknown) => error instanceof FanoutInputError && /legacy verify-card-one/.test(error.message),
    );
    assert.deepEqual(resumeExecutor.calls, []);
  });

  void it("stops before the verifier wave when its maxCost budget is exhausted or unknown", async () => {
    for (const costKnown of [true, false]) {
      const dir = gitRepo();
      const failing = new FakeExecutor((input) => {
        if (input.step.id === "plan") return ok(input, oneCard());
        if (input.step.id === "plan-review") return ok(input, review("pass"));
        if (input.step.id === "implement-card-one") {
          fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
          return ok(input, "implemented");
        }
        if (input.step.id === "verify-card-one-g1-node-2") {
          return { ...ok(input, ""), status: "failed", error: "provider failed" };
        }
        if (input.step.id.startsWith("verify-card-one-g")) return ok(input, verifyVerdict("pass"));
        return ok(input, "must not close");
      });
      const options = verifyOptions(failing, dir);
      const result = await driveVerify(options, failing);
      assert.equal(result.state.status, "failed");

      const checkpoint = loadRunState(dir, options.runId);
      if (checkpoint.stack?.agentUsage?.verifier === undefined) assert.fail("expected verifier usage");
      checkpoint.stack.agentUsage.verifier = { cost: costKnown ? 5 : 1, costKnown, sessions: 3 };
      fs.writeFileSync(
        path.join(runDirFor(dir, options.runId), "run.json"),
        `${JSON.stringify(checkpoint, null, 2)}\n`,
        "utf-8",
      );

      const resumeExecutor = new FakeExecutor((input) => ok(input, verifyVerdict("pass")));
      const resumed = await runStack({
        ...options,
        executor: resumeExecutor,
        budgetFor: (agent) => (agent === "verifier" ? { maxCost: 1 } : undefined),
        resume: loadRunState(dir, options.runId),
      });

      assert.deepEqual(resumeExecutor.calls, []);
      assert.equal(resumed.state.status, "failed");
      assert.match(
        resumed.state.error ?? "",
        costKnown
          ? /budget reached before fanout verify/
          : /cost is unknown for verifier before fanout verify/,
      );
    }
  });

  void it("keeps the legacy single verifier session when verify.n=1", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor(baseBehavior(dir));
    const options = verifyOptions(executor, dir, verifyFanout(1));

    const result = await driveVerify(options, executor);

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.deepEqual(verifyNodeCalls(executor), []);
    assert.ok(executor.calls.includes("verify-card-one"));
    assert.equal(result.state.stack?.fanout, undefined);
    assert.equal(result.state.stack?.lastFanout, undefined);
    const runDir = runDirFor(dir, options.runId);
    assert.equal(fs.existsSync(path.join(runDir, "fanout-verifying-card-one.json")), false);
  });
});

void describe("runStack fanout DoD fixtures", () => {
  const defaultAngles = ["spec", "regressions", "state", "security"];

  function fixtureFanout(reviewN: number, verifyN = 1): FanoutSettings {
    return {
      review: { n: reviewN, partition: "area", seed: 0 },
      verify: { n: verifyN, partition: "angle", seed: 0, angles: [...defaultAngles] },
    };
  }

  function threeCards(): string {
    return stackPlan("Fan-out DoD goal", [planCard("alpha"), planCard("beta"), planCard("gamma")]);
  }

  function oneCard(): string {
    return stackPlan("Fan-out DoD verify goal", [planCard("card-one")]);
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function driveToReview(
    options: RunStackOptions,
    executor: Executor,
    plan = threeCards(),
  ): Promise<Awaited<ReturnType<typeof runStack>>> {
    const discover = new FakeExecutor((input) =>
      ok(input, input.step.id === "discover" ? draft("# approved spec") : plan),
    );
    await runStack({ ...options, executor: discover });
    return runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
  }

  async function driveToVerify(
    options: RunStackOptions,
    executor: Executor,
    plan = oneCard(),
  ): Promise<Awaited<ReturnType<typeof runStack>>> {
    const discover = new FakeExecutor((input) =>
      ok(input, input.step.id === "discover" ? draft("# approved spec") : plan),
    );
    await runStack({ ...options, executor: discover });
    return runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
  }

  function nodeSlots(result: Awaited<ReturnType<typeof runStack>>): StepExecution[] {
    return result.state.steps.filter((step) => step.stepId.includes("-node-"));
  }

  function activeManifest(result: Awaited<ReturnType<typeof runStack>>): FanoutManifest {
    const manifest = result.state.stack?.fanout;
    if (manifest === undefined) assert.fail("expected an active fan-out manifest");
    return manifest;
  }

  async function reviewFixture(order: number[]): Promise<{
    result: Awaited<ReturnType<typeof runStack>>;
    executor: FakeExecutor;
    options: RunStackOptions;
  }> {
    const dir = gitRepo();
    const executor = new FakeExecutor(async (input) => {
      if (input.step.id === "plan") return ok(input, threeCards());
      const node = /^plan-review-g1-node-(\d+)$/.exec(input.step.id);
      if (node !== null) {
        const index = Number(node[1]);
        await sleep(order[index]);
        if (index === 0) return ok(input, review("pass"));
        if (index === 1) {
          // M7/R3: a critical finding outside the node focus must still reach the aggregate.
          return ok(input, review("changes_requested", "Critical regression outside focus in alpha", "code", "critical"));
        }
        return ok(input, review("blocked", "Beta area cannot be inspected without the provider", "environment"));
      }
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    });
    const options = baseOptions(executor, {
      projectDir: dir,
      workDir: dir,
      fanout: fixtureFanout(3),
    });
    const result = await driveToReview(options, executor);
    return { result, executor, options };
  }

  void it("reviews three areas with three read-only sessions and a deterministic blocked aggregate", async () => {
    const first = await reviewFixture([0, 10, 20]);
    const second = await reviewFixture([20, 0, 10]);

    for (const fixture of [first, second]) {
      const { result, executor } = fixture;
      assert.equal(result.state.status, "blocked", result.state.error ?? "unexpected status");
      const manifest = activeManifest(result);
      assert.equal(manifest.phase, "plan_review");
      assert.equal(manifest.status, "aggregated");
      assert.equal(manifest.partition, "area");
      assert.equal(manifest.n, 3);
      assert.equal(manifest.generation, 1);
      assert.deepEqual(manifest.pool, ["alpha", "beta", "gamma"]);
      assert.deepEqual(manifest.nodes.map((node) => node.focus), [["alpha"], ["beta"], ["gamma"]]);

      const aggregate = manifest.aggregate;
      if (aggregate === undefined) assert.fail("expected an aggregate verdict");
      assert.equal(aggregate.verdict.verdict, "blocked");
      assert.equal(aggregate.verdict.defect, "environment");
      assert.ok(
        aggregate.verdict.findings.some(
          (finding) => finding.severity === "critical" && /outside focus/.test(finding.problem),
        ),
        "the outside-focus critical finding is missing from the aggregate",
      );

      // Aggregate is valid JSON verdict and available at the legacy slot id.
      const slot = result.state.steps.find((step) => step.stepId === "plan-review");
      if (slot === undefined) assert.fail("expected the legacy plan-review aggregate slot");
      assert.equal(slot.sessionID, "");
      assert.equal(slot.cost, 0);
      assert.equal(slot.attempt, 1);
      assert.deepEqual(parseVerdict(slot.text), aggregate.verdict);

      // Read-only evidence must be recorded and unchanged before/after.
      assert.ok(manifest.fingerprintBefore);
      assert.equal(manifest.fingerprintBefore, manifest.fingerprintAfter);
      assert.deepEqual(manifest.hashBefore, manifest.hashAfter);

      // Exactly three node sessions, each with its own cost/model/sessionID.
      const slots = nodeSlots(result);
      assert.equal(slots.length, 3);
      for (const step of slots) {
        assert.equal(step.status, "succeeded");
        assert.equal(step.cost, 0.001);
        assert.equal(step.costKnown, true);
        assert.equal(step.model, "test/model#high");
        assert.equal(step.sessionID, `ses-${step.stepId}`);
      }
      assert.equal(executor.inputs.filter((input) => input.step.id.includes("-node-")).length, 3);
      assert.equal(executor.calls.includes("plan-review"), false);
    }

    assert.equal(
      first.result.state.stack?.fanout?.aggregate?.aggregateHash,
      second.result.state.stack?.fanout?.aggregate?.aggregateHash,
    );
  });

  async function verifyBlockedFixture(order: number[]): Promise<{
    result: Awaited<ReturnType<typeof runStack>>;
    executor: FakeExecutor;
  }> {
    const dir = gitRepo();
    const executor = new FakeExecutor(async (input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      const node = /^verify-card-one-g1-node-(\d+)$/.exec(input.step.id);
      if (node !== null) {
        const index = Number(node[1]);
        await sleep(order[index]);
        return ok(input, index === 1 ? verifyVerdict("blocked") : verifyVerdict("pass"));
      }
      return ok(input, "must not close");
    });
    const options = baseOptions(executor, {
      projectDir: dir,
      workDir: dir,
      fanout: fixtureFanout(1, 3),
    });
    const result = await driveToVerify(options, executor);
    return { result, executor };
  }

  void it("verifies four angles on three nodes and blocks on [pass, blocked(environment)]", async () => {
    const first = await verifyBlockedFixture([0, 10, 20]);
    const second = await verifyBlockedFixture([20, 0, 10]);

    for (const fixture of [first, second]) {
      const { result, executor } = fixture;
      assert.equal(result.state.status, "blocked", result.state.error ?? "unexpected status");
      assert.match(result.state.error ?? "", /Verdict: blocked/);
      assert.equal(stackExitCode(result.state), 2);
      assert.equal(result.state.apply, undefined);
      assert.equal(executor.calls.includes("close"), false);
      assert.equal(executor.calls.includes("apply"), false);

      const manifest = activeManifest(result);
      assert.equal(manifest.phase, "verifying");
      assert.equal(manifest.card, "card-one");
      assert.equal(manifest.n, 3);
      assert.equal(manifest.status, "aggregated");
      const aggregate = manifest.aggregate;
      if (aggregate === undefined) assert.fail("expected an aggregate verdict");
      assert.equal(aggregate.verdict.verdict, "blocked");
      assert.equal(aggregate.verdict.defect, "environment");
      assert.ok((manifest.coverage ?? []).length > 0, "blocked(environment) must record an uncovered angle");

      const assigned = manifest.nodes.flatMap((node) => node.focus);
      assert.equal(manifest.nodes.length, 3);
      for (const node of manifest.nodes) assert.ok(node.focus.length > 0);
      assert.deepEqual([...assigned].sort(), [...defaultAngles].sort());

      const slot = result.state.steps.find((step) => step.stepId === "verify-card-one");
      if (slot === undefined) assert.fail("expected the legacy verify-card-one aggregate slot");
      assert.equal(slot.sessionID, "");
      assert.equal(slot.cost, 0);
      assert.deepEqual(parseVerdict(slot.text), aggregate.verdict);

      assert.equal(nodeSlots(result).length, 3);
      assert.equal(executor.inputs.filter((input) => input.step.id.includes("-node-")).length, 3);
      assert.equal(executor.calls.includes("verify-card-one"), false);
    }

    assert.equal(
      first.result.state.stack?.fanout?.aggregate?.aggregateHash,
      second.result.state.stack?.fanout?.aggregate?.aggregateHash,
    );
  });

  void it("takes a verify pass into closing with aggregate evidence in the close report", async () => {
    const dir = gitRepo();
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, oneCard());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-card-one-g")) return ok(input, verifyVerdict("pass"));
      if (input.step.id === "close") return ok(input, "Documentation and invariants are current");
      return ok(input, draft("# approved spec"));
    });
    const options = baseOptions(executor, {
      projectDir: dir,
      workDir: dir,
      fanout: fixtureFanout(1, 3),
    });

    const result = await driveToVerify(options, executor);

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(result.state.stack?.phase, "closing");
    assert.equal(result.state.apply, undefined);
    const aggregate = result.state.steps.find((step) => step.stepId === "verify-card-one");
    assert.equal(aggregate?.verdict?.verdict, "pass");
    assert.equal(aggregate?.sessionID, "");

    const closeInput = executor.inputs.find((input) => input.step.id === "close");
    if (closeInput === undefined) assert.fail("expected a close session");
    assert.match(closeInput.prompt, /Verdict: pass/);
    assert.match(closeInput.prompt, /### 1\. card-one/);
    assert.doesNotMatch(closeInput.prompt, /Verdict evidence is missing/);

    const runDir = runDirFor(dir, options.runId);
    const report = fs.readFileSync(path.join(runDir, "close-report.md"), "utf-8");
    assert.match(report, /\| 1 \| card-one \| pass \|/);
    assert.match(report, /test\/model#high/);
    assert.doesNotMatch(report, /missing|unknown/);

    const runMd = fs.readFileSync(path.join(runDir, "run.md"), "utf-8");
    assert.match(runMd, /### verify card-one generation 1/);
    assert.equal(runMd.split("| index | focus |").length - 1, 1);
    assert.match(runMd, /Closed at:/);
  });

  void it("fails a non-git plan_review resume before any fan-out session (M8/R3)", async () => {
    const dir = gitRepo();
    const firstExecutor = new FakeExecutor((input) => {
      if (input.step.id === "discover") return ok(input, draft("# approved spec"));
      if (input.step.id === "plan") return ok(input, threeCards());
      if (input.step.id === "plan-review") {
        return { ...ok(input, ""), status: "failed", error: "reviewer unavailable" };
      }
      return ok(input, draft("# approved spec"));
    });
    const options = baseOptions(firstExecutor, {
      projectDir: dir,
      workDir: dir,
      fanout: fixtureFanout(1),
    });
    await runStack(options);
    const first = await runStack({
      ...options,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    assert.equal(first.state.stack?.phase, "plan_review");
    assert.equal(first.state.stack?.fanout, undefined);

    // Crafted resume: SPEC.md, PLAN.md and plan.json (with hashes) already exist,
    // but the work directory is not a git worktree.
    const nonGit = tempDir();
    fs.cpSync(dir, nonGit, {
      recursive: true,
      filter: (source) => path.basename(source) !== ".git",
    });
    const runFile = path.join(runDirFor(nonGit, options.runId), "run.json");
    const checkpoint = JSON.parse(fs.readFileSync(runFile, "utf-8")) as RunState;
    checkpoint.workDir = nonGit;
    checkpoint.projectDir = nonGit;
    // The single reviewer slot was never part of a fan-out generation; drop it so
    // the crafted checkpoint is a clean pre-fan-out plan_review state.
    checkpoint.steps = checkpoint.steps.filter((step) => step.stepId !== "plan-review");
    fs.writeFileSync(runFile, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");

    assert.equal(fs.existsSync(path.join(nonGit, "SPEC.md")), true);
    assert.equal(fs.existsSync(path.join(nonGit, "PLAN.md")), true);
    assert.equal(fs.existsSync(path.join(nonGit, "plan.json")), true);

    const resumeExecutor = new FakeExecutor((input) => ok(input, review("pass")));
    const resumed = await runStack({
      ...options,
      projectDir: nonGit,
      workDir: nonGit,
      fanout: fixtureFanout(3),
      executor: resumeExecutor,
      resume: loadRunState(nonGit, options.runId),
    });

    assert.equal(resumed.state.status, "failed");
    assert.match(
      resumed.state.error ?? "",
      /read-only fingerprint is unavailable|fan-out requires a git worktree/,
    );
    assert.equal(resumed.state.stack?.fanout, undefined);
    assert.equal(resumeExecutor.calls.filter((id) => id.includes("-node-")).length, 0);
  });
});

void describe("runStack plan fanout mode B", () => {
  const runId = "run-stack";

  function planOf(state: RunState): { hash: string } | undefined {
    return (state.stack as { plan?: { hash: string } } | undefined)?.plan;
  }
  function planLimitOf(state: RunState): boolean | undefined {
    return (state.stack as { planLimitRework?: boolean } | undefined)?.planLimitRework;
  }
  function planReworkOf(state: RunState): number | undefined {
    return (state.stack as { planRework?: number } | undefined)?.planRework;
  }

  function planText(goal: string, cardId: string): string {
    return stackPlan(goal, [planCard(cardId)]);
  }

  function judgeText(entries: [number, number, number, number, number][]): string {
    return JSON.stringify({
      scores: entries.map(([index, specCoverage, atomicity, verifiability, riskAndRollback]) => ({
        index,
        specCoverage,
        atomicity,
        verifiability,
        riskAndRollback,
        comment: `candidate ${index} assessed`,
      })),
    });
  }

  function bSettings(n: number, select: "rubric" | "off" = "rubric"): FanoutSettings {
    return {
      review: { n: 1, partition: "area", seed: 0 },
      verify: { n: 1, partition: "angle", seed: 0, angles: ["spec", "regressions", "state", "security"] },
      plan: { n, select },
    };
  }

  function bOptions(
    executor: Executor,
    dir: string,
    n: number,
    overrides: Partial<RunStackOptions> = {},
    select: "rubric" | "off" = "rubric",
  ): RunStackOptions {
    return baseOptions(executor, {
      projectDir: dir,
      workDir: dir,
      fanout: bSettings(n, select),
      ...overrides,
    });
  }

  async function discoverOnly(options: RunStackOptions): Promise<void> {
    const discover = new FakeExecutor((input) =>
      input.step.id === "discover" ? ok(input, draft("# approved spec")) : ok(input, stackPlan()),
    );
    await runStack({ ...options, executor: discover });
  }

  async function runApproved(options: RunStackOptions, executor: Executor) {
    return runStack({
      ...options,
      executor,
      resume: loadRunState(options.projectDir, options.runId),
      approveSpec: true,
    });
  }

  function bBehavior(
    texts: ReadonlyMap<string, string>,
    judge: string,
    reviewText: string = review("pass"),
  ): (input: ExecutorInput) => StepExecution {
    return (input) => {
      const text = texts.get(input.step.id);
      if (text !== undefined) return ok(input, text);
      if (input.step.id.startsWith("plan-g") && input.step.id.endsWith("-judge"))
        return ok(input, judge);
      if (input.step.id === "plan-review") return ok(input, reviewText);
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft("# approved spec"));
    };
  }

  function nodeTexts(...texts: string[]): Map<string, string> {
    return new Map(texts.map((text, index) => [`plan-g1-node-${index}`, text]));
  }

  function threePlans(): Map<string, string> {
    return nodeTexts(
      planText("Goal A", "alpha"),
      planText("Goal B", "beta"),
      planText("Goal C", "gamma"),
    );
  }

  const equalJudge = judgeText([
    [0, 3, 3, 3, 3],
    [1, 3, 3, 3, 3],
    [2, 3, 3, 3, 3],
  ]);

  function plannerInputs(executor: FakeExecutor): ExecutorInput[] {
    return executor.inputs.filter((input) => /^plan-g\d+-node-/.test(input.step.id));
  }

  function judgeInputs(executor: FakeExecutor): ExecutorInput[] {
    return executor.inputs.filter((input) => /^plan-g\d+-judge$/.test(input.step.id));
  }

  void it("runs exactly n planner sessions with deterministic accents and one model", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const executor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    const result = await runApproved(options, executor);

    const calls = plannerInputs(executor);
    assert.deepEqual(
      calls.map((input) => input.step.id),
      ["plan-g1-node-0", "plan-g1-node-1", "plan-g1-node-2"],
    );
    for (const input of calls) {
      assert.equal(input.step.agent, agents.planner);
      assert.deepEqual(input.step.permissions, stackPermissions("planner"));
    }
    const models = new Set(
      result.state.steps
        .filter((step) => /^plan-g\d+-node-/.test(step.stepId))
        .map((step) => step.model),
    );
    assert.equal(models.size, 1);
    const prompts = calls.map((input) => input.prompt);
    assert.equal(prompts[0].includes("Акцент кандидата:"), false);
    assert.equal(prompts[1].replace(planAccentBlock(1), ""), prompts[0]);
    assert.equal(prompts[2].replace(planAccentBlock(2), ""), prompts[0]);
    assert.match(prompts[1], /Акцент кандидата: Акцент: минимальность и откат/);
    assert.match(prompts[2], /Акцент кандидата: Акцент: проверяемость/);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(runDirFor(dir, runId), "run.json"), "utf-8"),
    ) as RunState;
    assert.equal(persisted.steps.filter((step) => /^plan-g\d+-node-/.test(step.stepId)).length, 3);
  });

  void it("writes only the winner plan and its hash", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 3, 3, 3, 3],
      [2, 5, 5, 5, 5],
    ]);
    const executor = new FakeExecutor(bBehavior(threePlans(), judge));
    const result = await runApproved(options, executor);

    assert.equal(result.state.stack?.lastPlanFanout?.winner, 2);
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Goal C");
    const markdown = fs.readFileSync(path.join(dir, "PLAN.md"), "utf-8");
    assert.match(markdown, /Goal C/);
    assert.doesNotMatch(markdown, /Goal [AB]/);
    assert.equal(planOf(result.state)?.hash, hash(markdown));
    assert.equal(result.state.stack?.planFanout, undefined);
  });

  void it("excludes invalid candidates while at least one is valid", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const tooMany = stackPlan(
      "Goal too many",
      Array.from({ length: 9 }, (_unused, index) => planCard(`card-${index}`)),
    );
    const texts = nodeTexts(planText("Goal A", "alpha"), "this is not a plan", tooMany);
    const executor = new FakeExecutor(bBehavior(texts, judgeText([[0, 4, 4, 4, 4]])));
    const result = await runApproved(options, executor);

    assert.equal(result.state.stack?.lastPlanFanout?.winner, 0);
    assert.deepEqual(
      result.state.stack?.lastPlanFanout?.nodes.map((node) => node.valid),
      [true, false, false],
    );
    assert.ok(result.state.stack?.lastPlanFanout?.nodes[1].invalidReason);
    assert.ok(result.state.stack?.lastPlanFanout?.nodes[2].invalidReason);
    assert.notEqual(planLimitOf(result.state), true);
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Goal A");
  });

  void it("excludes a mechanical-without-files candidate and never picks it as winner", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const scopeDefect = stackPlan("Goal A", [{ ...planCard("alpha"), kind: "mechanical" }]);
    const texts = nodeTexts(scopeDefect, planText("Goal B", "beta"), planText("Goal C", "gamma"));
    const executor = new FakeExecutor(bBehavior(texts, judgeText([
      [1, 3, 3, 3, 3],
      [2, 5, 5, 5, 5],
    ])));
    const result = await runApproved(options, executor);

    assert.equal(result.state.stack?.lastPlanFanout?.winner, 2);
    assert.deepEqual(
      result.state.stack?.lastPlanFanout?.nodes.map((node) => node.valid),
      [false, true, true],
    );
    assert.match(
      result.state.stack?.lastPlanFanout?.nodes[0].invalidReason ?? "",
      /mechanical cards must declare files: alpha/,
    );
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Goal C");
  });

  void it("fails the phase when every candidate omits files for a mechanical card", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const defect = (goal: string, cardId: string): string =>
      stackPlan(goal, [{ ...planCard(cardId), kind: "mechanical" }]);
    const texts = nodeTexts(defect("Goal A", "alpha"), defect("Goal B", "beta"), defect("Goal C", "gamma"));
    const executor = new FakeExecutor(bBehavior(texts, equalJudge));
    const result = await runApproved(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /no valid candidate/);
    assert.match(result.state.error ?? "", /mechanical cards must declare files/);
    assert.equal(judgeInputs(executor).length, 0);
    assert.equal(fs.existsSync(path.join(dir, "plan.json")), false);
  });

  void it("continues selection when one candidate session fails and others are valid", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const base = bBehavior(threePlans(), judgeText([
      [0, 2, 2, 2, 2],
      [2, 5, 5, 5, 5],
    ]));
    const executor = new FakeExecutor((input) =>
      input.step.id === "plan-g1-node-1"
        ? { ...ok(input, ""), status: "failed" as const, error: "planner exploded" }
        : base(input),
    );
    const result = await runApproved(options, executor);

    assert.equal(result.state.stack?.lastPlanFanout?.winner, 2);
    const failedSlot = result.state.steps.find((step) => step.stepId === "plan-g1-node-1");
    assert.equal(failedSlot?.status, "failed");
    assert.equal(failedSlot?.error, "planner exploded");
    assert.equal(judgeInputs(executor).length, 1);
    assert.match(judgeInputs(executor)[0].prompt, /### Кандидат 0/);
    assert.match(judgeInputs(executor)[0].prompt, /### Кандидат 2/);
    assert.doesNotMatch(judgeInputs(executor)[0].prompt, /### Кандидат 1/);
    assert.notEqual(planLimitOf(result.state), true);
  });

  void it("fails the phase when every candidate is invalid without touching PLAN.md", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "PLAN.md"), "OLD PLAN\n", "utf-8");
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const tooMany = stackPlan(
      "Goal too many",
      Array.from({ length: 9 }, (_unused, index) => planCard(`card-${index}`)),
    );
    const texts = nodeTexts("prose one", "prose two", tooMany);
    const executor = new FakeExecutor(bBehavior(texts, equalJudge));
    const result = await runApproved(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /no valid candidate/);
    assert.equal(fs.readFileSync(path.join(dir, "PLAN.md"), "utf-8"), "OLD PLAN\n");
    assert.equal(fs.existsSync(path.join(dir, "plan.json")), false);
    assert.equal(judgeInputs(executor).length, 0);
    assert.notEqual(planLimitOf(result.state), true);
  });

  void it("fails the phase on invalid judge scores", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const missing = judgeText([
      [0, 3, 3, 3, 3],
      [1, 3, 3, 3, 3],
    ]);
    const executor = new FakeExecutor(bBehavior(threePlans(), missing));
    const result = await runApproved(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /invalid scores/);
    assert.equal(fs.existsSync(path.join(dir, "PLAN.md")), false);
    assert.equal(result.state.stack?.planFanout?.scores, undefined);
    assert.equal(result.state.stack?.lastPlanFanout, undefined);
  });

  void it("aborts before any session when the planner price is unknown under --max-cost", async () => {
    const dir = tempDir();
    const modelFor = (step: { id: string }): string =>
      /^plan-g\d+-node-/.test(step.id) ? "unknown/model" : "opencode-go/deepseek-v4.1-flash#max";
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3, { maxCost: 5, modelFor });
    await discoverOnly(options);
    const executor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    await assert.rejects(
      () => runApproved(options, executor),
      /cost is unknown for model unknown\/model/,
    );
    assert.equal(executor.calls.length, 0);
  });

  void it("aborts before any session when the judge price is unknown under --max-cost", async () => {
    const dir = tempDir();
    const modelFor = (step: { id: string }): string =>
      /^plan-g\d+-judge$/.test(step.id) ? "unknown/model" : "opencode-go/deepseek-v4.1-flash#max";
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3, { maxCost: 5, modelFor });
    await discoverOnly(options);
    const executor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    await assert.rejects(
      () => runApproved(options, executor),
      /cost is unknown for model unknown\/model/,
    );
    assert.equal(executor.calls.length, 0);
  });

  void it("rejects a wave when maxSteps leaves fewer sessions than runnable", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3, {
      budgetFor: (agent) => (agent === "planner" ? { maxSteps: 2 } : undefined),
    });
    await discoverOnly(options);
    const executor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    await assert.rejects(
      () => runApproved(options, executor),
      (error: unknown) => error instanceof FanoutInputError && error.code === "invalid_input",
    );
    assert.equal(executor.calls.length, 0);
  });

  void it("fails the phase when the judge session cost is unknown under --max-cost", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3, { maxCost: 5 });
    await discoverOnly(options);
    const base = bBehavior(threePlans(), equalJudge);
    const executor = new FakeExecutor((input) =>
      /^plan-g\d+-judge$/.test(input.step.id)
        ? { ...ok(input, equalJudge), cost: undefined, costKnown: false }
        : base(input),
    );
    const result = await runApproved(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cost is unknown/);
    assert.equal(result.state.stack?.planFanout?.scores, undefined);
    assert.equal(fs.existsSync(path.join(dir, "PLAN.md")), false);
    const judgeSlot = result.state.steps.find((step) => step.stepId === "plan-g1-judge");
    assert.equal(judgeSlot?.status, "failed");
  });

  void it("sums candidate and judge cost and keeps unknown distinct from zero", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3, { maxCost: 10 });
    await discoverOnly(options);
    const base = bBehavior(threePlans(), equalJudge);
    const costByPattern = (stepId: string): number => {
      if (/^plan-g\d+-node-/.test(stepId)) return 0.01;
      if (/^plan-g\d+-judge$/.test(stepId)) return 0.02;
      if (stepId === "plan-review") return 0.01;
      return 0.001;
    };
    const executor = new FakeExecutor((input) => ({
      ...base(input),
      cost: costByPattern(input.step.id),
    }));
    const result = await runApproved(options, executor);

    // Happy path under --max-cost: wave -> judge -> selected -> plan written
    // -> first plan_review step launched with sticky costKnown cleared.
    assert.equal(executor.calls.includes("plan-review"), true);
    assert.equal(result.state.stack?.lastPlanFanout?.winner, 0);
    assert.equal(fs.existsSync(path.join(dir, "PLAN.md")), true);
    assert.equal(isRunCostKnown(result.state), true);
    const expected = result.state.steps.reduce(
      (sum, step) => sum + costByPattern(step.stepId),
      0,
    );
    assert.ok(Math.abs(totalCost(result.state) - expected) < 1e-9);

    // Unknown cost stays unknown, never rendered as a known zero.
    const dir2 = tempDir();
    const options2 = bOptions(new FakeExecutor((input) => ok(input, "")), dir2, 3);
    await discoverOnly(options2);
    const base2 = bBehavior(threePlans(), equalJudge);
    const executor2 = new FakeExecutor((input) =>
      input.step.id === "plan-g1-node-1"
        ? { ...base2(input), cost: undefined, costKnown: false }
        : base2(input),
    );
    const unknownRun = await runApproved(options2, executor2);
    assert.equal(isRunCostKnown(unknownRun.state), false);
    assert.equal(unknownRun.state.stack?.lastPlanFanout?.winner, 0);
    const artifact = JSON.parse(
      fs.readFileSync(path.join(runDirFor(dir2, runId), "plan-candidate-1.json"), "utf-8"),
    ) as { costKnown: boolean };
    assert.equal(artifact.costKnown, false);
  });

  void it("counts paid candidate sessions in agent usage", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const executor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    const result = await runApproved(options, executor);

    assert.deepEqual(result.state.stack?.agentUsage?.planner, {
      cost: 0.003,
      costKnown: true,
      sessions: 3,
    });
    assert.equal(result.state.stack?.agentUsage?.reviewer?.sessions, 2);
  });

  void it("writes candidate and phase artifacts with validation reasons and chosen scores", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const texts = threePlans();
    const executor = new FakeExecutor(bBehavior(texts, equalJudge));
    const result = await runApproved(options, executor);
    assert.equal(result.state.stack?.lastPlanFanout?.winner, 0);

    const runDir = runDirFor(dir, runId);
    for (let index = 0; index < 3; index += 1) {
      const artifact = JSON.parse(
        fs.readFileSync(path.join(runDir, `plan-candidate-${index}.json`), "utf-8"),
      ) as Record<string, unknown>;
      assert.equal(artifact.index, index);
      assert.equal(artifact.accent, PLAN_FANOUT_ACCENTS[index]);
      assert.equal(artifact.text, texts.get(`plan-g1-node-${index}`));
      assert.equal(artifact.valid, true);
      assert.equal(artifact.sessionID, `ses-plan-g1-node-${index}`);
      assert.equal(artifact.cost, 0.001);
      assert.equal(artifact.costKnown, true);
      assert.equal(artifact.attempt, 1);
      assert.equal((artifact.plan as { goal: string }).goal, `Goal ${"ABC"[index]}`);
    }
    const phase = JSON.parse(fs.readFileSync(path.join(runDir, "plan-fanout.json"), "utf-8")) as {
      judge: { stepId: string };
      scores: unknown[];
      winner: number;
      tieBreak: string;
      hashBefore: { spec: string };
    };
    assert.equal(phase.judge.stepId, "plan-g1-judge");
    assert.equal(phase.scores.length, 3);
    assert.equal(phase.winner, 0);
    assert.equal(phase.tieBreak, "lowest-index");
    assert.equal(phase.hashBefore.spec, hash(fs.readFileSync(path.join(dir, "SPEC.md"), "utf-8")));
    assert.equal(fs.existsSync(path.join(runDir, "plan-fanout.md")), true);
  });

  void it("routes a changes_requested plan to one single-planner rework", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const texts = threePlans();
    texts.set("plan", planText("Revised goal", "alpha"));
    const base = bBehavior(texts, equalJudge, review("changes_requested"));
    const executor = new FakeExecutor(base);
    const result = await runApproved(options, executor);

    assert.equal(result.state.status, "blocked");
    assert.equal(stackExitCode(result.state), 2);
    assert.deepEqual(
      executor.calls.filter((id) => id === "plan"),
      ["plan"],
    );
    assert.equal(plannerInputs(executor).length, 3);
    assert.equal(judgeInputs(executor).length, 1);
    assert.equal(planReworkOf(result.state), 1);
    assert.equal(result.state.stack?.lastPlanFanout?.winner, 0);
  });

  void it("keeps the planner prompt byte-identical without an accent", () => {
    const base = buildStackPlannerPrompt("task", "# spec");
    assert.equal(buildStackPlannerPrompt("task", "# spec", undefined, [], planAccentBlock(0)), base);
    const withAccent = buildStackPlannerPrompt("task", "# spec", undefined, [], planAccentBlock(1));
    assert.equal(withAccent.replace(planAccentBlock(1), ""), base);
    assert.ok(withAccent.indexOf("Акцент кандидата:") < withAccent.indexOf("## Формат ответа"));
    assert.equal(withAccent.split("Акцент кандидата:").length - 1, 1);
  });

  void it("keeps strict n=1 behavior when plan fan-out is configured off", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 1, {}, "off");
    await discoverOnly(options);
    const texts = new Map([["plan", planText("Single goal", "alpha")]]);
    const executor = new FakeExecutor(bBehavior(texts, equalJudge));
    const result = await runApproved(options, executor);

    assert.deepEqual(
      executor.calls.filter((id) => id === "plan"),
      ["plan"],
    );
    assert.equal(plannerInputs(executor).length, 0);
    assert.equal(judgeInputs(executor).length, 0);
    assert.equal(result.state.stack?.planFanout, undefined);
    assert.equal(result.state.stack?.lastPlanFanout, undefined);
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Single goal");
  });

  void it("rebuilds valid candidates and the winner from candidate slots on resume", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    await discoverOnly(options);
    const texts = nodeTexts(planText("Goal A", "alpha"), "this is not a plan");
    const badJudge = judgeText([[1, 5, 5, 5, 5]]);
    const first = new FakeExecutor(bBehavior(texts, badJudge));
    const firstRun = await runApproved(options, first);
    assert.equal(firstRun.state.status, "failed");

    const runDir = runDirFor(dir, runId);
    const checkpoint = loadRunState(dir, runId);
    const stack = checkpoint.stack;
    if (stack?.phase !== "planning" || stack.planFanout === undefined) {
      assert.fail("expected a planning checkpoint with a plan fan-out manifest");
    }
    stack.planFanout.status = "running";
    delete stack.planFanout.judge;
    checkpoint.steps = checkpoint.steps.filter((step) => step.stepId !== "plan-g1-judge");
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(checkpoint, null, 2)}\n`, "utf-8");
    for (const index of [0, 1]) {
      fs.rmSync(path.join(runDir, `plan-candidate-${index}.json`), { force: true });
    }
    assert.equal(fs.existsSync(path.join(runDir, "plan-candidate-0.json")), false);

    // A damaged valid slot is a broken checkpoint, not an empty candidate list.
    const damaged = loadRunState(dir, runId);
    const validSlot = damaged.steps.find((step) => step.stepId === "plan-g1-node-0");
    assert.ok(validSlot);
    const originalText = validSlot.text;
    validSlot.text = "{{{ broken";
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(damaged, null, 2)}\n`, "utf-8");
    const brokenExecutor = new FakeExecutor((input) => ok(input, judgeText([[0, 4, 4, 4, 4]])));
    await assert.rejects(
      () =>
        runStack({
          ...options,
          executor: brokenExecutor,
          resume: loadRunState(dir, runId),
        }),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(brokenExecutor.calls.length, 0);

    validSlot.text = originalText;
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(damaged, null, 2)}\n`, "utf-8");
    const resumeExecutor = new FakeExecutor(
      bBehavior(new Map(), judgeText([[0, 4, 4, 4, 4]])),
    );
    const resumed = await runStack({
      ...options,
      executor: resumeExecutor,
      resume: loadRunState(dir, runId),
    });

    assert.equal(plannerInputs(resumeExecutor).length, 0);
    assert.equal(judgeInputs(resumeExecutor).length, 1);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 0);
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Goal A");
  });

  // ---- C4: checkpoint / resume / mixed-mode helpers ----

  type MutableStack = {
    phase: string;
    planFanout?: PlanFanoutManifest;
    planFanoutGeneration?: number;
    lastPlanFanout?: unknown;
    plan?: unknown;
    planRework?: number;
    reworkFeedback?: string;
  };

  function mutableStack(state: RunState): MutableStack {
    assert.ok(state.stack);
    return state.stack as unknown as MutableStack;
  }

  function saveCheckpoint(dir: string, state: RunState): void {
    fs.writeFileSync(
      path.join(runDirFor(dir, runId), "run.json"),
      `${JSON.stringify(state, null, 2)}\n`,
      "utf-8",
    );
  }

  function resumeFrom(dir: string, options: RunStackOptions, executor: Executor) {
    return runStack({ ...options, executor, resume: loadRunState(dir, runId) });
  }

  function judgeFails(input: ExecutorInput): StepExecution {
    return { ...ok(input, ""), status: "failed" as const, error: "judge exploded" };
  }

  /** First run whose wave finishes but whose judge session fails (status `judging`). */
  async function judgeFailedRun(
    dir: string,
    options: RunStackOptions,
    texts: Map<string, string>,
  ) {
    const base = bBehavior(texts, equalJudge);
    const executor = new FakeExecutor((input) =>
      /^plan-g\d+-judge$/.test(input.step.id) ? judgeFails(input) : base(input),
    );
    const result = await runApproved(options, executor);
    assert.equal(result.state.status, "failed");
    assert.equal(mutableStack(result.state).planFanout?.status, "judging");
    return result;
  }

  /** Rewind a judging checkpoint to a terminal wave (`running`, no judge slot). */
  function rewindToWave(dir: string): RunState {
    const checkpoint = loadRunState(dir, runId);
    const stack = mutableStack(checkpoint);
    assert.ok(stack.planFanout);
    stack.planFanout.status = "running";
    delete stack.planFanout.judge;
    delete stack.planFanout.scores;
    delete stack.planFanout.winner;
    delete stack.planFanout.tieBreak;
    checkpoint.steps = checkpoint.steps.filter((step) => step.stepId !== "plan-g1-judge");
    saveCheckpoint(dir, checkpoint);
    return checkpoint;
  }

  /** Leave a succeeded judge slot with `text` and no scores, as after a crash. */
  function storeJudgeText(dir: string, text: string): RunState {
    const checkpoint = loadRunState(dir, runId);
    const stack = mutableStack(checkpoint);
    const slot = checkpoint.steps.find((step) => step.stepId === "plan-g1-judge");
    assert.ok(slot);
    slot.status = "succeeded";
    slot.text = text;
    slot.costKnown = true;
    delete slot.error;
    assert.ok(stack.planFanout?.judge);
    stack.planFanout.judge = {
      ...stack.planFanout.judge,
      sessionID: slot.sessionID,
      cost: slot.cost ?? 0,
      costKnown: true,
    };
    saveCheckpoint(dir, checkpoint);
    return checkpoint;
  }

  /** Rebuild an active `selected` manifest over a completed wave, plan files removed. */
  function restoreSelected(dir: string, tamper?: (manifest: PlanFanoutManifest) => void): void {
    const checkpoint = loadRunState(dir, runId);
    const stack = mutableStack(checkpoint);
    const summary = stack.lastPlanFanout as {
      generation: number;
      n: number;
      specHash: string;
      nodes: { index: number; accent: string; valid: boolean; invalidReason?: string }[];
      scores: PlanFanoutManifest["scores"];
      winner: number;
      tieBreak: "unique" | "lowest-index";
    };
    const judgeSlot = checkpoint.steps.find((step) => step.stepId === "plan-g1-judge");
    const manifest: PlanFanoutManifest = {
      generation: summary.generation,
      n: summary.n,
      select: "rubric",
      nodes: summary.nodes.map((node) => ({
        index: node.index,
        stepId: `plan-g${summary.generation}-node-${node.index}`,
        accent: node.accent,
        state: "done",
        valid: node.valid,
        ...(node.invalidReason !== undefined ? { invalidReason: node.invalidReason } : {}),
      })),
      status: "selected",
      hashBefore: { spec: summary.specHash },
      judge: {
        stepId: "plan-g1-judge",
        model: judgeSlot?.model ?? "test/model#high",
        attempt: 1,
        sessionID: judgeSlot?.sessionID ?? "ses-plan-g1-judge",
        cost: judgeSlot?.cost ?? 0.001,
        costKnown: true,
      },
      scores: summary.scores,
      winner: summary.winner,
      tieBreak: summary.tieBreak,
      selectedAt: new Date().toISOString(),
    };
    tamper?.(manifest);
    stack.phase = "planning";
    delete stack.plan;
    stack.planFanout = manifest;
    saveCheckpoint(dir, checkpoint);
    fs.rmSync(path.join(dir, "PLAN.md"), { force: true });
    fs.rmSync(path.join(dir, "plan.json"), { force: true });
  }

  async function completedWave(dir: string, options: RunStackOptions, executor: Executor) {
    const result = await runApproved(options, executor);
    assert.ok(result.state.stack?.lastPlanFanout);
    return result;
  }

  void it("resumes a wave without repeating succeeded candidates", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const base = bBehavior(threePlans(), equalJudge);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "plan-g1-judge") return judgeFails(input);
      if (input.step.id === "plan-g1-node-2")
        return { ...ok(input, ""), status: "failed" as const, error: "planner exploded" };
      return base(input);
    });
    const firstRun = await runApproved(options, first);
    assert.equal(firstRun.state.status, "failed");
    rewindToWave(dir);

    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 5, 5, 5, 5],
    ]);
    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    const resumed = await resumeFrom(dir, options, resumeExecutor);

    assert.equal(plannerInputs(resumeExecutor).length, 0);
    assert.equal(judgeInputs(resumeExecutor).length, 1);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 1);
    const failedSlot = resumed.state.steps.find((step) => step.stepId === "plan-g1-node-2");
    assert.equal(failedSlot?.status, "failed");
    assert.equal(failedSlot?.attempt, 1);
    assert.equal(failedSlot?.error, "planner exploded");
    assert.equal(resumed.state.steps.find((step) => step.stepId === "plan-g1-node-0")?.cost, 0.001);
  });

  void it("excludes a stale valid:true slot whose plan omits mechanical files on resume", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    await judgeFailedRun(dir, options, threePlans());
    const checkpoint = rewindToWave(dir);
    const stack = mutableStack(checkpoint);
    assert.ok(stack.planFanout);
    assert.equal(stack.planFanout.nodes[2].valid, true);
    const slot = checkpoint.steps.find((step) => step.stepId === "plan-g1-node-2");
    assert.ok(slot);
    slot.text = stackPlan("Goal C", [{ ...planCard("gamma"), kind: "mechanical" }]);
    saveCheckpoint(dir, checkpoint);

    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 5, 5, 5, 5],
    ]);
    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    const resumed = await resumeFrom(dir, options, resumeExecutor);

    assert.equal(plannerInputs(resumeExecutor).length, 0);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 1);
    assert.deepEqual(
      resumed.state.stack?.lastPlanFanout?.nodes.map((node) => node.valid),
      [true, true, false],
    );
    assert.match(
      resumed.state.stack?.lastPlanFanout?.nodes[2].invalidReason ?? "",
      /mechanical cards must declare files: gamma/,
    );
    assert.equal(judgeInputs(resumeExecutor).length, 1);
    assert.doesNotMatch(judgeInputs(resumeExecutor)[0].prompt, /### Кандидат 2/);
  });

  void it("retries only pending and in-flight candidates when a valid candidate exists", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const base = bBehavior(threePlans(), equalJudge);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "plan-g1-judge") return judgeFails(input);
      if (input.step.id === "plan-g1-node-2")
        return { ...ok(input, ""), status: "failed" as const, error: "planner exploded" };
      return base(input);
    });
    await runApproved(options, first);
    const checkpoint = rewindToWave(dir);
    const stack = mutableStack(checkpoint);
    assert.ok(stack.planFanout);
    const node1 = stack.planFanout.nodes[1];
    node1.state = "pending";
    delete node1.valid;
    delete node1.invalidReason;
    const slotIndex = checkpoint.steps.findIndex((step) => step.stepId === "plan-g1-node-1");
    assert.ok(slotIndex >= 0);
    checkpoint.steps[slotIndex] = {
      ...checkpoint.steps[slotIndex],
      status: "failed",
      text: "",
      error: PLAN_FANOUT_PENDING_ERROR,
      sessionID: "",
      cost: 0,
      costKnown: true,
      attempt: 1,
    };
    delete checkpoint.steps[slotIndex].priorCost;
    delete checkpoint.steps[slotIndex].priorCostKnown;
    saveCheckpoint(dir, checkpoint);

    const texts = new Map([["plan-g1-node-1", planText("Goal B", "beta")]]);
    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 5, 5, 5, 5],
    ]);
    const resumeExecutor = new FakeExecutor(bBehavior(texts, judge));
    const resumed = await resumeFrom(dir, options, resumeExecutor);

    assert.deepEqual(
      plannerInputs(resumeExecutor).map((input) => input.step.id),
      ["plan-g1-node-1"],
    );
    assert.equal(resumed.state.steps.find((step) => step.stepId === "plan-g1-node-1")?.attempt, 1);
    const failedSlot = resumed.state.steps.find((step) => step.stepId === "plan-g1-node-2");
    assert.equal(failedSlot?.status, "failed");
    assert.equal(failedSlot?.attempt, 1);
    assert.equal(failedSlot?.error, "planner exploded");
    assert.equal(judgeInputs(resumeExecutor).length, 1);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 1);
  });

  void it("retries a failed judge session and only the judge", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    await discoverOnly(options);
    await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));

    const judge = judgeText([
      [0, 5, 5, 5, 5],
      [1, 2, 2, 2, 2],
    ]);
    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    const resumed = await resumeFrom(dir, options, resumeExecutor);

    assert.equal(plannerInputs(resumeExecutor).length, 0);
    assert.equal(judgeInputs(resumeExecutor).length, 1);
    const judgeSlots = resumed.state.steps.filter((step) => step.stepId === "plan-g1-judge");
    assert.equal(judgeSlots.length, 1);
    assert.equal(judgeSlots[0].attempt, 2);
    assert.equal(judgeSlots[0].priorCost, 0.001);
    assert.equal(judgeSlots[0].status, "succeeded");
    const judgeIndex = resumed.state.steps.findIndex((step) => step.stepId === "plan-g1-judge");
    const artifact = `step-${String(judgeIndex).padStart(2, "0")}-plan-g1-judge-attempt-2.md`;
    assert.equal(fs.existsSync(path.join(runDirFor(dir, runId), artifact)), true);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 0);
  });

  void it("reparses stored judge text instead of a new judge session", async () => {
    const storedText = judgeText([
      [0, 2, 2, 2, 2],
      [1, 5, 5, 5, 5],
    ]);
    async function setup(dir: string): Promise<RunStackOptions> {
      const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
      await discoverOnly(options);
      await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));
      storeJudgeText(dir, storedText);
      return options;
    }

    const dir = tempDir();
    const options = await setup(dir);
    const resumeExecutor = new FakeExecutor(
      bBehavior(new Map(), judgeText([
        [0, 5, 5, 5, 5],
        [1, 2, 2, 2, 2],
      ])),
    );
    const resumed = await resumeFrom(dir, options, resumeExecutor);
    assert.equal(plannerInputs(resumeExecutor).length, 0);
    assert.equal(judgeInputs(resumeExecutor).length, 0);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 1);
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Goal B");

    // Exhausted budgets: reparse still happens before any budget gate.
    const dir2 = tempDir();
    const options2 = await setup(dir2);
    const exhausted: RunStackOptions = {
      ...options2,
      budgetFor: (agent) => (agent === "reviewer" ? { maxSteps: 1 } : undefined),
      maxCost: totalCost(loadRunState(dir2, runId)),
    };
    const resumeExecutor2 = new FakeExecutor(bBehavior(new Map(), storedText));
    const resumed2 = await resumeFrom(dir2, exhausted, resumeExecutor2);
    assert.equal(resumeExecutor2.calls.length, 0);
    assert.equal(resumed2.state.stack?.lastPlanFanout?.winner, 1);
  });

  void it("fails closed on invalid stored judge text", async () => {
    async function setup(dir: string): Promise<RunStackOptions> {
      const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
      await discoverOnly(options);
      await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));
      storeJudgeText(dir, "these are not judge scores");
      return options;
    }

    const dir = tempDir();
    const options = await setup(dir);
    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), equalJudge));
    const failed = await resumeFrom(dir, options, resumeExecutor);
    assert.equal(resumeExecutor.calls.length, 0);
    assert.equal(failed.state.status, "failed");
    assert.match(failed.state.error ?? "", /invalid scores/);
    const judgeSlot = failed.state.steps.find((step) => step.stepId === "plan-g1-judge");
    assert.equal(judgeSlot?.status, "failed");
    assert.equal(mutableStack(failed.state).planFanout?.status, "judging");
    assert.equal(mutableStack(failed.state).planFanout?.scores, undefined);

    const retryExecutor = new FakeExecutor(
      bBehavior(new Map(), judgeText([
        [0, 5, 5, 5, 5],
        [1, 2, 2, 2, 2],
      ])),
    );
    const retried = await resumeFrom(dir, options, retryExecutor);
    assert.equal(plannerInputs(retryExecutor).length, 0);
    assert.equal(judgeInputs(retryExecutor).length, 1);
    assert.equal(retried.state.steps.find((step) => step.stepId === "plan-g1-judge")?.attempt, 2);
    assert.equal(retried.state.stack?.lastPlanFanout?.winner, 0);

    // Exhausted budgets: converting the stored text to failed is not masked by a budget refusal.
    const dir2 = tempDir();
    const options2 = await setup(dir2);
    const exhausted: RunStackOptions = {
      ...options2,
      budgetFor: (agent) => (agent === "reviewer" ? { maxSteps: 1 } : undefined),
      maxCost: totalCost(loadRunState(dir2, runId)),
    };
    const resumeExecutor2 = new FakeExecutor(bBehavior(new Map(), equalJudge));
    const failed2 = await resumeFrom(dir2, exhausted, resumeExecutor2);
    assert.equal(resumeExecutor2.calls.length, 0);
    assert.equal(failed2.state.status, "failed");
    assert.match(failed2.state.error ?? "", /invalid scores/);
    assert.equal(failed2.state.steps.find((step) => step.stepId === "plan-g1-judge")?.status, "failed");
  });

  void it("resumes selected scores without a new judge session", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 3, 3, 3, 3],
      [2, 5, 5, 5, 5],
    ]);
    await completedWave(dir, options, new FakeExecutor(bBehavior(threePlans(), judge)));
    restoreSelected(dir);

    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    const resumed = await resumeFrom(dir, options, resumeExecutor);
    assert.equal(plannerInputs(resumeExecutor).length, 0);
    assert.equal(judgeInputs(resumeExecutor).length, 0);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 2);
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Goal C");
  });

  void it("rejects stored scores whose recomputed winner differs", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 3, 3, 3, 3],
      [2, 5, 5, 5, 5],
    ]);
    await completedWave(dir, options, new FakeExecutor(bBehavior(threePlans(), judge)));
    restoreSelected(dir, (manifest) => {
      manifest.winner = 0;
    });

    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    await assert.rejects(
      () => resumeFrom(dir, options, resumeExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(resumeExecutor.calls.length, 0);
  });

  void it("rejects scores for candidates outside the valid set", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const texts = nodeTexts(planText("Goal A", "alpha"), "this is not a plan", planText("Goal C", "gamma"));
    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [2, 5, 5, 5, 5],
    ]);
    await completedWave(dir, options, new FakeExecutor(bBehavior(texts, judge)));
    restoreSelected(dir, (manifest) => {
      assert.ok(manifest.scores);
      manifest.scores = [
        manifest.scores[0],
        { index: 1, specCoverage: 0, atomicity: 0, verifiability: 0, riskAndRollback: 0, comment: "invalid candidate" },
        manifest.scores[1],
      ];
    });

    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    await assert.rejects(
      () => resumeFrom(dir, options, resumeExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(resumeExecutor.calls.length, 0);
  });

  void it("rejects a plan manifest outside the planning phase", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    await discoverOnly(options);
    await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));
    const checkpoint = loadRunState(dir, runId);
    mutableStack(checkpoint).phase = "plan_review";
    saveCheckpoint(dir, checkpoint);

    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), equalJudge));
    await assert.rejects(
      () => resumeFrom(dir, options, resumeExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(resumeExecutor.calls.length, 0);
  });

  void it("rejects enabling plan fan-out over a legacy planning slot", async () => {
    const dir = tempDir();
    const single = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 1, {}, "off");
    await discoverOnly(single);
    const failing = new FakeExecutor((input) =>
      input.step.id === "plan"
        ? { ...ok(input, ""), status: "failed" as const, error: "planner exploded" }
        : ok(input, ""),
    );
    const firstRun = await runApproved(single, failing);
    assert.equal(firstRun.state.status, "failed");
    assert.ok(firstRun.state.steps.some((step) => step.stepId === "plan"));

    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    const resumeExecutor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    await assert.rejects(
      () => resumeFrom(dir, options, resumeExecutor),
      (error: unknown) => error instanceof FanoutInputError && error.code === "invalid_input",
    );
    assert.equal(resumeExecutor.calls.length, 0);
  });

  void it("rejects a changed plan fan-out config on resume", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    await discoverOnly(options);
    await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));

    const variants: RunStackOptions[] = [
      bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3),
      bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2, {}, "off"),
      bOptions(new FakeExecutor((input) => ok(input, "")), dir, 1),
    ];
    for (const variant of variants) {
      const resumeExecutor = new FakeExecutor(bBehavior(new Map(), equalJudge));
      await assert.rejects(
        () => resumeFrom(dir, variant, resumeExecutor),
        (error: unknown) => error instanceof FanoutInputError && error.code === "invalid_input",
      );
      assert.equal(resumeExecutor.calls.length, 0);
    }
  });

  void it("runs one planner rework even when fan-out is configured", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    await completedWave(dir, options, new FakeExecutor(bBehavior(threePlans(), equalJudge)));

    const checkpoint = loadRunState(dir, runId);
    const stack = mutableStack(checkpoint);
    stack.phase = "planning";
    delete stack.plan;
    stack.planRework = 1;
    stack.reworkFeedback = "Please fix the plan";
    saveCheckpoint(dir, checkpoint);

    const texts = new Map([["plan", planText("Revised goal", "alpha")]]);
    const resumeExecutor = new FakeExecutor(bBehavior(texts, equalJudge));
    const resumed = await resumeFrom(dir, options, resumeExecutor);

    assert.deepEqual(
      resumeExecutor.calls.filter((id) => id === "plan"),
      ["plan"],
    );
    assert.equal(plannerInputs(resumeExecutor).length, 0);
    assert.equal(judgeInputs(resumeExecutor).length, 0);
    assert.equal(planReworkOf(resumed.state), 1);
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Revised goal");
  });

  void it("retries only failed candidates after an all-invalid failure", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const texts = nodeTexts("prose one", planText("Goal B", "beta"), planText("Goal C", "gamma"));
    const base = bBehavior(texts, equalJudge);
    const first = new FakeExecutor((input) =>
      input.step.id === "plan-g1-node-0"
        ? ok(input, "prose one")
        : { ...base(input), status: "failed" as const, error: "planner exploded" },
    );
    const firstRun = await runApproved(options, first);
    assert.equal(firstRun.state.status, "failed");
    assert.match(firstRun.state.error ?? "", /no valid candidate/);

    const resumeTexts = new Map([
      ["plan-g1-node-1", planText("Goal B", "beta")],
      ["plan-g1-node-2", planText("Goal C", "gamma")],
    ]);
    const judge = judgeText([
      [1, 2, 2, 2, 2],
      [2, 5, 5, 5, 5],
    ]);
    const resumeExecutor = new FakeExecutor(bBehavior(resumeTexts, judge));
    const resumed = await resumeFrom(dir, options, resumeExecutor);

    assert.deepEqual(
      plannerInputs(resumeExecutor).map((input) => input.step.id),
      ["plan-g1-node-1", "plan-g1-node-2"],
    );
    const untouched = resumed.state.steps.find((step) => step.stepId === "plan-g1-node-0");
    assert.equal(untouched?.attempt, 1);
    assert.equal(untouched?.text, "prose one");
    assert.equal(resumed.state.steps.find((step) => step.stepId === "plan-g1-node-1")?.attempt, 2);
    assert.equal(resumed.state.steps.find((step) => step.stepId === "plan-g1-node-2")?.attempt, 2);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 2);
  });

  void it("keeps mode A fan-out working after a mode B wave", async () => {
    const dir = gitRepo();
    const fanout: FanoutSettings = {
      review: { n: 2, partition: "area", seed: 0 },
      verify: { n: 1, partition: "angle", seed: 0, angles: ["spec", "regressions", "state", "security"] },
      plan: { n: 3, select: "rubric" },
    };
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3, { fanout });
    await discoverOnly(options);
    const twoCardTexts = nodeTexts(
      stackPlan("Goal A", [planCard("alpha"), planCard("beta")]),
      stackPlan("Goal B", [planCard("alpha"), planCard("beta")]),
      stackPlan("Goal C", [planCard("alpha"), planCard("beta")]),
    );
    const base = bBehavior(twoCardTexts, equalJudge);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "plan-review-g1-node-1") return ok(input, "not a verdict");
      if (input.step.id.startsWith("plan-review-g1-")) return ok(input, review("pass"));
      return base(input);
    });
    const firstRun = await runApproved(options, first);
    assert.equal(firstRun.state.status, "failed");
    assert.equal(firstRun.state.stack?.fanout?.phase, "plan_review");
    assert.equal(firstRun.state.stack?.lastPlanFanout?.winner, 0);

    const resumeExecutor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("plan-review-g1-")) return ok(input, review("pass"));
      return base(input);
    });
    const resumed = await resumeFrom(dir, options, resumeExecutor);

    assert.deepEqual(
      resumeExecutor.calls.filter((id) => id.startsWith("plan-review-g1-")),
      ["plan-review-g1-node-1"],
    );
    assert.equal(resumed.state.stack?.fanout, undefined);
    assert.ok(
      (resumed.state.stack?.lastFanout ?? []).some((item) => item.phase === "plan_review"),
    );
    assert.equal(
      resumed.state.steps.filter((step) => /^plan-g\d+-node-/.test(step.stepId)).length,
      3,
    );
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 0);
  });

  void it("rejects an orphan candidate generation without a manifest", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    await completedWave(dir, options, new FakeExecutor(bBehavior(threePlans(), equalJudge)));

    const checkpoint = loadRunState(dir, runId);
    const template = checkpoint.steps.find((step) => step.stepId === "plan-g1-node-0");
    assert.ok(template);
    checkpoint.steps.push({ ...template, stepId: "plan-g9-node-0" });
    saveCheckpoint(dir, checkpoint);

    const resumeExecutor = new FakeExecutor(bBehavior(new Map(), equalJudge));
    await assert.rejects(
      () => resumeFrom(dir, options, resumeExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(resumeExecutor.calls.length, 0);
  });

  void it("keeps planFanoutGeneration equal to the active manifest", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    await discoverOnly(options);
    await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));

    const broken = loadRunState(dir, runId);
    mutableStack(broken).planFanoutGeneration = 0;
    saveCheckpoint(dir, broken);
    const brokenExecutor = new FakeExecutor(bBehavior(new Map(), equalJudge));
    await assert.rejects(
      () => resumeFrom(dir, options, brokenExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(brokenExecutor.calls.length, 0);

    const fixed = loadRunState(dir, runId);
    mutableStack(fixed).planFanoutGeneration = 1;
    saveCheckpoint(dir, fixed);
    const judge = judgeText([
      [0, 5, 5, 5, 5],
      [1, 2, 2, 2, 2],
    ]);
    const fixedExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    const resumed = await resumeFrom(dir, options, fixedExecutor);
    assert.equal(judgeInputs(fixedExecutor).length, 1);
    assert.equal(resumed.state.stack?.lastPlanFanout?.winner, 0);
    // Closed-wave slots are evidence at the summary generation, not orphans.
    const evidenceExecutor = new FakeExecutor(bBehavior(new Map(), judge));
    const afterEvidence = await resumeFrom(dir, options, evidenceExecutor);
    assert.equal(afterEvidence.state.stack?.lastPlanFanout?.generation, 1);
    assert.equal(plannerInputs(evidenceExecutor).length, 0);
    assert.equal(judgeInputs(evidenceExecutor).length, 0);

    const dir2 = tempDir();
    const options2 = bOptions(new FakeExecutor((input) => ok(input, "")), dir2, 3);
    await discoverOnly(options2);
    await completedWave(dir2, options2, new FakeExecutor(bBehavior(threePlans(), equalJudge)));
    const noSummary = loadRunState(dir2, runId);
    delete mutableStack(noSummary).lastPlanFanout;
    saveCheckpoint(dir2, noSummary);
    const orphanExecutor = new FakeExecutor(bBehavior(new Map(), equalJudge));
    await assert.rejects(
      () => resumeFrom(dir2, options2, orphanExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(orphanExecutor.calls.length, 0);
  });

  void it("rejects a judging manifest with a pending candidate before any session", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    await discoverOnly(options);
    await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));

    // Probe A (verify F1): judging + one valid done candidate + one pending
    // candidate. From `judging` candidates must never run (PLAN §1.1(г)).
    const checkpoint = loadRunState(dir, runId);
    const stack = mutableStack(checkpoint);
    assert.ok(stack.planFanout);
    assert.equal(stack.planFanout.status, "judging");
    const node1 = stack.planFanout.nodes[1];
    node1.state = "pending";
    delete node1.valid;
    delete node1.invalidReason;
    const slotIndex = checkpoint.steps.findIndex((step) => step.stepId === "plan-g1-node-1");
    assert.ok(slotIndex >= 0);
    checkpoint.steps[slotIndex] = {
      ...checkpoint.steps[slotIndex],
      status: "failed",
      text: "",
      error: PLAN_FANOUT_PENDING_ERROR,
      sessionID: "",
      cost: 0,
      costKnown: true,
      attempt: 1,
    };
    saveCheckpoint(dir, checkpoint);

    const resumeExecutor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    await assert.rejects(
      () => resumeFrom(dir, options, resumeExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(resumeExecutor.calls.length, 0);
  });

  void it("rejects a judging manifest with no valid candidate before any session", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 2);
    await discoverOnly(options);
    await judgeFailedRun(dir, options, nodeTexts(planText("Goal A", "alpha"), planText("Goal B", "beta")));

    // Judging + every candidate done-but-failed (0 valid): the failed slots
    // must not be rerun from `judging`; the checkpoint is ambiguous.
    const checkpoint = loadRunState(dir, runId);
    const stack = mutableStack(checkpoint);
    assert.ok(stack.planFanout);
    assert.equal(stack.planFanout.status, "judging");
    for (const node of stack.planFanout.nodes) {
      node.state = "done";
      node.valid = false;
      node.invalidReason = "planner exploded";
    }
    for (const step of checkpoint.steps) {
      if (/^plan-g\d+-node-/.test(step.stepId)) {
        step.status = "failed";
        step.text = "";
        step.error = "planner exploded";
      }
    }
    saveCheckpoint(dir, checkpoint);

    const resumeExecutor = new FakeExecutor(bBehavior(threePlans(), equalJudge));
    await assert.rejects(
      () => resumeFrom(dir, options, resumeExecutor),
      (error: unknown) => error instanceof FanoutCheckpointError && error.code === "invalid_checkpoint",
    );
    assert.equal(resumeExecutor.calls.length, 0);
  });

  void it("runs the full best-of-N fixture through plan_review with fake sessions", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const texts = threePlans();
    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 5, 5, 5, 5],
      [2, 3, 3, 3, 3],
    ]);
    const executor = new FakeExecutor(bBehavior(texts, judge, review("pass")));
    const result = await runApproved(options, executor);

    assert.equal(result.state.stack?.phase, "implementing");
    const plannerCalls = plannerInputs(executor);
    assert.deepEqual(
      plannerCalls.map((input) => input.step.id),
      ["plan-g1-node-0", "plan-g1-node-1", "plan-g1-node-2"],
    );
    for (const input of plannerCalls) {
      assert.equal(input.step.agent, agents.planner);
      assert.deepEqual(input.step.permissions, stackPermissions("planner"));
    }
    const judgeCalls = judgeInputs(executor);
    assert.equal(judgeCalls.length, 1);
    assert.equal(judgeCalls[0].step.id, "plan-g1-judge");
    assert.equal(judgeCalls[0].step.agent, agents.reviewer);
    assert.deepEqual(judgeCalls[0].step.permissions, stackPermissions("reviewer"));

    assert.equal(result.state.stack?.lastPlanFanout?.winner, 1);
    const markdown = fs.readFileSync(path.join(dir, "PLAN.md"), "utf-8");
    const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf-8")) as { goal: string };
    assert.equal(planJson.goal, "Goal B");
    assert.match(markdown, /Goal B/);
    assert.doesNotMatch(markdown, /Goal [AC]/);
    assert.equal(planOf(result.state)?.hash, hash(markdown));

    const summary = fs.readFileSync(path.join(runDirFor(dir, runId), "run.md"), "utf-8");
    assert.match(summary, /## Plan fan-out/);
    assert.match(summary, /\| idx \| accent \| valid \| score \| cost \| model \|/);
    assert.match(summary, /\| 1 \| .* \| true \| 20 \|/);
    assert.match(summary, /- Winner: candidate 2 \(score 20\/20, tie-break unique\)/);
  });

  void it("picks the same winner for three shuffled completion orders", async () => {
    const orders: readonly (readonly number[])[] = [
      [0, 1, 2],
      [2, 0, 1],
      [1, 2, 0],
    ];
    const judge = judgeText([
      [0, 2, 2, 2, 2],
      [1, 3, 3, 3, 3],
      [2, 5, 5, 5, 5],
    ]);
    const winners: number[] = [];
    const planHashes: string[] = [];

    for (const order of orders) {
      const dir = tempDir();
      const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
      await discoverOnly(options);
      const texts = threePlans();
      const base = bBehavior(texts, judge);
      const resolvers: Array<((execution: StepExecution) => void) | undefined> = [
        undefined,
        undefined,
        undefined,
      ];
      const completionOrder: number[] = [];
      const executor = new FakeExecutor((input) => {
        const match = /^plan-g1-node-(\d+)$/.exec(input.step.id);
        if (match === null) return base(input);
        const index = Number(match[1]);
        return new Promise<StepExecution>((resolve) => {
          resolvers[index] = (execution) => {
            completionOrder.push(index);
            resolve(execution);
          };
        });
      });

      const pending = runApproved(options, executor);
      void pending.catch(() => undefined);
      for (let spins = 0; plannerInputs(executor).length < 3; spins += 1) {
        assert.ok(spins < 1000, "candidate sessions did not all start");
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const started = plannerInputs(executor);
      for (const index of order) {
        const resolveCandidate = resolvers[index];
        assert.ok(resolveCandidate, `candidate ${index} session did not start`);
        const input = started.find((candidate) => candidate.step.id === `plan-g1-node-${index}`);
        assert.ok(input, `candidate ${index} input missing`);
        resolveCandidate(ok(input, texts.get(`plan-g1-node-${index}`) ?? ""));
        // Let this candidate commit before resolving the next one, so the
        // resolution order really is the completion/commit order.
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const result = await pending;

      assert.deepEqual(completionOrder, [...order]);
      assert.equal(result.state.stack?.phase, "implementing");
      winners.push(result.state.stack?.lastPlanFanout?.winner ?? -1);
      planHashes.push(hash(fs.readFileSync(path.join(dir, "PLAN.md"), "utf-8")));
    }

    assert.deepEqual(winners, [2, 2, 2]);
    assert.equal(new Set(planHashes).size, 1);
  });

  void it("fails before writing the plan when SPEC.md changes during the wave", async () => {
    const dir = tempDir();
    const options = bOptions(new FakeExecutor((input) => ok(input, "")), dir, 3);
    await discoverOnly(options);
    const base = bBehavior(threePlans(), equalJudge);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan-g1-node-0") {
        fs.writeFileSync(path.join(dir, "SPEC.md"), "# SPEC tampered during the wave\n", "utf-8");
      }
      return base(input);
    });
    const result = await runApproved(options, executor);

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /SPEC\.md changed (during plan fan-out|after approval)/);
    assert.equal(stackExitCode(result.state), 1);
    assert.equal(fs.existsSync(path.join(dir, "PLAN.md")), false);
    assert.equal(fs.existsSync(path.join(dir, "plan.json")), false);
    assert.equal(plannerInputs(executor).length, 3);
    assert.equal(judgeInputs(executor).length, 0);
    assert.equal(executor.inputs.filter((input) => input.step.agent === agents.reviewer).length, 0);
  });
});

void describe("runStack card scope (C2)", () => {
  async function discovered(
    dir: string,
    overrides: Partial<RunStackOptions> = {},
  ): Promise<RunStackOptions> {
    const options = baseOptions(new FakeExecutor((input) => ok(input, draft())), {
      projectDir: dir,
      workDir: dir,
      ...overrides,
    });
    await runStack(options);
    return options;
  }

  function scopeCard(id: string, files: string[]): StackPlanCard {
    return { ...planCard(id), kind: "exploratory", files };
  }

  function write(dir: string, name: string, text: string): void {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text, "utf-8");
  }

  async function drive(
    dir: string,
    plan: string,
    onImplement: (call: number) => void,
    overrides: Partial<RunStackOptions> = {},
  ): Promise<{ result: Awaited<ReturnType<typeof runStack>>; executor: FakeExecutor; options: RunStackOptions }> {
    const options = await discovered(dir, overrides);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id.startsWith("implement-")) {
        const call = executor.calls.filter((id) => id.startsWith("implement-")).length;
        onImplement(call);
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });
    return { result, executor, options };
  }

  function implementCalls(executor: FakeExecutor, id = "implement-"): number {
    return executor.calls.filter((call) => call.startsWith(id)).length;
  }

  void it("writes inside declared scope pass the gate", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const { result, executor } = await drive(dir, plan, () => write(dir, "impl.txt", "done\n"));

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(implementCalls(executor), 1);
    assert.equal(executor.calls.includes("verify-implement"), true);
  });

  void it("exploratory without files keeps previous behaviour", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [planCard("implement")]);
    const { result, executor } = await drive(dir, plan, () => write(dir, "anything.txt", "done\n"));

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(executor.calls.includes("verify-implement"), true);
  });

  void it("exploratory with declared files is scope-checked", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const { result, executor } = await drive(dir, plan, (call) => {
      write(dir, "impl.txt", `v${call}\n`);
      write(dir, "rogue.txt", "rogue\n");
    });

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /outside card scope/);
    assert.equal(implementCalls(executor), 2);
    assert.equal(executor.calls.includes("verify-implement"), false);
  });

  void it("scope keeps rogue file visible on retry", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const { result, executor, options } = await drive(dir, plan, (call) => {
      write(dir, "impl.txt", `v${call}\n`);
      if (call === 1) write(dir, "rogue.txt", "rogue\n");
    });

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /outside card scope/);
    assert.equal(implementCalls(executor), 2);
    assert.equal(executor.calls.includes("verify-implement"), false);
    assert.equal(result.state.steps.some((step) => step.stepId === "verify-implement"), false);
    if (result.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(result.state.stack.cardRework, 0);
    const secondPrompt = executor.inputs.filter((input) => input.step.id === "implement-implement")[1].prompt;
    assert.match(secondPrompt, /rogue\.txt/);
    const runDir = runDirFor(dir, options.runId);
    const attemptArtifact = fs
      .readdirSync(runDir)
      .find((name) => name.includes("implement-implement-attempt-1"));
    assert.ok(attemptArtifact, fs.readdirSync(runDir).join("\n"));
    assert.match(fs.readFileSync(path.join(runDir, attemptArtifact), "utf-8"), /rogue\.txt/);
  });

  void it("pre-dirty file touched or deleted is a violation", async () => {
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);

    // Untouched pre-dirty file: part of the baseline, no violation.
    {
      const dir = gitRepo();
      write(dir, "dirty.txt", "before\n");
      const { result } = await drive(dir, plan, () => write(dir, "impl.txt", "done\n"));
      assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    }
    // Touched pre-dirty file: hash changed since the baseline.
    {
      const dir = gitRepo();
      write(dir, "dirty.txt", "before\n");
      const { result, executor } = await drive(dir, plan, (call) => {
        write(dir, "impl.txt", `v${call}\n`);
        write(dir, "dirty.txt", "after\n");
      });
      assert.equal(result.state.status, "failed");
      assert.match(result.state.error ?? "", /outside card scope/);
      assert.equal(implementCalls(executor), 2);
    }
    // Deleted pre-dirty tracked file: deletion is a change too.
    {
      const dir = gitRepo();
      fs.appendFileSync(path.join(dir, "README.md"), "pre-dirty\n", "utf-8");
      const { result } = await drive(dir, plan, (call) => {
        write(dir, "impl.txt", `v${call}\n`);
        fs.rmSync(path.join(dir, "README.md"), { force: true });
      });
      assert.equal(result.state.status, "failed");
      assert.match(result.state.error ?? "", /outside card scope/);
    }
  });

  void it("runner-owned paths excluded from scope", () => {
    const dir = tempDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "scope-test@example.invalid"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Scope Test"], { cwd: dir });
    write(dir, "README.md", "# Example\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "baseline"], { cwd: dir });
    // No `.deus/` in .gitignore: exclusion must come from the pathspecs.
    write(dir, "SPEC.md", "# SPEC\n");
    write(dir, "PLAN.md", "# PLAN\n");
    write(dir, "plan.json", "{}\n");
    write(dir, ".deus/state.json", "{}\n");
    write(dir, "real.txt", "real\n");
    write(dir, "src/code.ts", "code\n");

    const changed = collectStackChangedPaths(dir);
    assert.deepEqual(
      changed?.map((entry) => entry.path),
      ["real.txt", "src/code.ts"],
    );

    // Symlink hash is the hash of the link target; deletion hashes as <deleted>.
    fs.symlinkSync("real.txt", path.join(dir, "link.txt"));
    fs.rmSync(path.join(dir, "README.md"));
    const after = collectStackChangedPaths(dir);
    const byPath = new Map((after ?? []).map((entry) => [entry.path, entry.hash]));
    assert.equal(byPath.get("link.txt"), crypto.createHash("sha256").update("real.txt").digest("hex"));
    assert.equal(byPath.get("README.md"), "<deleted>");
  });

  void it("runner-owned churn beside an in-scope write passes", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const { result } = await drive(dir, plan, () => {
      write(dir, "impl.txt", "done\n");
      write(dir, ".deus/churn.txt", "churn\n");
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
  });

  void it("only runner-owned diff is not a scope failure", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const { result, executor } = await drive(dir, plan, () => {});

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /produced no changes/);
    assert.doesNotMatch(result.state.error ?? "", /outside card scope/);
    assert.equal(implementCalls(executor), 1);
  });

  void it("legacy checkpoint without baseline skips the check", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const first = await drive(dir, plan, (call) => {
      write(dir, "impl.txt", `v${call}\n`);
      write(dir, "rogue.txt", "rogue\n");
    });
    assert.match(first.result.state.error ?? "", /outside card scope/);

    // Simulate a pre-C2 checkpoint: session done, no baseline recorded.
    const legacy = JSON.parse(JSON.stringify(loadRunState(dir, first.options.runId))) as any;
    delete legacy.stack.preCardBaseline;
    delete legacy.stack.preCardFingerprint;
    legacy.stack.gateAttempt = 1;
    const step = legacy.steps.find((item: any) => item.stepId === "implement-implement");
    step.status = "succeeded";
    delete step.gate;
    delete step.error;

    const executor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const result = await runStack({
      ...first.options,
      executor,
      resume: legacy as RunState,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(executor.calls.includes("implement-implement"), false);
    assert.equal(executor.calls.includes("verify-implement"), true);
    const runDir = runDirFor(dir, first.options.runId);
    const artifact = fs.readdirSync(runDir).find((name) => name.endsWith("implement-implement.md"));
    assert.ok(artifact, fs.readdirSync(runDir).join("\n"));
    assert.match(
      fs.readFileSync(path.join(runDir, artifact), "utf-8"),
      /scope check skipped: no baseline \(legacy\)/,
    );
  });

  void it("unborn HEAD skips scope check", async () => {
    const dir = tempDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "scope-test@example.invalid"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Scope Test"], { cwd: dir });
    assert.equal(collectStackChangedPaths(dir), undefined);

    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const { result, executor } = await drive(dir, plan, () => {
      write(dir, "impl.txt", "done\n");
      write(dir, "rogue.txt", "rogue\n");
    });
    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(executor.calls.includes("verify-implement"), true);
  });

  void it("scopeViolations and normalizeRepoPath normalize separators, subtrees and statuses", () => {
    assert.equal(normalizeRepoPath("./a//b\\c.txt"), "a/b/c.txt");
    assert.equal(normalizeRepoPath("a/./b.txt"), "a/b.txt");

    const changed = [
      { path: "src/x.ts", hash: "h1" },
      { path: "srcx.ts", hash: "h2" },
      { path: "dirty.txt", hash: "h-baseline" },
      { path: "gone.txt", hash: "<deleted>" },
    ];
    const baseline = [
      { path: "dirty.txt", hash: "h-baseline" },
      { path: "gone.txt", hash: "h-before-delete" },
    ];
    assert.deepEqual(scopeViolations(["./src"], changed, baseline), ["srcx.ts", "gone.txt"]);
    assert.deepEqual(scopeViolations(["src", "dirty.txt", "gone.txt"], changed, baseline), ["srcx.ts"]);
  });

  void it("pending resume keeps baseline", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const options = await discovered(dir);
    let pending: RunState | undefined;
    let calls = 0;
    const first = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        calls++;
        write(dir, "impl.txt", `v${calls}\n`);
        if (calls === 1) write(dir, "rogue.txt", "rogue\n");
        if (calls === 2) {
          pending = loadRunState(dir, options.runId);
          return { ...ok(input, ""), status: "failed", error: "provider failed" };
        }
        return ok(input, "implemented");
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
    assert.ok(pending);
    if (pending.stack?.phase !== "implementing") assert.fail("expected implementing pending checkpoint");
    const pendingStep = pending.steps.find((step) => step.stepId === "implement-implement");
    assert.equal(pendingStep?.error, "gate retry attempt pending");

    const second = new FakeExecutor((input) => {
      if (input.step.id === "implement-implement") {
        write(dir, "impl.txt", "resumed\n");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const resumed = await runStack({ ...options, executor: second, resume: pending });

    assert.equal(resumed.state.status, "failed");
    assert.match(resumed.state.error ?? "", /outside card scope/);
    assert.equal(implementCalls(second, "implement-implement"), 1);
    assert.equal(second.calls.includes("verify-implement"), false);
    if (resumed.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.deepEqual(resumed.state.stack.preCardBaseline, pending.stack.preCardBaseline);
  });

  void it("verifier rework keeps baseline", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const options = await discovered(dir);
    let implement = 0;
    let verify = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implement++;
        write(dir, "impl.txt", `v${implement}\n`);
        if (implement === 2) write(dir, "rogue.txt", "rogue\n");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") {
        verify++;
        return ok(input, verifyVerdict(verify === 1 ? "changes_requested" : "pass"));
      }
      return ok(input, "Closed");
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /outside card scope/);
    assert.equal(implement, 3);
    assert.equal(verify, 1);
    if (result.state.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(result.state.stack.cardRework, 1);
  });

  void it("replanning does not launder rogue", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [scopeCard("implement", ["impl.txt"])]);
    const revised = stackPlan("Build the example", [
      { ...scopeCard("implement", ["impl.txt"]), what: "Implement the card using only the standard library" },
    ]);
    const options = await discovered(dir);
    let implement = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implement++;
        write(dir, "impl.txt", `v${implement}\n`);
        if (implement === 1) {
          write(dir, "rogue.txt", "rogue\n");
          return ok(input, blockedReport("implement", "plan"));
        }
        return ok(input, "implemented");
      }
      if (input.step.id === "card-plan-implement") return ok(input, revised);
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /outside card scope/);
    assert.equal(executor.calls.filter((id) => id === "card-plan-implement").length, 1);
    assert.equal(implement, 3);
    assert.equal(executor.calls.includes("verify-implement"), false);
  });

  void it("escalation keeps the card baseline", async () => {
    const dir = gitRepo();
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["paid.txt"])]);
    const options = await discovered(dir);
    let paidCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          write(dir, "rogue.txt", "rogue\n");
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        paidCalls++;
        write(dir, "paid.txt", `v${paidCalls}\n`);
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

    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /outside card scope/);
    assert.equal(paidCalls, 2);
    assert.equal(executor.calls.includes("verify-mech"), false);
  });

  void it("fanout next card resnapshots baseline", async () => {
    const dir = gitRepo();
    const fanout: FanoutSettings = {
      review: { n: 1, partition: "area", seed: 0 },
      verify: { n: 3, partition: "angle", seed: 0, angles: ["spec", "regressions", "state"] },
    };
    const plan = stackPlan("Fanout goal", [
      scopeCard("card-one", ["one.txt"]),
      scopeCard("card-two", ["two.txt"]),
    ]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        write(dir, "one.txt", "one\n");
        return ok(input, "implemented");
      }
      if (input.step.id === "implement-card-two") {
        write(dir, "two.txt", "two\n");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });
    const options = baseOptions(executor, { projectDir: dir, workDir: dir, fanout });
    const discoverExecutor = new FakeExecutor((input) =>
      ok(input, input.step.id === "discover" ? draft("# approved spec") : plan),
    );
    await runStack({ ...options, executor: discoverExecutor });
    const result = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(implementCalls(executor, "implement-card-one"), 1);
    assert.equal(implementCalls(executor, "implement-card-two"), 1);
    const baselinePaths =
      result.state.stack?.phase === "closing" || result.state.stack?.phase === "implementing"
        ? (result.state.stack.preCardBaseline ?? []).map((entry) => entry.path)
        : [];
    assert.ok(baselinePaths.includes("one.txt"), baselinePaths.join(","));
    assert.ok(baselinePaths.includes("two.txt"), baselinePaths.join(","));
  });
});

void describe("runStack preflight (C3)", () => {
  async function discovered(dir: string): Promise<RunStackOptions> {
    const options = baseOptions(new FakeExecutor((input) => ok(input, draft())), {
      projectDir: dir,
      workDir: dir,
    });
    await runStack(options);
    return options;
  }

  function writeTool(dir: string, body: string): string {
    const file = path.join(dir, "bin", "tool");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf-8");
    fs.chmodSync(file, 0o755);
    return file;
  }

  void it("preflight blocks paid session before pending marker", async () => {
    const dir = gitRepo();
    const options = await discovered(dir);
    const phases: string[] = [];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "card-plan-implement") return ok(input, revisedPlan());
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      if (input.step.id.startsWith("implement-")) {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      executor,
      checks: [{ name: "missing-check", command: "deus-no-such-binary-xyz --run" }],
      baseline: false,
      onProgress: (event) => {
        if (event.type === "phase-change") phases.push(event.phase);
      },
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /card plan rework limit reached/);
    assert.match(result.state.error ?? "", /deus-no-such-binary-xyz/);
    assert.equal(executor.calls.includes("implement-implement"), false);
    assert.equal(result.state.steps.some((step) => step.stepId === "implement-implement"), false);
    assert.ok(phases.includes("replanning"), phases.join(","));
    const plannerInput = executor.inputs.find((input) => input.step.id === "card-plan-implement");
    assert.match(plannerInput?.prompt ?? "", /deus-no-such-binary-xyz/);
    assert.match(plannerInput?.prompt ?? "", /missing-check/);
    const persisted = loadRunState(dir, options.runId);
    if (persisted.stack?.phase !== "implementing") assert.fail("expected implementing phase");
    assert.equal(persisted.stack.gateAttempt, 0);
    const runJson = fs.readFileSync(
      path.join(runDirFor(dir, options.runId), "run.json"),
      "utf-8",
    );
    assert.equal(runJson.includes("attempt pending"), false);
  });

  void it("preflight repeats on gate retry", async () => {
    const dir = gitRepo();
    const tool = writeTool(dir, "exit 1");
    const options = await discovered(dir);
    let implementCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        implementCalls += 1;
        fs.writeFileSync(path.join(dir, "implementation.txt"), `v${implementCalls}\n`, "utf-8");
        fs.rmSync(tool, { force: true });
        return ok(input, "implemented");
      }
      if (input.step.id === "card-plan-implement") return ok(input, revisedPlan());
      if (input.step.id === "card-plan-review-implement") return ok(input, review("pass"));
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      executor,
      checks: [{ name: "flaky-tool", command: "./bin/tool" }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(implementCalls, 1);
    assert.equal(executor.calls.includes("card-plan-implement"), true);
    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /\.\/bin\/tool/);
    assert.match(result.state.error ?? "", /flaky-tool/);
  });

  void it("preflight allows the paid session when every gate executable is present", async () => {
    const dir = gitRepo("gate-runs.log\n");
    const options = await discovered(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
      }
      return ok(input, input.step.id === "close" ? "Closed" : verifyVerdict("pass"));
    });

    const result = await runStack({
      ...options,
      executor,
      checks: [{ name: "trace", command: `node -e "require('fs').appendFileSync('gate-runs.log','x')"` }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(executor.calls.includes("implement-implement"), true);
  });

  void it("preflight uses options.checks only, not card.checks text (R2)", async () => {
    const dir = gitRepo();
    const options = await discovered(dir);
    const card = { ...planCard("implement"), checks: ["deus-no-such-binary-xyz --check"] };
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan("Build the example", [card]));
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
      }
      return ok(input, input.step.id === "close" ? "Closed" : verifyVerdict("pass"));
    });

    const result = await runStack({
      ...options,
      executor,
      checks: [{ name: "ok", command: "node -e \"process.exit(0)\"" }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(result.state.status, "succeeded", result.state.error ?? "unexpected status");
    assert.equal(executor.calls.includes("implement-implement"), true);
  });

  void it("skips preflight for a command already confirmed by a green gate in this run", async () => {
    const dir = gitRepo();
    const tool = writeTool(dir, "printf x >> gate-runs.log");
    const options = await discovered(dir);
    let cardTwoCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        return ok(
          input,
          stackPlan("Two cards", [
            planCard("card-one"),
            { ...planCard("card-two"), dependsOn: ["card-one"] },
          ]),
        );
      }
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-card-one") {
        fs.writeFileSync(path.join(dir, "one.txt"), "one\n", "utf-8");
      } else if (input.step.id === "verify-card-one") {
        fs.rmSync(tool, { force: true });
      } else if (input.step.id === "implement-card-two") {
        cardTwoCalls += 1;
        fs.writeFileSync(path.join(dir, "two.txt"), `two-${cardTwoCalls}\n`, "utf-8");
      }
      return ok(input, input.step.id === "close" ? "Closed" : verifyVerdict("pass"));
    });

    const result = await runStack({
      ...options,
      executor,
      checks: [{ name: "tool-check", command: "./bin/tool" }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.ok(cardTwoCalls >= 1, "implement-card-two must run despite the deleted executable");
    assert.equal(executor.calls.includes("card-plan-card-two"), false);
    assert.equal(result.state.steps.some((step) => step.stepId === "card-plan-card-two"), false);
  });

  void it("gives an escalated mechanical card preflight on the paid attempt (R7)", async () => {
    const dir = gitRepo();
    const options = await discovered(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["mech.txt"])]);
    const revisedMech = stackPlan("Build the example", [
      { ...mechanicalCard("mech", ["mech.txt"]), what: "Implement mech with the standard library" },
    ]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        if (input.step.agent === "implementer-local") {
          fs.writeFileSync(path.join(dir, "mech.txt"), "local\n", "utf-8");
          return ok(input, blockedReport("mech", "needs-exploration"));
        }
        fs.writeFileSync(path.join(dir, "mech.txt"), "paid\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "card-plan-mech") return ok(input, revisedMech);
      if (input.step.id === "card-plan-review-mech") return ok(input, review("pass"));
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      checks: [{ name: "missing-check", command: "deus-no-such-binary-xyz --run" }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.equal(
      executor.inputs.some(
        (input) => input.step.id === "implement-mech" && input.step.agent === "implementer",
      ),
      false,
    );
    assert.equal(executor.calls.includes("card-plan-mech"), true);
    assert.equal(result.state.status, "blocked");
  });

  void it("runs a local mechanical session without preflight (R7)", async () => {
    const dir = gitRepo();
    const options = await discovered(dir);
    const plan = stackPlan("Build the example", [mechanicalCard("mech", ["mech.txt"])]);
    let localCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, plan);
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-mech") {
        localCalls += 1;
        fs.writeFileSync(path.join(dir, "mech.txt"), `local-${localCalls}\n`, "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id.startsWith("verify-")) return ok(input, verifyVerdict("pass"));
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      agents: localAgents,
      executor,
      checks: [{ name: "missing-check", command: "deus-no-such-binary-xyz --run" }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.ok(localCalls >= 1, "the local session must launch without preflight");
    assert.equal(executor.calls.some((id) => id.startsWith("card-plan-")), false);
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /missing-check/);
  });

  void it("runs the close session without preflight (R8)", async () => {
    const dir = gitRepo();
    const tool = writeTool(dir, "exit 0");
    const options = await discovered(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.id === "implement-implement") {
        fs.writeFileSync(path.join(dir, "implementation.txt"), "implemented\n", "utf-8");
        return ok(input, "implemented");
      }
      if (input.step.id === "verify-implement") {
        fs.rmSync(tool, { force: true });
        return ok(input, verifyVerdict("pass"));
      }
      return ok(input, "Closed");
    });

    const result = await runStack({
      ...options,
      executor,
      checks: [{ name: "tool-check", command: "./bin/tool" }],
      baseline: false,
      resume: loadRunState(dir, options.runId),
      approveSpec: true,
    });

    assert.ok(executor.calls.includes("close"), "close must launch despite the missing executable");
    assert.equal(executor.calls.some((id) => id.startsWith("card-plan-")), false);
    assert.equal(result.state.status, "failed");
  });
});
