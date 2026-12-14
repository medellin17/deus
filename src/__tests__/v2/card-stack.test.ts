import assert from "node:assert";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  cardDirFor,
  cardFile,
  initCard,
  readCard,
  writeCard,
  type CardCheckpoint,
  type CardUsage,
} from "../../v2/card-checkpoint.ts";
import {
  MAX_PHASE_TRANSITIONS,
  phaseTransitionBudget,
  runCardStack,
  type CardStackOptions,
  type CardStackResult,
} from "../../v2/card-stack.ts";
import { renderStackPlanMarkdown, validateStackPlan } from "../../v2/stack-plan.ts";
import type { StackAgents } from "../../v2/roles.ts";
import type { Executor, ExecutorInput, StepExecution } from "../../v2/types.ts";

const STACK_RUN = "run-abc123";
const TASK_ID = "bt-abc123";

const agents: StackAgents = {
  architect: "architect",
  planner: "planner",
  reviewer: "reviewer",
  implementer: "implementer",
  verifier: "verifier",
  implementerLocal: "implementer-local",
  implementerLocalModel: "test/local-model",
};

const tempDirs: string[] = [];

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-card-stack-"));
  tempDirs.push(dir);
  return dir;
}

function cardDir(dir: string): string {
  return cardDirFor(dir, STACK_RUN, TASK_ID);
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf-8");
}

function sha(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function init(dir: string, flow: "stack" | "stack_strict" = "stack"): CardCheckpoint {
  return initCard(dir, {
    taskId: TASK_ID,
    stackRun: STACK_RUN,
    flow,
    attempt: 1,
  }).card;
}

function baseCard(overrides: Partial<CardCheckpoint> = {}): CardCheckpoint {
  const at = new Date(0).toISOString();
  return {
    version: 1,
    taskId: TASK_ID,
    stackRun: STACK_RUN,
    flow: "stack",
    phase: "discover",
    status: "running",
    attempt: 1,
    questions: [],
    planRework: 0,
    planLimitRework: false,
    currentCard: 0,
    cardRework: 0,
    cardPlanRework: 0,
    gateAttempt: 0,
    usage: [],
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function writeRawCard(dir: string, value: unknown): void {
  writeFile(cardFile(dir, STACK_RUN, TASK_ID), `${JSON.stringify(value, null, 2)}\n`);
}

function setCard(dir: string, overrides: Partial<CardCheckpoint>): CardCheckpoint {
  const current = readCard(dir, STACK_RUN, TASK_ID);
  assert.ok(current !== undefined);
  return writeCard(dir, { ...current.card, ...overrides }, {
    expectFileHash: current.fileHash,
  }).card;
}

function options(
  dir: string,
  executor: Executor,
  overrides: Partial<CardStackOptions> = {},
): CardStackOptions {
  return {
    projectDir: dir,
    task: {
      id: TASK_ID,
      flow: "stack",
      attempt: 1,
      title: "Build the feature",
      goal: "Ship the smallest safe change",
    },
    stackRun: STACK_RUN,
    runId: STACK_RUN,
    workDir: dir,
    cardDir: cardDir(dir),
    agents,
    executor,
    modelFor: (step) => step.model ?? "test/model#high",
    timeoutMs: 5_000,
    ...overrides,
  };
}

function draft(spec = "# SPEC: example\n\nBuild the example safely.", questions: string[] = []): string {
  return JSON.stringify({ spec_markdown: spec, questions });
}

function planText(
  cards = 1,
  kind: "mechanical" | "exploratory" = "mechanical",
): string {
  return JSON.stringify({
    goal: "Ship the example safely",
    cards: Array.from({ length: cards }, (_, index) => ({
      id: `card-${index + 1}`,
      title: `Do card ${index + 1}`,
      why: "Part of the approved SPEC",
      what: "Implement the smallest safe change",
      how: ["Edit the target file"],
      dependsOn: index === 0 ? [] : [`card-${index}`],
      degradation: "Blocked without a safe change",
      checks: ["node --test"],
      rollback: "Revert the commit",
      kind,
      files: ["card-artifacts"],
    })),
  });
}

function verdictText(
  verdict: "pass" | "changes_requested" | "blocked" = "pass",
): string {
  if (verdict === "pass") {
    return JSON.stringify({ verdict, defect: "none", findings: [], evidence: ["ok"] });
  }
  return JSON.stringify({
    verdict,
    defect: "plan",
    findings: [
      {
        severity: "major",
        file: "PLAN.md",
        problem: "A card is not atomic",
        required_change: "Split it",
      },
    ],
    evidence: ["PLAN.md:1"],
  });
}

/** Phase-aware default: discover draft, planner plan, reviewer verdict, close. */
function defaultText(input: ExecutorInput): string {
  if (input.step.id === "plan") return planText();
  if (input.step.id === "plan-review") return verdictText();
  if (input.step.id.startsWith("implement-")) return "Implemented the card.";
  if (input.step.id.startsWith("verify-")) return verdictText();
  if (input.step.id === "close") return "Closed the stack card.";
  return draft();
}

interface OkOptions {
  cost?: number;
  costKnown?: boolean;
  model?: string;
  sessionID?: string;
}

function ok(input: ExecutorInput, text: string, options: OkOptions = {}): StepExecution {
  const now = new Date().toISOString();
  return {
    stepId: input.step.id,
    agent: input.step.agent,
    model: options.model ?? "test/model#high",
    sessionID: options.sessionID ?? `ses-${input.step.id}`,
    status: "succeeded",
    text,
    transcript: text,
    ...(options.costKnown === false
      ? { costKnown: false }
      : options.costKnown === true
        ? { cost: options.cost ?? 0, costKnown: true }
        : { cost: options.cost ?? 0.01 }),
    startedAt: now,
    endedAt: now,
    durationMs: 5,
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
    ) => StepExecution | Promise<StepExecution> = (input) => ok(input, defaultText(input)),
  ) {}

  async run(input: ExecutorInput): Promise<StepExecution> {
    this.calls.push(input.step.id);
    this.inputs.push(input);
    return this.behavior(input, this.calls.length);
  }
}

function readSnapshot(dir: string): CardCheckpoint {
  const snapshot = readCard(dir, STACK_RUN, TASK_ID);
  assert.ok(snapshot !== undefined);
  return snapshot.card;
}

function approvedAwaiting(dir: string): { spec: string; hash: string } {
  const spec = "# SPEC: approved\n\n> Status: confirmed\n\nBody.\n";
  const hash = sha(spec);
  writeFile(path.join(cardDir(dir), "SPEC.md"), spec);
  writeRawCard(
    dir,
    baseCard({
      phase: "awaiting_spec",
      status: "waiting",
      spec: { path: "SPEC.md", hash },
      approval: { hash, approvedAt: new Date(0).toISOString(), mode: "human" },
    }),
  );
  return { spec, hash };
}

function planningCard(dir: string): void {
  approvedAwaiting(dir);
  setCard(dir, { phase: "planning", status: "running" });
}

function writePlan(
  dir: string,
  cards = 1,
  kind: "mechanical" | "exploratory" = "mechanical",
): { plan: unknown; markdown: string; hash: string } {
  const plan = validateStackPlan(JSON.parse(planText(cards, kind)));
  const markdown = renderStackPlanMarkdown(plan);
  writeFile(path.join(cardDir(dir), "PLAN.md"), markdown);
  writeFile(path.join(cardDir(dir), "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  return { plan, markdown, hash: sha(markdown) };
}

function reviewCard(
  dir: string,
  cards = 1,
  kind: "mechanical" | "exploratory" = "mechanical",
): { markdown: string; hash: string } {
  approvedAwaiting(dir);
  const files = writePlan(dir, cards, kind);
  setCard(dir, {
    phase: "plan_review",
    status: "running",
    plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: files.hash },
  });
  return files;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

void describe("runCardStack preflight", () => {
  void it("rejects empty title or goal before any session", async () => {
    for (const field of ["title", "goal"] as const) {
      const dir = project();
      init(dir);
      const executor = new FakeExecutor();
      const result = await runCardStack(
        options(dir, executor, {
          task: { ...options(dir, executor).task, [field]: "   " },
        }),
      );
      assert.strictEqual(result.status, "failed");
      assert.match(result.error ?? "", /invalid_input/);
      assert.strictEqual(executor.calls.length, 0);
    }
  });

  void it("refuses maxCost without a beforeSession gate before reading or calling the executor", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor();
    const result = await runCardStack(options(dir, executor, { maxCost: 0.5 }));
    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /invalid_input/);
    assert.match(result.error ?? "", /beforeSession/);
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("blocks a broken or foreign checkpoint without a session", async () => {
    const broken = project();
    writeFile(cardFile(broken, STACK_RUN, TASK_ID), "{ nope");
    const brokenExecutor = new FakeExecutor();
    const brokenResult = await runCardStack(options(broken, brokenExecutor));
    assert.strictEqual(brokenResult.status, "blocked");
    assert.match(brokenResult.error ?? "", /invalid_checkpoint/);
    assert.strictEqual(brokenExecutor.calls.length, 0);

    const foreign = project();
    writeRawCard(foreign, { ...baseCard(), taskId: "bt-other" });
    const foreignExecutor = new FakeExecutor();
    const foreignResult = await runCardStack(options(foreign, foreignExecutor));
    assert.strictEqual(foreignResult.status, "blocked");
    assert.strictEqual(foreignExecutor.calls.length, 0);
  });

  void it("blocks a checkpoint whose flow disagrees with the task", async () => {
    const dir = project();
    init(dir, "stack");
    const executor = new FakeExecutor();
    const result = await runCardStack(
      options(dir, executor, {
        task: { ...options(dir, executor).task, flow: "stack_strict" },
      }),
    );
    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("blocks waiting outside awaiting_spec", async () => {
    const dir = project();
    writeRawCard(dir, baseCard({ phase: "discover", status: "waiting" }));
    const executor = new FakeExecutor();
    const result = await runCardStack(options(dir, executor));
    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("returns cancelled without a session", async () => {
    const dir = project();
    writeRawCard(dir, baseCard({ phase: "awaiting_spec", status: "cancelled" }));
    const executor = new FakeExecutor();
    const result = await runCardStack(options(dir, executor));
    assert.strictEqual(result.status, "cancelled");
    assert.strictEqual(executor.calls.length, 0);
  });
});

void describe("runCardStack discover", () => {
  void it("writes the checkpoint before the session and sends title+goal", async () => {
    const dir = project();
    init(dir);
    let seen: CardCheckpoint | undefined;
    const executor = new FakeExecutor((input) => {
      if (seen === undefined) seen = readSnapshot(dir);
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.deepStrictEqual(executor.calls.slice(0, 3), ["discover", "plan", "plan-review"]);
    assert.ok(executor.calls.includes("implement-card-1"));
    assert.deepStrictEqual(seen?.phase, "discover");
    assert.deepStrictEqual(seen?.status, "running");
    assert.match(executor.inputs[0].prompt, /Build the feature/);
    assert.match(executor.inputs[0].prompt, /Ship the smallest safe change/);
    assert.match(executor.inputs[0].prompt, /# SPEC/);
    assert.strictEqual(result.status, "succeeded");
  });

  void it("auto-approves flow=stack with no questions and records usage", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) =>
      ok(
        input,
        input.step.id === "discover" ? draft("# SPEC: auto\n\nNo questions.", []) : defaultText(input),
      ),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    // Auto-approval continues into planning/review and then the card cycle.
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.status, "succeeded");
    assert.strictEqual(card.approval?.mode, "auto");
    assert.strictEqual(card.spec?.hash, card.approval?.hash);
    assert.deepStrictEqual(card.questions, []);
    assert.deepStrictEqual(
      card.usage.map((entry) => [entry.role, entry.phase, entry.usageKey]),
      [
        ["architect", "discover", `${STACK_RUN}/${TASK_ID}/1`],
        ["planner", "planning", `${STACK_RUN}/${TASK_ID}/2`],
        ["reviewer", "plan_review", `${STACK_RUN}/${TASK_ID}/3`],
        ["implementer", "implementing", `${STACK_RUN}/${TASK_ID}/4`],
        ["verifier", "verifying", `${STACK_RUN}/${TASK_ID}/5`],
        ["implementer", "closing", `${STACK_RUN}/${TASK_ID}/6`],
      ],
    );
    for (const entry of card.usage) {
      assert.strictEqual(entry.state, "complete");
      assert.strictEqual(entry.costKnown, true);
      assert.strictEqual(entry.cost, 0.01);
    }
    assert.ok(fs.existsSync(path.join(cardDir(dir), "discover-attempt-1.md")));
    assert.ok(fs.existsSync(path.join(cardDir(dir), "SPEC.md")));
    assert.ok(fs.existsSync(path.join(cardDir(dir), "card-01-card-1-diff.md")));
    assert.ok(fs.existsSync(path.join(cardDir(dir), "card-01-card-1-verification.md")));
    assert.ok(fs.existsSync(path.join(cardDir(dir), "close-report.md")));
  });

  void it("keeps cancelled and appends usage when the card is cancelled mid-session", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "discover") {
        const current = readCard(dir, STACK_RUN, TASK_ID);
        assert.ok(current);
        writeCard(dir, { ...current.card, status: "cancelled" }, {
          expectFileHash: current.fileHash,
        });
      }
      return ok(input, defaultText(input));
    });

    await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    // The usage append re-reads under the lock and must not resurrect `running`.
    assert.strictEqual(card.status, "cancelled");
    assert.strictEqual(card.usage.length, 1);
    assert.strictEqual(card.usage[0]?.role, "architect");
  });

  void it("parks flow=stack with questions in awaiting_spec", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) =>
      ok(input, draft("# SPEC: questions\n\nDraft.", ["Which API?"])),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "awaiting_spec");
    assert.strictEqual(executor.calls.length, 1);
    assert.strictEqual(card.phase, "awaiting_spec");
    assert.strictEqual(card.status, "waiting");
    assert.deepStrictEqual(card.questions, ["Which API?"]);
    assert.strictEqual(card.approval, undefined);
    const questions = fs.readFileSync(path.join(cardDir(dir), "questions.md"), "utf-8");
    assert.match(questions, /Which API\?/);
  });

  void it("parks flow=stack_strict even with no questions", async () => {
    const dir = project();
    init(dir, "stack_strict");
    const executor = new FakeExecutor((input) => ok(input, draft("# SPEC: strict\n\nBody.", [])));

    const result = await runCardStack(
      options(dir, executor, {
        task: { ...options(dir, executor).task, flow: "stack_strict" },
      }),
    );
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "awaiting_spec");
    assert.strictEqual(card.phase, "awaiting_spec");
    assert.strictEqual(card.status, "waiting");
    assert.strictEqual(card.approval, undefined);
  });

  void it("is idempotent when already awaiting an approval", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) => ok(input, draft("# SPEC: q\n\nBody.", ["Q?"])));
    const runOptions = options(dir, executor);

    const first = await runCardStack(runOptions);
    const second = await runCardStack(runOptions);
    const card = readSnapshot(dir);

    assert.strictEqual(first.status, "awaiting_spec");
    assert.strictEqual(second.status, "awaiting_spec");
    assert.strictEqual(executor.calls.length, 1);
    assert.strictEqual(card.phase, "awaiting_spec");
    assert.strictEqual(card.status, "waiting");
  });

  void it("writes unknown cost as unknown, never zero", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) =>
      input.step.id === "discover"
        ? ok(input, draft("# SPEC: unknown\n\nBody.", []), { costKnown: false })
        : ok(input, defaultText(input)),
    );

    await runCardStack(options(dir, executor));
    const usage = readSnapshot(dir).usage[0];

    assert.strictEqual(usage.costKnown, false);
    assert.strictEqual("cost" in usage, false);
    assert.strictEqual(usage.state, "complete");
  });

  void it("records usage for a failed session and keeps the phase resumable", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) => ({
      ...ok(input, "", { cost: 0.02 }),
      status: "failed",
      error: "provider down",
    }));

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "failed");
    assert.strictEqual(card.status, "failed");
    assert.strictEqual(card.usage.length, 1);
    assert.strictEqual(card.usage[0].state, "complete");
    assert.strictEqual(card.usage[0].cost, 0.02);
    assert.strictEqual(fs.existsSync(path.join(cardDir(dir), "discover-attempt-1.md")), false);
  });

  void it("blocks an invalid discover response with usage persisted", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) => ok(input, "not json"));

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(card.status, "blocked");
    assert.strictEqual(card.usage.length, 1);
  });
});

void describe("runCardStack adoption", () => {
  void it("adopts an artifact before SPEC without an architect session", async () => {
    const dir = project();
    init(dir);
    const text = draft("# SPEC: adopted\n\nBody.", []);
    writeFile(path.join(cardDir(dir), "discover-attempt-1.md"), text);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(executor.calls.slice(0, 2), ["plan", "plan-review"]);
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.status, "succeeded");
    assert.strictEqual(card.approval?.mode, "auto");
    assert.strictEqual(
      fs.readFileSync(path.join(cardDir(dir), "SPEC.md"), "utf-8"),
      "# SPEC: adopted\n> Status: confirmed\n\nBody.\n",
    );
  });

  void it("adopts an artifact when SPEC already exists from a crash", async () => {
    const dir = project();
    init(dir);
    const text = draft("# SPEC: recovered\n\nBody.", []);
    writeFile(path.join(cardDir(dir), "discover-attempt-1.md"), text);
    writeFile(path.join(cardDir(dir), "SPEC.md"), "# SPEC: recovered\n\nBody.\n");
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(executor.calls.slice(0, 2), ["plan", "plan-review"]);
    assert.strictEqual(readSnapshot(dir).phase, "closing");
  });

  void it("adopts questions into awaiting_spec without a session", async () => {
    const dir = project();
    init(dir);
    writeFile(
      path.join(cardDir(dir), "discover-attempt-1.md"),
      draft("# SPEC: adopted q\n\nBody.", ["Q1?"]),
    );
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "awaiting_spec");
    assert.strictEqual(executor.calls.length, 0);
    assert.deepStrictEqual(card.questions, ["Q1?"]);
    assert.strictEqual(card.phase, "awaiting_spec");
  });

  void it("does not overwrite an already approved SPEC", async () => {
    const dir = project();
    const spec = "# SPEC: approved\n\n> Status: confirmed\n\nBody.\n";
    const hash = sha(spec);
    writeRawCard(
      dir,
      baseCard({
        phase: "discover",
        spec: { path: "SPEC.md", hash },
        approval: { hash, approvedAt: new Date(0).toISOString(), mode: "human" },
      }),
    );
    writeFile(path.join(cardDir(dir), "SPEC.md"), spec);
    writeFile(path.join(cardDir(dir), "discover-attempt-1.md"), draft("# SPEC: other\n\nBody."));
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(executor.calls.length, 0);
    assert.strictEqual(fs.readFileSync(path.join(cardDir(dir), "SPEC.md"), "utf-8"), spec);
  });

  void it("blocks contradictory artifacts without a session", async () => {
    const invalid = project();
    init(invalid);
    writeFile(path.join(cardDir(invalid), "discover-attempt-1.md"), "{ nope");
    const invalidExecutor = new FakeExecutor();
    assert.strictEqual((await runCardStack(options(invalid, invalidExecutor))).status, "blocked");
    assert.strictEqual(invalidExecutor.calls.length, 0);

    const specOnly = project();
    init(specOnly);
    writeFile(path.join(cardDir(specOnly), "SPEC.md"), "# SPEC\n\nBody.\n");
    const specExecutor = new FakeExecutor();
    assert.strictEqual((await runCardStack(options(specOnly, specExecutor))).status, "blocked");
    assert.strictEqual(specExecutor.calls.length, 0);

    const questionsOnly = project();
    init(questionsOnly);
    writeFile(path.join(cardDir(questionsOnly), "questions.md"), "# Questions\n\n- Q?\n");
    const questionsExecutor = new FakeExecutor();
    assert.strictEqual((await runCardStack(options(questionsOnly, questionsExecutor))).status, "blocked");
    assert.strictEqual(questionsExecutor.calls.length, 0);
  });
});

void describe("runCardStack resume and later phases", () => {
  void it("normalizes a blocked discover card to running before the session", async () => {
    const dir = project();
    init(dir);
    setCard(dir, { status: "blocked" });
    let seen: CardCheckpoint | undefined;
    const executor = new FakeExecutor((input) => {
      seen = readSnapshot(dir);
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(seen?.status, "running");
    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(executor.calls.slice(0, 3), ["discover", "plan", "plan-review"]);
  });

  void it("normalizes an interrupted planning card and resumes planning", async () => {
    const dir = project();
    approvedAwaiting(dir);
    setCard(dir, { phase: "planning", status: "interrupted" });
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.status, "succeeded");
    assert.deepStrictEqual(executor.calls.slice(0, 2), ["plan", "plan-review"]);
  });

  void it("normalizes approval in awaiting_spec into planning and review", async () => {
    const dir = project();
    approvedAwaiting(dir);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.status, "succeeded");
    assert.deepStrictEqual(executor.calls.slice(0, 2), ["plan", "plan-review"]);
  });

  void it("blocks an approval whose SPEC bytes changed", async () => {
    const dir = project();
    approvedAwaiting(dir);
    writeFile(path.join(cardDir(dir), "SPEC.md"), "# SPEC: edited after approval\n");
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /changed after approval/);
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("resumes implementing/running and runs the accepted plan to succeeded", async () => {
    const dir = project();
    approvedAwaiting(dir);
    const files = writePlan(dir, 1);
    setCard(dir, {
      phase: "implementing",
      status: "running",
      plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: files.hash },
    });
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(readSnapshot(dir).phase, "closing");
    assert.deepStrictEqual(executor.calls.slice(0, 3), [
      "implement-card-1",
      "verify-card-1",
      "close",
    ]);
  });

  void it("blocks implementing without approval or plan", async () => {
    const dir = project();
    writeRawCard(dir, baseCard({ phase: "implementing", status: "running" }));
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(executor.calls.length, 0);
  });
});

void describe("runCardStack C6 hash guard", () => {
  function implementingCard(dir: string): { markdown: string; hash: string } {
    const files = reviewCard(dir);
    setCard(dir, {
      phase: "implementing",
      status: "running",
      plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: files.hash },
    });
    return files;
  }

  void it("blocks the implementer when SPEC.md changed after approval", async () => {
    const dir = project();
    implementingCard(dir);
    writeFile(path.join(cardDir(dir), "SPEC.md"), "# SPEC: edited after approval\n");
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /SPEC\.md changed after approval/);
    assert.strictEqual(executor.calls.length, 0, "no implementer session starts");
    assert.strictEqual(readSnapshot(dir).status, "blocked");
  });

  void it("blocks the verifier when PLAN.md changed during implementation", async () => {
    const dir = project();
    reviewCard(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        writeFile(path.join(cardDir(dir), "PLAN.md"), "# PLAN: tampered\n");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /PLAN\.md/);
    assert.deepStrictEqual(executor.calls, ["plan-review", "implement-card-1"]);
    assert.strictEqual(readSnapshot(dir).status, "blocked");
  });

  void it("blocks the verifier when plan.json no longer matches PLAN.md", async () => {
    const dir = project();
    reviewCard(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        const other = validateStackPlan(JSON.parse(planText(2)));
        writeFile(
          path.join(cardDir(dir), "plan.json"),
          `${JSON.stringify(other, null, 2)}\n`,
        );
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /does not match/);
    assert.deepStrictEqual(executor.calls, ["plan-review", "implement-card-1"]);
    assert.strictEqual(readSnapshot(dir).status, "blocked");
  });

  void it("blocks the closing session when SPEC.md changed before close", async () => {
    const dir = project();
    const files = reviewCard(dir);
    setCard(dir, {
      phase: "closing",
      status: "running",
      plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: files.hash },
    });
    writeFile(path.join(cardDir(dir), "SPEC.md"), "# SPEC: edited before close\n");
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /SPEC\.md changed after approval/);
    assert.strictEqual(executor.calls.length, 0, "no closing session starts");
    assert.strictEqual(readSnapshot(dir).status, "blocked");
  });

  void it("retries after the approved SPEC bytes are restored", async () => {
    const dir = project();
    implementingCard(dir);
    const specFile = path.join(cardDir(dir), "SPEC.md");
    const approved = fs.readFileSync(specFile, "utf-8");
    writeFile(specFile, "# SPEC: edited\n");

    const firstExecutor = new FakeExecutor();
    const first = await runCardStack(options(dir, firstExecutor));
    assert.strictEqual(first.status, "blocked");
    assert.strictEqual(readSnapshot(dir).status, "blocked");
    assert.strictEqual(firstExecutor.calls.length, 0);

    writeFile(specFile, approved);
    const secondExecutor = new FakeExecutor();
    const second = await runCardStack(options(dir, secondExecutor));

    assert.strictEqual(second.status, "succeeded");
    assert.deepStrictEqual(secondExecutor.calls, [
      "implement-card-1",
      "verify-card-1",
      "close",
    ]);
    assert.strictEqual(readSnapshot(dir).status, "succeeded");
  });
});

void describe("runCardStack planning", () => {
  void it("accepts a 1..8 card plan and writes deterministic PLAN files", async () => {
    const dir = project();
    planningCard(dir);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);
    const markdown = fs.readFileSync(path.join(cardDir(dir), "PLAN.md"), "utf-8");
    const json = fs.readFileSync(path.join(cardDir(dir), "plan.json"), "utf-8");

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.status, "succeeded");
    assert.strictEqual(card.planRework, 0);
    assert.strictEqual(card.planLimitRework, false);
    assert.strictEqual(card.plan?.hash, sha(markdown));
    assert.strictEqual(markdown, renderStackPlanMarkdown(validateStackPlan(JSON.parse(json))));
    assert.deepStrictEqual(executor.calls.slice(0, 2), ["plan", "plan-review"]);
    assert.deepStrictEqual(
      card.usage.slice(0, 2).map((entry) => [entry.role, entry.phase, entry.attempt]),
      [
        ["planner", "planning", 1],
        ["reviewer", "plan_review", 1],
      ],
    );
    assert.ok(fs.existsSync(path.join(cardDir(dir), "plan-attempt-1.md")));
    assert.ok(fs.existsSync(path.join(cardDir(dir), "plan-review-attempt-1.md")));
  });

  void it("accepts the full eight-card ceiling", async () => {
    const dir = project();
    planningCard(dir);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? planText(8) : defaultText(input)),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.planLimitRework, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(cardDir(dir), "plan.json"), "utf-8")).cards.length, 8);
  });

  void it("allows one plan-limit rework, then blocks without spending planRework", async () => {
    const dir = project();
    planningCard(dir);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? planText(9) : defaultText(input)),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /plan rework limit reached/);
    assert.strictEqual(card.status, "blocked");
    assert.strictEqual(card.planLimitRework, true);
    assert.strictEqual(card.planRework, 0);
    assert.deepStrictEqual(executor.calls, ["plan", "plan"]);
    assert.ok(fs.existsSync(path.join(cardDir(dir), "plan-attempt-1.md")));
    assert.ok(fs.existsSync(path.join(cardDir(dir), "plan-attempt-2.md")));
    assert.strictEqual(fs.existsSync(path.join(cardDir(dir), "PLAN.md")), false);
  });

  function scopeDefectText(): string {
    const plan = JSON.parse(planText(1)) as { cards: Array<Record<string, unknown>> };
    delete plan.cards[0].files;
    return JSON.stringify(plan);
  }

  function countingPlanner(
    planForCall: (call: number) => string,
    reviewForCall: (call: number) => string = () => verdictText("pass"),
  ): { executor: FakeExecutor; plannerCalls: () => number; reviews: () => number } {
    let plannerCalls = 0;
    let reviews = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        plannerCalls += 1;
        return ok(input, planForCall(plannerCalls));
      }
      if (input.step.id === "plan-review") {
        reviews += 1;
        return ok(input, reviewForCall(reviews));
      }
      return ok(input, defaultText(input));
    });
    return { executor, plannerCalls: () => plannerCalls, reviews: () => reviews };
  }

  void it("turns a mechanical card without files into one scope rework instead of a blocked run", async () => {
    const dir = project();
    planningCard(dir);
    const { executor, plannerCalls } = countingPlanner((call) =>
      call === 1 ? scopeDefectText() : planText(),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(plannerCalls(), 2);
    assert.strictEqual(card.planRework, 0);
    assert.strictEqual(card.planScopeRework, true);
    assert.strictEqual(card.planLimitRework, false);
  });

  void it("blocks on the second plan that still omits files for a mechanical card", async () => {
    const dir = project();
    planningCard(dir);
    const { executor, plannerCalls } = countingPlanner(() => scopeDefectText());

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /plan rework limit reached/);
    assert.strictEqual(plannerCalls(), 2);
    assert.strictEqual(card.planRework, 0);
    assert.strictEqual(card.planScopeRework, true);
  });

  void it("reviewer -> limit: both reworks run before the corrected plan is accepted", async () => {
    const dir = project();
    planningCard(dir);
    const { executor, plannerCalls, reviews } = countingPlanner(
      (call) => (call === 2 ? planText(9) : planText()),
      (call) => (call === 1 ? verdictText("changes_requested") : verdictText("pass")),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(plannerCalls(), 3);
    assert.strictEqual(reviews(), 2);
    assert.strictEqual(card.planRework, 1);
    assert.strictEqual(card.planLimitRework, true);
    assert.notStrictEqual(card.planScopeRework, true);
  });

  void it("reviewer -> scope: both reworks run before the corrected plan is accepted", async () => {
    const dir = project();
    planningCard(dir);
    const { executor, plannerCalls, reviews } = countingPlanner(
      (call) => (call === 2 ? scopeDefectText() : planText()),
      (call) => (call === 1 ? verdictText("changes_requested") : verdictText("pass")),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(plannerCalls(), 3);
    assert.strictEqual(reviews(), 2);
    assert.strictEqual(card.planRework, 1);
    assert.strictEqual(card.planScopeRework, true);
    assert.strictEqual(card.planLimitRework, false);
  });

  void it("limit -> scope: both reworks run and the loop ceiling does not strand the second rework", async () => {
    const dir = project();
    planningCard(dir);
    const { executor, plannerCalls } = countingPlanner((call) =>
      call === 1 ? planText(9) : call === 2 ? scopeDefectText() : planText(),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(plannerCalls(), 3);
    assert.strictEqual(card.planRework, 0);
    assert.strictEqual(card.planLimitRework, true);
    assert.strictEqual(card.planScopeRework, true);
  });

  void it("scope -> limit: both reworks run before the corrected plan is accepted", async () => {
    const dir = project();
    planningCard(dir);
    const { executor, plannerCalls } = countingPlanner((call) =>
      call === 1 ? scopeDefectText() : call === 2 ? planText(9) : planText(),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(plannerCalls(), 3);
    assert.strictEqual(card.planRework, 0);
    assert.strictEqual(card.planScopeRework, true);
    assert.strictEqual(card.planLimitRework, true);
  });

  void it("blocks an invalid planner response without starting review", async () => {
    const dir = project();
    planningCard(dir);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan" ? "not json" : defaultText(input)),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /invalid/);
    assert.strictEqual(card.status, "blocked");
    assert.deepStrictEqual(executor.calls, ["plan"]);
    assert.strictEqual(fs.existsSync(path.join(cardDir(dir), "PLAN.md")), false);
  });

  void it("adopts valid plan files from the files-to-card window without a planner session", async () => {
    const dir = project();
    planningCard(dir);
    const files = writePlan(dir, 2);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(executor.calls.slice(0, 1), ["plan-review"]);
    assert.strictEqual(card.plan?.hash, files.hash);
    assert.strictEqual(card.phase, "closing");
  });

  void it("blocks when only one of PLAN.md/plan.json exists in planning", async () => {
    const dir = project();
    planningCard(dir);
    writeFile(path.join(cardDir(dir), "PLAN.md"), "# PLAN\n");
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("blocks an edited SPEC before planning and resumes after restore", async () => {
    const dir = project();
    planningCard(dir);
    const approved = fs.readFileSync(path.join(cardDir(dir), "SPEC.md"), "utf-8");
    writeFile(path.join(cardDir(dir), "SPEC.md"), "# SPEC: edited after approval\n");
    const blockedExecutor = new FakeExecutor();

    const first = await runCardStack(options(dir, blockedExecutor));
    assert.strictEqual(first.status, "blocked");
    assert.match(first.error ?? "", /changed after approval/);
    assert.strictEqual(blockedExecutor.calls.length, 0);

    writeFile(path.join(cardDir(dir), "SPEC.md"), approved);
    setCard(dir, { status: "blocked" });
    const executor = new FakeExecutor();
    const second = await runCardStack(options(dir, executor));

    assert.strictEqual(second.status, "succeeded");
    assert.deepStrictEqual(executor.calls.slice(0, 2), ["plan", "plan-review"]);
  });
});

void describe("runCardStack plan_review", () => {
  void it("runs one rework on changes_requested and passes on the retry", async () => {
    const dir = project();
    planningCard(dir);
    let review = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan-review") {
        review += 1;
        return ok(input, review === 1 ? verdictText("changes_requested") : verdictText("pass"));
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.status, "succeeded");
    assert.strictEqual(card.planRework, 1);
    assert.strictEqual(card.planLimitRework, false);
    assert.strictEqual(card.planFeedback, undefined);
    assert.deepStrictEqual(executor.calls.slice(0, 4), [
      "plan",
      "plan-review",
      "plan",
      "plan-review",
    ]);
    assert.ok(fs.existsSync(path.join(cardDir(dir), "plan-review-attempt-2.md")));
  });

  void it("blocks a second changes_requested and keeps planLimitRework untouched", async () => {
    const dir = project();
    planningCard(dir);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan-review" ? verdictText("changes_requested") : defaultText(input)),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /plan rework limit reached/);
    assert.strictEqual(card.phase, "plan_review");
    assert.strictEqual(card.status, "blocked");
    assert.strictEqual(card.planRework, 1);
    assert.strictEqual(card.planLimitRework, false);
  });

  void it("blocks a blocked verdict", async () => {
    const dir = project();
    planningCard(dir);
    const executor = new FakeExecutor((input) =>
      ok(input, input.step.id === "plan-review" ? verdictText("blocked") : defaultText(input)),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(card.status, "blocked");
    assert.strictEqual(card.phase, "plan_review");
  });

  void it("blocks an edited PLAN before review without a reviewer session", async () => {
    const dir = project();
    reviewCard(dir);
    writeFile(path.join(cardDir(dir), "PLAN.md"), "# PLAN: tampered\n");
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /PLAN\.md/);
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("blocks a plan.json that does not match PLAN.md", async () => {
    const dir = project();
    reviewCard(dir);
    writeFile(
      path.join(cardDir(dir), "plan.json"),
      `${JSON.stringify(validateStackPlan(JSON.parse(planText(2))), null, 2)}\n`,
    );
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /does not match/);
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("rejects a verdict when PLAN.md changed during review", async () => {
    const dir = project();
    reviewCard(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan-review") {
        writeFile(path.join(cardDir(dir), "PLAN.md"), "# PLAN: changed mid-review\n");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(card.phase, "plan_review");
    assert.strictEqual(card.status, "blocked");
    assert.deepStrictEqual(executor.calls, ["plan-review"]);
  });

  void it("rejects a verdict when SPEC.md changed during review", async () => {
    const dir = project();
    reviewCard(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan-review") {
        writeFile(path.join(cardDir(dir), "SPEC.md"), "# SPEC: changed mid-review\n");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(readSnapshot(dir).phase, "plan_review");
  });

  void it("runs the accepted plan to succeeded and stays terminal on rerun", async () => {
    const dir = project();
    reviewCard(dir);
    const executor = new FakeExecutor();

    const first = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(first.status, "succeeded");
    assert.strictEqual(card.phase, "closing");
    assert.strictEqual(card.status, "succeeded");
    const calls = executor.calls.length;

    const second = await runCardStack(options(dir, executor));
    assert.strictEqual(second.status, "succeeded");
    assert.strictEqual(executor.calls.length, calls, "a finished card opens no session");
    assert.strictEqual(readSnapshot(dir).phase, "closing");
  });
});

function usageEntry(overrides: Partial<CardUsage> = {}): CardUsage {
  const at = new Date(0).toISOString();
  return {
    usageKey: `${STACK_RUN}/${TASK_ID}/1`,
    role: "architect",
    agent: "architect",
    model: "test/model",
    attempt: 1,
    phase: "discover",
    state: "complete",
    cost: 0.5,
    costKnown: true,
    sessionId: "ses-prior",
    recordedAt: at,
    ...overrides,
  };
}

void describe("CardStackResult shape", () => {
  void it("always returns a status and the last readable card", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor();
    const result: CardStackResult = await runCardStack(options(dir, executor));
    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(result.card?.phase, "closing");
    assert.strictEqual(result.card?.status, "succeeded");
    assert.strictEqual(result.closing?.gate.status, "skipped");
  });
});

void describe("runCardStack result cost", () => {
  void it("reports only the new cost of this invocation", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.ok(card.usage.length > 0);
    const expected = card.usage.reduce((sum, entry) => sum + (entry.cost ?? 0), 0);
    assert.strictEqual(result.cost, expected);
    assert.strictEqual(result.costKnown, true);
  });

  void it("does not count a prior complete entry in result.cost", async () => {
    const dir = project();
    init(dir);
    setCard(dir, { usage: [usageEntry({ usageKey: `${STACK_RUN}/${TASK_ID}/1` })] });
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(card.usage[0]?.cost, 0.5, "the prior entry stays in the ledger");
    const newEntries = card.usage.slice(1);
    const expected = newEntries.reduce((sum, entry) => sum + (entry.cost ?? 0), 0);
    assert.strictEqual(result.cost, expected);
    assert.strictEqual(result.costKnown, true);
  });

  void it("reports unknown when the ledger has a pending entry", async () => {
    const dir = project();
    const pending = usageEntry({
      state: "pending",
      costKnown: false,
      sessionId: undefined,
      usageKey: `${STACK_RUN}/${TASK_ID}/1`,
    });
    delete pending.cost;
    writeRawCard(
      dir,
      baseCard({ phase: "awaiting_spec", status: "waiting", usage: [pending] }),
    );
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "awaiting_spec");
    assert.strictEqual(result.cost, 0);
    assert.strictEqual(result.costKnown, false);
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("reports unknown when a new session cost is unknown", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) =>
      input.step.id === "plan"
        ? ok(input, planText(), { costKnown: false })
        : ok(input, defaultText(input)),
    );

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(result.costKnown, false);
    assert.strictEqual(typeof result.cost, "number");
    assert.ok(
      card.usage.some((entry) => entry.state === "complete" && entry.costKnown === false),
      "the unknown entry is not turned into zero",
    );
  });

  void it("reports known zero for a free model", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) =>
      ok(input, defaultText(input), { cost: 0, costKnown: true }),
    );

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(result.cost, 0);
    assert.strictEqual(result.costKnown, true);
  });

  void it("returns unknown when the ledger is unreadable", async () => {
    const dir = project();
    writeFile(cardFile(dir, STACK_RUN, TASK_ID), "{ nope");
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(result.card, undefined);
    assert.strictEqual(result.cost, 0);
    assert.strictEqual(result.costKnown, false);
    assert.strictEqual(executor.calls.length, 0);
  });
});

function blockText(defect: "plan" | "needs-exploration" | "impossible" | "spec"): string {
  return JSON.stringify({
    status: "blocked",
    defect,
    card: "card-1",
    evidence: ["file.ts:1 — fact"],
    conflict: "card is not executable",
    minimal_fix: "revise the card",
  });
}

function revisedPlanText(what = "Revised the card body"): string {
  const plan = JSON.parse(planText(1)) as { goal: string; cards: Array<Record<string, unknown>> };
  plan.cards[0].what = what;
  return JSON.stringify(plan);
}

void describe("runCardStack transition budget and full cycle", () => {
  void it("computes floor 16 for one card and 72 for eight, capped at 128", () => {
    assert.strictEqual(phaseTransitionBudget(1), 16);
    assert.strictEqual(phaseTransitionBudget(8), 72);
    assert.strictEqual(phaseTransitionBudget(100), MAX_PHASE_TRANSITIONS);
    assert.strictEqual(MAX_PHASE_TRANSITIONS, 128);
  });

  void it("runs 2 cards sequentially to succeeded", async () => {
    const dir = project();
    reviewCard(dir, 2);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(
      executor.calls.filter((id) => id !== "plan" && id !== "plan-review"),
      ["implement-card-1", "verify-card-1", "implement-card-2", "verify-card-2", "close"],
      "cards are strictly sequential",
    );
    assert.strictEqual(readSnapshot(dir).phase, "closing");
    assert.strictEqual(readSnapshot(dir).status, "succeeded");
  });

  void it("runs 8 cards to succeeded without the transition limit", async () => {
    const dir = project();
    reviewCard(dir, 8);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded");
    assert.ok(!/phase transition limit/.test(result.error ?? ""));
    assert.strictEqual(readSnapshot(dir).currentCard, 7);
    assert.strictEqual(readSnapshot(dir).phase, "closing");
  });

  void it("still trips the emergency cap with an injected budget of 3", async () => {
    const dir = project();
    reviewCard(dir, 1);
    const executor = new FakeExecutor();

    const result = await runCardStack(
      options(dir, executor, { maxPhaseTransitions: 3 }),
    );

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /phase transition limit exceeded/);
    assert.strictEqual(executor.calls.length, 3);
  });
});

void describe("runCardStack card gates and rework", () => {
  void it("retries the gate and records gateAttempt", async () => {
    const dir = project();
    reviewCard(dir, 1);
    let implementations = 0;
    let attemptAtVerify: number | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("implement-")) {
        implementations += 1;
        if (implementations >= 2) {
          writeFile(path.join(dir, "ok.txt"), "ok");
        }
        return ok(input, "Implemented.");
      }
      if (input.step.id.startsWith("verify-")) {
        attemptAtVerify = readSnapshot(dir).gateAttempt;
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        checks: [{ name: "ok", command: "test -f ok.txt" }],
        baseline: false,
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(implementations, 2);
    assert.strictEqual(attemptAtVerify, 2);
  });

  void it("allows exactly one card rework after changes_requested", async () => {
    const dir = project();
    reviewCard(dir, 1);
    let verifications = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("verify-")) {
        verifications += 1;
        return ok(
          input,
          JSON.stringify({
            verdict: "changes_requested",
            defect: "code",
            findings: [
              {
                severity: "major",
                file: "src/x.ts",
                problem: "regression",
                required_change: "fix it",
              },
            ],
            evidence: ["diff"],
          }),
        );
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /card rework limit reached/);
    assert.strictEqual(verifications, 2);
    assert.strictEqual(executor.calls.filter((id) => id.startsWith("implement-")).length, 2);
    assert.strictEqual(readSnapshot(dir).cardRework, 1);
  });

  for (const defect of ["plan", "needs-exploration", "impossible"] as const) {
    void it(`replans one card after a ${defect} block`, async () => {
      const dir = project();
      reviewCard(dir, 1);
      let implementations = 0;
      let planReworkAtSecondImplement: number | undefined;
      const executor = new FakeExecutor((input) => {
        if (input.step.id.startsWith("implement-")) {
          implementations += 1;
          if (implementations === 2) {
            planReworkAtSecondImplement = readSnapshot(dir).cardPlanRework;
          }
          return implementations === 1
            ? ok(input, blockText(defect))
            : ok(input, "Implemented.");
        }
        if (input.step.id === "card-plan-card-1") return ok(input, revisedPlanText());
        if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
        return ok(input, defaultText(input));
      });

      const result = await runCardStack(
        options(dir, executor, {
          task: { ...options(dir, executor).task, model: "test/model#high" },
        }),
      );

      assert.strictEqual(result.status, "succeeded");
      assert.strictEqual(implementations, 2);
      assert.strictEqual(planReworkAtSecondImplement, 1);
    });
  }

  void it("blocks replanning that returns a mechanical card without files", async () => {
    const dir = project();
    reviewCard(dir, 1);
    let implementations = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("implement-")) {
        implementations += 1;
        return ok(input, implementations === 1 ? blockText("plan") : "Implemented.");
      }
      if (input.step.id === "card-plan-card-1") {
        const plan = JSON.parse(planText(1)) as { cards: Array<Record<string, unknown>> };
        delete plan.cards[0].files;
        plan.cards[0].what = "Revised without scope";
        return ok(input, JSON.stringify(plan));
      }
      if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        task: { ...options(dir, executor).task, model: "test/model#high" },
      }),
    );

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /mechanical cards must declare files: card-1/);
    assert.strictEqual(executor.calls.includes("card-plan-review-card-1"), false);
  });

  void it("replans past a legacy neighbour mechanical card without files", async () => {
    const dir = project();
    reviewCard(dir, 2);
    const legacy = JSON.parse(planText(2)) as { cards: Array<Record<string, unknown>> };
    delete legacy.cards[1].files;
    const legacyPlan = validateStackPlan(legacy);
    const markdown = renderStackPlanMarkdown(legacyPlan);
    writeFile(path.join(cardDir(dir), "PLAN.md"), markdown);
    writeFile(path.join(cardDir(dir), "plan.json"), `${JSON.stringify(legacyPlan, null, 2)}\n`);
    setCard(dir, { plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: sha(markdown) } });

    let implementations = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        implementations += 1;
        return ok(input, implementations === 1 ? blockText("plan") : "Implemented.");
      }
      if (input.step.id === "card-plan-card-1") {
        const revised = JSON.parse(JSON.stringify(legacy)) as {
          cards: Array<Record<string, unknown>>;
        };
        revised.cards[0].files = ["card-artifacts"];
        revised.cards[0].what = "Revised the first card";
        return ok(input, JSON.stringify(revised));
      }
      if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        task: { ...options(dir, executor).task, model: "test/model#high" },
      }),
    );

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(executor.calls.includes("card-plan-review-card-1"), true);
  });

  void it("blocks immediately on a spec defect", async () => {
    const dir = project();
    reviewCard(dir, 1);
    const executor = new FakeExecutor((input) =>
      input.step.id.startsWith("implement-") ? ok(input, blockText("spec")) : ok(input, defaultText(input)),
    );

    const result = await runCardStack(
      options(dir, executor, {
        task: { ...options(dir, executor).task, model: "test/model#high" },
      }),
    );

    assert.strictEqual(result.status, "blocked");
    assert.strictEqual(readSnapshot(dir).cardPlanRework, 0);
    assert.strictEqual(executor.calls.filter((id) => id.startsWith("implement-")).length, 1);
  });

  void it("escalates a local block to the paid implementer", async () => {
    const dir = project();
    reviewCard(dir, 1);
    let implementations = 0;
    const agentsSeen: string[] = [];
    let escalatedAtPaid: boolean | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("implement-")) {
        implementations += 1;
        agentsSeen.push(input.step.agent);
        if (implementations === 2) escalatedAtPaid = readSnapshot(dir).cardEscalated;
        return implementations === 1
          ? ok(input, blockText("needs-exploration"))
          : ok(input, "Implemented.");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(agentsSeen, ["implementer-local", "implementer"]);
    assert.strictEqual(escalatedAtPaid, true);
  });

  void it("Q5: board assignee/model affect only the implementer", async () => {
    const dir = project();
    reviewCard(dir, 1);
    const seen: Array<{ id: string; agent: string; model?: string }> = [];
    const executor = new FakeExecutor((input) => {
      seen.push({ id: input.step.id, agent: input.step.agent, model: input.step.model });
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        task: {
          ...options(dir, executor).task,
          assignee: "custom-agent",
          model: "custom/model#high",
        },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    const implement = seen.find((step) => step.id === "implement-card-1");
    const verify = seen.find((step) => step.id === "verify-card-1");
    assert.strictEqual(implement?.agent, "custom-agent");
    assert.strictEqual(implement?.model, "custom/model#high");
    assert.strictEqual(verify?.agent, "verifier");
    assert.notStrictEqual(verify?.model, "custom/model#high");
  });

  void it("keeps cancelled and appends usage when cancelled mid-implement", async () => {
    const dir = project();
    reviewCard(dir, 1);
    const executor = new FakeExecutor((input) => {
      if (input.step.id.startsWith("implement-")) {
        const current = readCard(dir, STACK_RUN, TASK_ID);
        assert.ok(current);
        writeCard(dir, { ...current.card, status: "cancelled" }, {
          expectFileHash: current.fileHash,
        });
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "cancelled");
    assert.strictEqual(card.status, "cancelled");
    assert.ok(card.usage.some((entry) => entry.role === "implementer"));
    assert.strictEqual(card.phase, "implementing");
  });
});

void describe("runCardStack implementer model routing (N4)", () => {
  interface SeenStep {
    id: string;
    agent: string;
    model?: string;
  }

  function recordingExecutor(seen: SeenStep[]): FakeExecutor {
    return new FakeExecutor((input) => {
      seen.push({ id: input.step.id, agent: input.step.agent, model: input.step.model });
      return ok(input, defaultText(input));
    });
  }

  void it("paid implementer and closing use the stack agent model", async () => {
    const dir = project();
    reviewCard(dir, 1, "exploratory");
    const seen: SeenStep[] = [];
    const executor = recordingExecutor(seen);

    const result = await runCardStack(
      options(dir, executor, {
        runModel: "run/model#high",
        agentModels: {
          implementer: "impl/model#high",
          verifier: "verify/model#high",
        },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    const implement = seen.find((step) => step.id === "implement-card-1");
    const close = seen.find((step) => step.id === "close");
    assert.strictEqual(implement?.agent, "implementer");
    assert.strictEqual(implement?.model, "impl/model#high");
    assert.strictEqual(close?.agent, "implementer");
    assert.strictEqual(close?.model, "impl/model#high");
  });

  void it("card model overrides the agent model and forces the paid implementer", async () => {
    const dir = project();
    reviewCard(dir, 1, "mechanical");
    const seen: SeenStep[] = [];
    const executor = recordingExecutor(seen);

    const result = await runCardStack(
      options(dir, executor, {
        runModel: "run/model#high",
        agentModels: { implementer: "impl/model#high" },
        task: {
          ...options(dir, executor).task,
          model: "card/model#high",
        },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    const implement = seen.find((step) => step.id === "implement-card-1");
    assert.strictEqual(implement?.agent, "implementer");
    assert.strictEqual(implement?.model, "card/model#high");
    // Closing is not the card implementer: it keeps the stack agent model.
    assert.strictEqual(seen.find((step) => step.id === "close")?.model, "impl/model#high");
  });

  void it("--model overrides card and agent models", async () => {
    const dir = project();
    reviewCard(dir, 1, "exploratory");
    const seen: SeenStep[] = [];
    const executor = recordingExecutor(seen);

    const result = await runCardStack(
      options(dir, executor, {
        runModel: "run/model#high",
        modelExplicit: true,
        agentModels: { implementer: "impl/model#high" },
        task: {
          ...options(dir, executor).task,
          model: "card/model#high",
        },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    assert.strictEqual(
      seen.find((step) => step.id === "implement-card-1")?.model,
      "run/model#high",
    );
    assert.strictEqual(seen.find((step) => step.id === "close")?.model, "run/model#high");
  });

  void it("local implementer still uses implementerLocalModel", async () => {
    const dir = project();
    reviewCard(dir, 1, "mechanical");
    const seen: SeenStep[] = [];
    const executor = recordingExecutor(seen);

    const result = await runCardStack(
      options(dir, executor, {
        runModel: "run/model#high",
        agents: { ...agents, implementerLocalModel: "local/model#high" },
        agentModels: {
          implementer: "impl/model#high",
          "implementer-local": "local/model#high",
        },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    const implement = seen.find((step) => step.id === "implement-card-1");
    assert.strictEqual(implement?.agent, "implementer-local");
    assert.strictEqual(implement?.model, "local/model#high");
    // Closing is always the stack implementer, never the local executor.
    assert.strictEqual(seen.find((step) => step.id === "close")?.model, "impl/model#high");
  });

  void it("records the executor model in the ledger", async () => {
    const dir = project();
    reviewCard(dir, 1, "exploratory");
    const seen: string[] = [];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") seen.push(input.step.model ?? "missing");
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        runModel: "run/model#high",
        agentModels: { implementer: "impl/model#high", verifier: "verify/model#high" },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    const entry = readSnapshot(dir).usage.find(
      (usage) => usage.role === "implementer" && usage.phase === "implementing",
    );
    assert.ok(entry);
    assert.strictEqual(entry.model, "impl/model#high");
    assert.deepStrictEqual(seen, ["impl/model#high"]);
  });

  void it("routes a card override to paid and local only without override", async () => {
    const localDir = project();
    reviewCard(localDir, 1, "mechanical");
    const localSeen: Array<{ id: string; agent: string }> = [];
    await runCardStack(
      options(
        localDir,
        new FakeExecutor((input) => {
          localSeen.push({ id: input.step.id, agent: input.step.agent });
          return ok(input, defaultText(input));
        }),
        {
          runModel: "run/model#high",
          agents: { ...agents, implementerLocalModel: "local/model#high" },
          agentModels: { implementer: "impl/model#high", "implementer-local": "local/model#high" },
        },
      ),
    );
    assert.strictEqual(
      localSeen.find((step) => step.id === "implement-card-1")?.agent,
      "implementer-local",
      "no override: the local implementer is selected",
    );

    const paidDir = project();
    reviewCard(paidDir, 1, "mechanical");
    const paidSeen: Array<{ id: string; agent: string }> = [];
    await runCardStack(
      options(
        paidDir,
        new FakeExecutor((input) => {
          paidSeen.push({ id: input.step.id, agent: input.step.agent });
          return ok(input, defaultText(input));
        }),
        {
          runModel: "run/model#high",
          agents: { ...agents, implementerLocalModel: "local/model#high" },
          agentModels: { implementer: "impl/model#high", "implementer-local": "local/model#high" },
          task: { ...options(paidDir, new FakeExecutor()).task, model: "card/model#high" },
        },
      ),
    );
    assert.strictEqual(
      paidSeen.find((step) => step.id === "implement-card-1")?.agent,
      "implementer",
      "card override: the paid implementer is selected",
    );
  });

  void it("uses the local implementer model when local can be selected", async () => {
    const dir = project();
    reviewCard(dir, 1, "mechanical");
    const seen: string[] = [];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") seen.push(input.step.model ?? "missing");
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        runModel: "run/model#high",
        agents: { ...agents, implementerLocalModel: "local/model#high" },
        agentModels: { implementer: "impl/model#high", "implementer-local": "local/model#high" },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(seen, ["local/model#high"]);
    const entry = readSnapshot(dir).usage.find(
      (usage) => usage.role === "implementer" && usage.phase === "implementing",
    );
    assert.ok(entry);
    assert.strictEqual(entry.model, "local/model#high");
  });
});

void describe("runCardStack reserve/complete usage", () => {
  void it("reserves a pending usage key before the session and completes it", async () => {
    const dir = project();
    init(dir);
    let atSession: { state: string; cost: unknown; costKnown: boolean; key: string } | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "discover") {
        const pending = readSnapshot(dir).usage[0];
        assert.ok(pending);
        atSession = {
          state: pending.state,
          cost: pending.cost,
          costKnown: pending.costKnown,
          key: pending.usageKey,
        };
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(atSession, {
      state: "pending",
      cost: undefined,
      costKnown: false,
      key: `${STACK_RUN}/${TASK_ID}/1`,
    });
    const entry = card.usage[0];
    assert.ok(entry);
    assert.strictEqual(entry.state, "complete");
    assert.strictEqual(entry.sessionId, "ses-discover");
    assert.strictEqual(entry.cost, 0.01);
    assert.strictEqual(entry.costKnown, true);
  });

  void it("leaves a pending entry when the executor dies before a session", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor(() => {
      throw new Error("executor died before a session");
    });

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "failed");
    assert.strictEqual(card.usage.length, 1);
    const pending = card.usage[0];
    assert.ok(pending);
    assert.strictEqual(pending.state, "pending");
    assert.strictEqual(pending.costKnown, false);
    assert.strictEqual(pending.sessionId, undefined);
    assert.ok(!("cost" in (pending as object)));
  });

  void it("does not reuse a pending key on retry", async () => {
    const dir = project();
    init(dir);
    let calls = 0;
    const executor = new FakeExecutor((input) => {
      calls += 1;
      if (calls === 1) throw new Error("first attempt has no session");
      return ok(input, defaultText(input));
    });
    const runOptions = options(dir, executor);

    const first = await runCardStack(runOptions);
    assert.strictEqual(first.status, "failed");
    assert.strictEqual(readSnapshot(dir).usage[0]?.usageKey, `${STACK_RUN}/${TASK_ID}/1`);

    const second = await runCardStack(runOptions);
    const card = readSnapshot(dir);

    assert.strictEqual(second.status, "succeeded");
    assert.strictEqual(card.usage[0]?.usageKey, `${STACK_RUN}/${TASK_ID}/1`);
    assert.strictEqual(card.usage[0]?.state, "pending");
    assert.strictEqual(card.usage[1]?.usageKey, `${STACK_RUN}/${TASK_ID}/2`);
    assert.strictEqual(card.usage[1]?.state, "complete");
    assert.strictEqual(
      card.usage.filter((entry) => entry.usageKey === `${STACK_RUN}/${TASK_ID}/1`).length,
      1,
      "the retry never reuses the pending key",
    );
  });

  void it("keeps cancelled status while completing an in-flight session", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "discover") {
        const current = readCard(dir, STACK_RUN, TASK_ID);
        assert.ok(current);
        writeCard(dir, { ...current.card, status: "cancelled" }, {
          expectFileHash: current.fileHash,
        });
      }
      return ok(input, defaultText(input));
    });

    await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(card.status, "cancelled");
    assert.strictEqual(card.usage[0]?.state, "complete");
    assert.strictEqual(card.usage[0]?.sessionId, "ses-discover");
  });

  void it("covers all eight stack session call-sites", async () => {
    const dir = project();
    init(dir);
    let verifications = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "card-plan-card-1") return ok(input, revisedPlanText());
      if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
      if (input.step.id === "verify-card-1") {
        verifications += 1;
        return ok(
          input,
          verifications === 1 ? verdictText("changes_requested") : verdictText("pass"),
        );
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded");
    for (const stepId of [
      "discover",
      "plan",
      "plan-review",
      "implement-card-1",
      "verify-card-1",
      "card-plan-card-1",
      "card-plan-review-card-1",
      "close",
    ]) {
      assert.ok(executor.calls.includes(stepId), `missing session ${stepId}`);
    }
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/v2/card-stack.ts"),
      "utf-8",
    );
    assert.strictEqual(
      source.match(/await sessionWithUsage\(/g)?.length,
      8,
      "every stack session goes through sessionWithUsage",
    );
  });

  void it("calls the pre-session gate before reserve and executor.run", async () => {
    const dir = project();
    init(dir);
    const events: string[] = [];
    let pendingAtGate: number | undefined;
    let pendingAtSession: number | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "discover") {
        events.push("executor");
        pendingAtSession = readSnapshot(dir).usage.length;
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        beforeSession: () => {
          if (events.length === 0) {
            events.push("gate");
            pendingAtGate = readSnapshot(dir).usage.length;
          }
          return { ok: true };
        },
      }),
    );

    assert.strictEqual(result.status, "succeeded");
    assert.deepStrictEqual(events.slice(0, 2), ["gate", "executor"]);
    assert.strictEqual(pendingAtGate, 0);
    assert.strictEqual(pendingAtSession, 1);
  });

  void it("leaves no pending when the gate denies a session", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor();
    const result = await runCardStack(
      options(dir, executor, {
        beforeSession: () => ({ ok: false, reason: "budget exhausted" }),
      }),
    );
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "failed");
    assert.match(result.error ?? "", /budget exhausted/);
    assert.strictEqual(card.usage.length, 0);
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("fails before the first executor.run when --max-cost has no beforeSession hook", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor();
    const result = await runCardStack(options(dir, executor, { maxCost: 0.5 }));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /invalid_input/);
    assert.strictEqual(readSnapshot(dir).usage.length, 0);
    assert.strictEqual(executor.calls.length, 0);
  });

  void it("does not append usage without a reservation", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor((input) => ok(input, defaultText(input)));

    await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    // Each complete entry keeps the key reserved before its session.
    for (const [index, entry] of card.usage.entries()) {
      assert.strictEqual(entry.usageKey, `${STACK_RUN}/${TASK_ID}/${index + 1}`);
      assert.strictEqual(entry.state, "complete");
    }
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/v2/card-checkpoint.ts"),
      "utf-8",
    );
    assert.ok(!source.includes("appendUsage("), "the append-only ledger API is gone");
  });
});

void describe("runCardStack card scope (C2)", () => {
  function gitProject(): string {
    const dir = project();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "scope-test@example.invalid"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Scope Test"], { cwd: dir });
    writeFile(path.join(dir, "README.md"), "# Example\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "baseline"], { cwd: dir });
    return dir;
  }

  function workFile(dir: string, name: string, text: string): void {
    writeFile(path.join(dir, name), text);
  }

  interface ScopeCardSpec {
    id: string;
    files?: string[];
    kind?: "mechanical" | "exploratory";
    what?: string;
  }

  function scopePlanObject(cards: ScopeCardSpec[]): Record<string, unknown> {
    return {
      goal: "Ship the example safely",
      cards: cards.map((card, index) => ({
        id: card.id,
        title: `Do ${card.id}`,
        why: "Part of the approved SPEC",
        what: card.what ?? "Implement the smallest safe change",
        how: ["Edit the target file"],
        dependsOn: index === 0 ? [] : [cards[index - 1].id],
        degradation: "Blocked without a safe change",
        checks: ["node --test"],
        rollback: "Revert the commit",
        kind: card.kind ?? "exploratory",
        ...(card.files !== undefined ? { files: card.files } : {}),
      })),
    };
  }

  function reviewScopeCard(dir: string, cards: ScopeCardSpec[]): void {
    approvedAwaiting(dir);
    const plan = validateStackPlan(scopePlanObject(cards));
    const markdown = renderStackPlanMarkdown(plan);
    writeFile(path.join(cardDir(dir), "PLAN.md"), markdown);
    writeFile(path.join(cardDir(dir), "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    setCard(dir, {
      phase: "plan_review",
      status: "running",
      plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: sha(markdown) },
    });
  }

  function implementCount(executor: FakeExecutor, id?: string): number {
    return executor.calls.filter((call) =>
      id !== undefined ? call === `implement-${id}` : call.startsWith("implement-"),
    ).length;
  }

  void it("card scope writes inside declared files pass", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") workFile(dir, "impl.txt", "done\n");
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(implementCount(executor, "card-1"), 1);
    assert.strictEqual(executor.calls.includes("verify-card-1"), true);
  });

  void it("card exploratory without files keeps previous behaviour", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1" }]);
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") workFile(dir, "anything.txt", "done\n");
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(executor.calls.includes("verify-card-1"), true);
  });

  void it("card scope keeps rogue file visible on retry", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
    let calls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        calls += 1;
        workFile(dir, "impl.txt", `v${calls}\n`);
        if (calls === 1) workFile(dir, "rogue.txt", "rogue\n");
        return ok(input, "Implemented.");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /outside card scope/);
    assert.strictEqual(calls, 2);
    assert.strictEqual(executor.calls.includes("verify-card-1"), false);
    assert.strictEqual(card.cardRework, 0);
    assert.strictEqual(card.gateAttempt, 2);
    assert.match(card.gateFeedback ?? "", /rogue\.txt/);
    const secondPrompt = executor.inputs.filter((i) => i.step.id === "implement-card-1")[1].step.task;
    assert.match(secondPrompt, /rogue\.txt/);
  });

  void it("escalated paid attempt sees local rogue file", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", kind: "mechanical", files: ["paid.txt"] }]);
    let paidCalls = 0;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        if (input.step.agent === "implementer-local") {
          workFile(dir, "rogue.txt", "rogue\n");
          return ok(input, blockText("needs-exploration"));
        }
        paidCalls += 1;
        workFile(dir, "paid.txt", `v${paidCalls}\n`);
        return ok(input, "Implemented.");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /outside card scope/);
    assert.strictEqual(paidCalls, 2);
    assert.strictEqual(executor.calls.includes("verify-card-1"), false);
    assert.strictEqual(readSnapshot(dir).cardRework, 0);
  });

  void it("card pending resume keeps baseline", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
    let pending: CardCheckpoint | undefined;
    const first = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        workFile(dir, "impl.txt", "v1\n");
        workFile(dir, "rogue.txt", "rogue\n");
        pending = readSnapshot(dir);
        return { ...ok(input, ""), status: "failed" as const, error: "provider failed" };
      }
      return ok(input, defaultText(input));
    });
    const failed = await runCardStack(options(dir, first));
    assert.strictEqual(failed.status, "failed");
    assert.ok(pending);
    assert.strictEqual(pending.gateAttempt, 1);
    assert.deepStrictEqual(pending.preCardBaseline, []);

    const second = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        workFile(dir, "impl.txt", "resumed\n");
        return ok(input, "Implemented.");
      }
      return ok(input, defaultText(input));
    });
    const resumed = await runCardStack(options(dir, second));

    assert.strictEqual(resumed.status, "blocked");
    assert.match(resumed.error ?? "", /outside card scope/);
    assert.strictEqual(implementCount(second, "card-1"), 1);
    assert.strictEqual(second.calls.includes("verify-card-1"), false);
    assert.deepStrictEqual(readSnapshot(dir).preCardBaseline, pending.preCardBaseline);
  });

  void it("legacy card without baseline skips scope check", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        workFile(dir, "impl.txt", "v1\n");
        workFile(dir, "rogue.txt", "rogue\n");
        return { ...ok(input, ""), status: "failed" as const, error: "provider failed" };
      }
      return ok(input, defaultText(input));
    });
    const failed = await runCardStack(options(dir, first));
    assert.strictEqual(failed.status, "failed");
    const afterFirst = readSnapshot(dir);
    assert.strictEqual(afterFirst.gateAttempt, 1);
    assert.strictEqual(afterFirst.cardImplementation, undefined);

    // The fixture removes only preCardBaseline; cardImplementation stays
    // absent because the loop-persist in the first run cleared it.
    const file = cardFile(dir, STACK_RUN, TASK_ID);
    const legacy = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    delete legacy["preCardBaseline"];
    fs.writeFileSync(file, `${JSON.stringify(legacy, null, 2)}\n`, "utf-8");

    let gateWarnings: string[] = [];
    const second = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        workFile(dir, "impl.txt", "v2\n");
        return ok(input, "Implemented.");
      }
      if (input.step.id === "verify-card-1") {
        const evidence = readSnapshot(dir)["cardImplementation"] as
          | { gate?: { warnings?: string[] } }
          | undefined;
        gateWarnings = evidence?.gate?.warnings ?? [];
      }
      return ok(input, defaultText(input));
    });
    const result = await runCardStack(options(dir, second));

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(second.calls.includes("verify-card-1"), true);
    assert.match(gateWarnings.join("\n"), /scope check skipped: no baseline \(legacy\)/);
  });

  void it("legacy escalated card without baseline does not resnapshot", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", kind: "mechanical", files: ["paid.txt"] }]);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        workFile(dir, "paid.txt", "v1\n");
        return { ...ok(input, ""), status: "failed" as const, error: "provider failed" };
      }
      return ok(input, defaultText(input));
    });
    const failed = await runCardStack(options(dir, first));
    assert.strictEqual(failed.status, "failed");
    assert.strictEqual(readSnapshot(dir).gateAttempt, 1);

    // Legacy checkpoint: remove only preCardBaseline (gateAttempt stays 1).
    const file = cardFile(dir, STACK_RUN, TASK_ID);
    const legacy = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    delete legacy["preCardBaseline"];
    fs.writeFileSync(file, `${JSON.stringify(legacy, null, 2)}\n`, "utf-8");

    let baselineAtPaid: unknown = "not-captured";
    let gateWarnings: string[] = [];
    const second = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        if (input.step.agent === "implementer-local") {
          workFile(dir, "rogue.txt", "rogue\n");
          return ok(input, blockText("needs-exploration"));
        }
        baselineAtPaid = readSnapshot(dir).preCardBaseline;
        workFile(dir, "paid.txt", "v2\n");
        return ok(input, "Implemented.");
      }
      if (input.step.id === "verify-card-1") {
        const evidence = readSnapshot(dir)["cardImplementation"] as
          | { gate?: { warnings?: string[] } }
          | undefined;
        gateWarnings = evidence?.gate?.warnings ?? [];
      }
      return ok(input, defaultText(input));
    });
    const result = await runCardStack(options(dir, second));

    // Escalation resets gateAttempt to 0: the paid entry must not resnapshot
    // the worktree (which now contains the local session's rogue.txt).
    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(baselineAtPaid, undefined);
    assert.match(gateWarnings.join("\n"), /scope check skipped: no baseline \(legacy\)/);
    assert.strictEqual(second.calls.includes("verify-card-1"), true);
  });

  void it("legacy verifier-rework card without baseline does not resnapshot", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
    const first = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        workFile(dir, "impl.txt", "v1\n");
        workFile(dir, "rogue.txt", "rogue\n");
        return { ...ok(input, ""), status: "failed" as const, error: "provider failed" };
      }
      return ok(input, defaultText(input));
    });
    const failed = await runCardStack(options(dir, first));
    assert.strictEqual(failed.status, "failed");
    assert.strictEqual(readSnapshot(dir).gateAttempt, 1);

    const file = cardFile(dir, STACK_RUN, TASK_ID);
    const legacy = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    delete legacy["preCardBaseline"];
    fs.writeFileSync(file, `${JSON.stringify(legacy, null, 2)}\n`, "utf-8");

    const changesRequested = JSON.stringify({
      verdict: "changes_requested",
      defect: "code",
      findings: [
        {
          severity: "major",
          file: "src/x.ts",
          problem: "regression",
          required_change: "fix it",
        },
      ],
      evidence: ["diff"],
    });
    let implementCalls = 0;
    let baselineAtRework: unknown = "not-captured";
    let cardReworkAtRework: number | undefined;
    let gateWarnings: string[] = [];
    let verifications = 0;
    const second = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        implementCalls += 1;
        if (implementCalls === 2) {
          baselineAtRework = readSnapshot(dir).preCardBaseline;
          cardReworkAtRework = readSnapshot(dir).cardRework;
        }
        workFile(dir, "impl.txt", `v${implementCalls + 1}\n`);
        return ok(input, "Implemented.");
      }
      if (input.step.id === "verify-card-1") {
        verifications += 1;
        if (verifications === 2) {
          const evidence = readSnapshot(dir)["cardImplementation"] as
            | { gate?: { warnings?: string[] } }
            | undefined;
          gateWarnings = evidence?.gate?.warnings ?? [];
        }
        return ok(input, verifications === 1 ? changesRequested : verdictText("pass"));
      }
      return ok(input, defaultText(input));
    });
    const result = await runCardStack(options(dir, second));

    // Verifier rework resets gateAttempt to 0 with cardRework=1: the rework
    // entry must not resnapshot the worktree (rogue.txt from before).
    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(implementCalls, 2);
    assert.strictEqual(verifications, 2);
    assert.strictEqual(baselineAtRework, undefined);
    assert.match(gateWarnings.join("\n"), /scope check skipped: no baseline \(legacy\)/);
    assert.strictEqual(cardReworkAtRework, 1);
  });

  void it("pre-dirty card file touched is a violation", async () => {
    // Untouched pre-dirty file: part of the baseline, no violation.
    {
      const dir = gitProject();
      workFile(dir, "dirty.txt", "before\n");
      reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
      const executor = new FakeExecutor((input) => {
        if (input.step.id === "implement-card-1") workFile(dir, "impl.txt", "done\n");
        return ok(input, defaultText(input));
      });
      const result = await runCardStack(options(dir, executor));
      assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    }
    // Touched pre-dirty file: hash changed since the baseline.
    {
      const dir = gitProject();
      workFile(dir, "dirty.txt", "before\n");
      reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
      let calls = 0;
      const executor = new FakeExecutor((input) => {
        if (input.step.id === "implement-card-1") {
          calls += 1;
          workFile(dir, "impl.txt", `v${calls}\n`);
          workFile(dir, "dirty.txt", "after\n");
          return ok(input, "Implemented.");
        }
        return ok(input, defaultText(input));
      });
      const result = await runCardStack(options(dir, executor));
      assert.strictEqual(result.status, "blocked");
      assert.match(result.error ?? "", /outside card scope/);
      assert.match(readSnapshot(dir).gateFeedback ?? "", /dirty\.txt/);
      assert.strictEqual(calls, 2);
      assert.strictEqual(executor.calls.includes("verify-card-1"), false);
    }
  });

  void it("card first baseline captured at plan pass", async () => {
    const dir = gitProject();
    workFile(dir, "dirty.txt", "before\n");
    reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
    let captured: string[] | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        captured = (readSnapshot(dir).preCardBaseline ?? []).map((entry) => entry.path);
        workFile(dir, "impl.txt", "done\n");
        return ok(input, "Implemented.");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.deepStrictEqual(captured, ["dirty.txt"]);
  });

  void it("card next card resnapshots baseline", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [
      { id: "card-1", files: ["one.txt"] },
      { id: "card-2", files: ["two.txt"] },
    ]);
    let capturedAtSecond: string[] | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        workFile(dir, "one.txt", "one\n");
        return ok(input, "Implemented.");
      }
      if (input.step.id === "implement-card-2") {
        capturedAtSecond = (readSnapshot(dir).preCardBaseline ?? []).map((entry) => entry.path);
        workFile(dir, "two.txt", "two\n");
        return ok(input, "Implemented.");
      }
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.deepStrictEqual(capturedAtSecond, ["one.txt"]);
    assert.strictEqual(implementCount(executor, "card-1"), 1);
    assert.strictEqual(implementCount(executor, "card-2"), 1);
  });

  void it("card replanning does not launder rogue", async () => {
    const dir = gitProject();
    reviewScopeCard(dir, [{ id: "card-1", files: ["impl.txt"] }]);
    let implementCalls = 0;
    let baselinePathsAtSecond: string[] | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        implementCalls += 1;
        workFile(dir, "impl.txt", `v${implementCalls}\n`);
        if (implementCalls === 1) {
          workFile(dir, "rogue.txt", "rogue\n");
          return ok(input, blockText("plan"));
        }
        if (implementCalls === 2) {
          baselinePathsAtSecond = (readSnapshot(dir).preCardBaseline ?? []).map(
            (entry) => entry.path,
          );
        }
        return ok(input, "Implemented.");
      }
      if (input.step.id === "card-plan-card-1") {
        return ok(
          input,
          JSON.stringify(
            scopePlanObject([
              { id: "card-1", files: ["impl.txt"], what: "Implement using only the standard library" },
            ]),
          ),
        );
      }
      if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /outside card scope/);
    assert.strictEqual(implementCalls, 3);
    assert.strictEqual(executor.calls.filter((id) => id === "card-plan-card-1").length, 1);
    assert.strictEqual(executor.calls.includes("verify-card-1"), false);
    assert.deepStrictEqual(baselinePathsAtSecond, []);
    assert.strictEqual(readSnapshot(dir).cardRework, 0);
  });
});

void describe("runCardStack card preflight (C3)", () => {
  function writeTool(dir: string, body: string): string {
    const file = path.join(dir, "bin", "tool");
    writeFile(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
    return file;
  }

  function paidOpts(
    dir: string,
    executor: Executor,
    overrides: Partial<CardStackOptions> = {},
  ): CardStackOptions {
    return options(dir, executor, {
      ...overrides,
      task: { ...options(dir, executor).task, model: "test/model#high" },
    });
  }

  void it("card preflight blocks paid session before loop persist", async () => {
    const dir = project();
    reviewCard(dir, 1);
    let atReplan: CardCheckpoint | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "card-plan-card-1") {
        atReplan = readSnapshot(dir);
        return ok(input, revisedPlanText());
      }
      if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      paidOpts(dir, executor, {
        checks: [{ name: "missing-check", command: "deus-no-such-binary-xyz --run" }],
        baseline: false,
      }),
    );

    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /card plan rework limit reached/);
    assert.match(result.error ?? "", /deus-no-such-binary-xyz/);
    assert.match(result.error ?? "", /missing-check/);
    assert.strictEqual(executor.calls.some((id) => id.startsWith("implement-")), false);
    assert.ok(atReplan);
    assert.strictEqual(atReplan.phase, "planning");
    assert.strictEqual(atReplan.cardReplan, true);
    assert.strictEqual(atReplan.cardPlanRework, 1);
    assert.strictEqual(atReplan.gateAttempt, 0);
    assert.strictEqual(atReplan.cardImplementation, undefined);
    assert.match(atReplan.reworkFeedback ?? "", /deus-no-such-binary-xyz/);
    assert.strictEqual(
      atReplan.usage.filter((entry) => entry.phase === "implementing").length,
      0,
    );
  });

  void it("card preflight allows the paid session when every gate executable is present", async () => {
    const dir = project();
    reviewCard(dir, 1);
    writeTool(dir, "exit 0");
    const executor = new FakeExecutor();

    const result = await runCardStack(
      paidOpts(dir, executor, {
        checks: [{ name: "tool-check", command: "./bin/tool" }],
        baseline: false,
      }),
    );

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(executor.calls.includes("implement-card-1"), true);
  });

  void it("card preflight skips a command confirmed by a green gate in this run", async () => {
    const dir = project();
    reviewCard(dir, 2);
    const tool = writeTool(dir, "exit 0");
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "verify-card-1") fs.rmSync(tool, { force: true });
      return ok(input, defaultText(input));
    });

    await runCardStack(
      paidOpts(dir, executor, {
        checks: [{ name: "tool-check", command: "./bin/tool" }],
        baseline: false,
      }),
    );

    assert.ok(executor.calls.includes("implement-card-2"), "second card session must launch");
    assert.strictEqual(executor.calls.includes("card-plan-card-2"), false);
  });

  void it("card preflight is skipped for a local mechanical session", async () => {
    const dir = project();
    reviewCard(dir, 1, "mechanical");
    const seen: string[] = [];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") seen.push(input.step.agent);
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        checks: [{ name: "missing-check", command: "deus-no-such-binary-xyz --run" }],
        baseline: false,
      }),
    );

    assert.ok(seen.includes("implementer-local"), "local session must launch without preflight");
    assert.strictEqual(executor.calls.some((id) => id.startsWith("card-plan-")), false);
    assert.strictEqual(result.status, "blocked");
  });

  void it("card preflight applies to an escalated mechanical paid attempt (R7)", async () => {
    const dir = project();
    reviewCard(dir, 1, "mechanical");
    const paidAgents: string[] = [];
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        if (input.step.agent === "implementer") paidAgents.push(input.step.agent);
        return ok(input, blockText("needs-exploration"));
      }
      if (input.step.id === "card-plan-card-1") return ok(input, revisedPlanText());
      if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      options(dir, executor, {
        checks: [{ name: "missing-check", command: "deus-no-such-binary-xyz --run" }],
        baseline: false,
      }),
    );

    assert.deepStrictEqual(paidAgents, []);
    assert.strictEqual(executor.calls.includes("card-plan-card-1"), true);
    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /deus-no-such-binary-xyz/);
  });

  void it("card preflight does not block the close session (R8)", async () => {
    const dir = project();
    reviewCard(dir, 1);
    const tool = writeTool(dir, "exit 0");
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "verify-card-1") fs.rmSync(tool, { force: true });
      return ok(input, defaultText(input));
    });

    await runCardStack(
      paidOpts(dir, executor, {
        checks: [{ name: "tool-check", command: "./bin/tool" }],
        baseline: false,
      }),
    );

    assert.ok(executor.calls.includes("close"), "close must launch despite the missing executable");
    assert.strictEqual(executor.calls.some((id) => id.startsWith("card-plan-")), false);
  });

  void it("card preflight ignores card.checks text", async () => {
    const dir = project();
    approvedAwaiting(dir);
    const planObject = JSON.parse(planText(1)) as { cards: Array<Record<string, unknown>> };
    planObject.cards[0].checks = ["deus-no-such-binary-xyz --check"];
    const plan = validateStackPlan(planObject);
    const markdown = renderStackPlanMarkdown(plan);
    writeFile(path.join(cardDir(dir), "PLAN.md"), markdown);
    writeFile(path.join(cardDir(dir), "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    setCard(dir, {
      phase: "plan_review",
      status: "running",
      plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: sha(markdown) },
    });
    const executor = new FakeExecutor();

    const result = await runCardStack(
      paidOpts(dir, executor, {
        checks: [{ name: "ok", command: "node -e \"process.exit(0)\"" }],
        baseline: false,
      }),
    );

    assert.strictEqual(result.status, "succeeded", result.error ?? "unexpected status");
    assert.strictEqual(executor.calls.includes("implement-card-1"), true);
  });

  void it("card preflight repeats on gate retry", async () => {
    const dir = project();
    reviewCard(dir, 1);
    const tool = writeTool(dir, "exit 1");
    let atReplan: CardCheckpoint | undefined;
    const executor = new FakeExecutor((input) => {
      if (input.step.id === "implement-card-1") {
        fs.rmSync(tool, { force: true });
        return ok(input, "Implemented.");
      }
      if (input.step.id === "card-plan-card-1") {
        atReplan = readSnapshot(dir);
        return ok(input, revisedPlanText());
      }
      if (input.step.id === "card-plan-review-card-1") return ok(input, verdictText("pass"));
      return ok(input, defaultText(input));
    });

    const result = await runCardStack(
      paidOpts(dir, executor, {
        checks: [{ name: "tool-check", command: "./bin/tool" }],
        baseline: false,
      }),
    );

    assert.strictEqual(
      executor.calls.filter((id) => id === "implement-card-1").length,
      1,
    );
    assert.strictEqual(result.status, "blocked");
    assert.match(result.error ?? "", /card plan rework limit reached/);
    assert.match(result.error ?? "", /\.\/bin\/tool/);
    assert.ok(atReplan);
    assert.strictEqual(atReplan.phase, "planning");
    assert.strictEqual(atReplan.gateAttempt, 1);
    assert.match(atReplan.reworkFeedback ?? "", /\.\/bin\/tool/);
    assert.ok(
      atReplan.usage
        .filter((entry) => entry.phase === "implementing")
        .every((entry) => entry.state === "complete"),
      "no pending implementing usage at the preflight refusal checkpoint",
    );
  });
});
