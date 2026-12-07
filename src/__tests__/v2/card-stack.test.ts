import assert from "node:assert";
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
} from "../../v2/card-checkpoint.ts";
import { runCardStack, type CardStackOptions, type CardStackResult } from "../../v2/card-stack.ts";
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
    timeoutMs: 5_000,
    ...overrides,
  };
}

function draft(spec = "# SPEC: example\n\nBuild the example safely.", questions: string[] = []): string {
  return JSON.stringify({ spec_markdown: spec, questions });
}

function planText(cards = 1): string {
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
      kind: "mechanical",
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

/** Phase-aware default: discover draft, planner plan, reviewer verdict. */
function defaultText(input: ExecutorInput): string {
  if (input.step.id === "plan") return planText();
  if (input.step.id === "plan-review") return verdictText();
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
    ...(options.costKnown === false ? { costKnown: false } : { cost: options.cost ?? 0.01 }),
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

function writePlan(dir: string, cards = 1): { plan: unknown; markdown: string; hash: string } {
  const plan = validateStackPlan(JSON.parse(planText(cards)));
  const markdown = renderStackPlanMarkdown(plan);
  writeFile(path.join(cardDir(dir), "PLAN.md"), markdown);
  writeFile(path.join(cardDir(dir), "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  return { plan, markdown, hash: sha(markdown) };
}

function reviewCard(dir: string, cards = 1): { markdown: string; hash: string } {
  approvedAwaiting(dir);
  const files = writePlan(dir, cards);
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

  void it("refuses maxCost before reading or calling the executor", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor();
    const result = await runCardStack(options(dir, executor, { maxCost: 0.5 }));
    assert.strictEqual(result.status, "failed");
    assert.strictEqual(result.error, "cost_not_ready");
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

    assert.strictEqual(executor.calls.length, 3);
    assert.deepStrictEqual(seen?.phase, "discover");
    assert.deepStrictEqual(seen?.status, "running");
    assert.match(executor.inputs[0].prompt, /Build the feature/);
    assert.match(executor.inputs[0].prompt, /Ship the smallest safe change/);
    assert.match(executor.inputs[0].prompt, /# SPEC/);
    assert.strictEqual(result.status, "plan_accepted");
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

    assert.strictEqual(result.status, "plan_accepted");
    // Auto-approval continues into planning/review in the same run (SPEC S2).
    assert.strictEqual(card.phase, "implementing");
    assert.strictEqual(card.status, "blocked");
    assert.strictEqual(card.approval?.mode, "auto");
    assert.strictEqual(card.spec?.hash, card.approval?.hash);
    assert.deepStrictEqual(card.questions, []);
    assert.deepStrictEqual(
      card.usage.map((entry) => [entry.role, entry.phase, entry.usageKey]),
      [
        ["architect", "discover", `${STACK_RUN}/${TASK_ID}/1`],
        ["planner", "planning", `${STACK_RUN}/${TASK_ID}/2`],
        ["reviewer", "plan_review", `${STACK_RUN}/${TASK_ID}/3`],
      ],
    );
    for (const entry of card.usage) {
      assert.strictEqual(entry.state, "complete");
      assert.strictEqual(entry.costKnown, true);
      assert.strictEqual(entry.cost, 0.01);
    }
    assert.ok(fs.existsSync(path.join(cardDir(dir), "discover-attempt-1.md")));
    assert.ok(fs.existsSync(path.join(cardDir(dir), "SPEC.md")));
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

    assert.strictEqual(result.status, "plan_accepted");
    assert.deepStrictEqual(executor.calls, ["plan", "plan-review"]);
    assert.strictEqual(card.phase, "implementing");
    assert.strictEqual(card.status, "blocked");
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

    assert.strictEqual(result.status, "plan_accepted");
    assert.deepStrictEqual(executor.calls, ["plan", "plan-review"]);
    assert.strictEqual(readSnapshot(dir).phase, "implementing");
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
    assert.strictEqual(result.status, "plan_accepted");
    assert.deepStrictEqual(executor.calls, ["discover", "plan", "plan-review"]);
  });

  void it("normalizes an interrupted planning card and resumes planning", async () => {
    const dir = project();
    approvedAwaiting(dir);
    setCard(dir, { phase: "planning", status: "interrupted" });
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "plan_accepted");
    assert.strictEqual(card.phase, "implementing");
    assert.strictEqual(card.status, "blocked");
    assert.deepStrictEqual(executor.calls, ["plan", "plan-review"]);
  });

  void it("normalizes approval in awaiting_spec into planning and review", async () => {
    const dir = project();
    approvedAwaiting(dir);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(result.status, "plan_accepted");
    assert.strictEqual(card.phase, "implementing");
    assert.strictEqual(card.status, "blocked");
    assert.deepStrictEqual(executor.calls, ["plan", "plan-review"]);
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

  void it("returns plan_accepted for implementing/running and marks it blocked", async () => {
    const dir = project();
    const spec = "# SPEC: implementing\n";
    const specHash = sha(spec);
    writeFile(path.join(cardDir(dir), "SPEC.md"), spec);
    writeRawCard(
      dir,
      baseCard({
        phase: "implementing",
        status: "running",
        spec: { path: "SPEC.md", hash: specHash },
        approval: { hash: specHash, approvedAt: new Date(0).toISOString(), mode: "auto" },
        plan: { path: "PLAN.md", planJsonPath: "plan.json", hash: sha("plan") },
      }),
    );
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));

    assert.strictEqual(result.status, "plan_accepted");
    assert.strictEqual(readSnapshot(dir).status, "blocked");
    assert.strictEqual(executor.calls.length, 0);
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

void describe("runCardStack planning", () => {
  void it("accepts a 1..8 card plan and writes deterministic PLAN files", async () => {
    const dir = project();
    planningCard(dir);
    const executor = new FakeExecutor();

    const result = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);
    const markdown = fs.readFileSync(path.join(cardDir(dir), "PLAN.md"), "utf-8");
    const json = fs.readFileSync(path.join(cardDir(dir), "plan.json"), "utf-8");

    assert.strictEqual(result.status, "plan_accepted");
    assert.strictEqual(card.phase, "implementing");
    assert.strictEqual(card.status, "blocked");
    assert.strictEqual(card.planRework, 0);
    assert.strictEqual(card.planLimitRework, false);
    assert.strictEqual(card.plan?.hash, sha(markdown));
    assert.strictEqual(markdown, renderStackPlanMarkdown(validateStackPlan(JSON.parse(json))));
    assert.deepStrictEqual(executor.calls, ["plan", "plan-review"]);
    assert.deepStrictEqual(
      card.usage.map((entry) => [entry.role, entry.phase, entry.attempt]),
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

    assert.strictEqual(result.status, "plan_accepted");
    assert.strictEqual(card.phase, "implementing");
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

    assert.strictEqual(result.status, "plan_accepted");
    assert.deepStrictEqual(executor.calls, ["plan-review"]);
    assert.strictEqual(card.plan?.hash, files.hash);
    assert.strictEqual(card.phase, "implementing");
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

    assert.strictEqual(second.status, "plan_accepted");
    assert.deepStrictEqual(executor.calls, ["plan", "plan-review"]);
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

    assert.strictEqual(result.status, "plan_accepted");
    assert.strictEqual(card.phase, "implementing");
    assert.strictEqual(card.status, "blocked");
    assert.strictEqual(card.planRework, 1);
    assert.strictEqual(card.planLimitRework, false);
    assert.strictEqual(card.planFeedback, undefined);
    assert.deepStrictEqual(executor.calls, ["plan", "plan-review", "plan", "plan-review"]);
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

  void it("accepts one card write to implementing/blocked and stays terminal on rerun", async () => {
    const dir = project();
    reviewCard(dir);
    const executor = new FakeExecutor();

    const first = await runCardStack(options(dir, executor));
    const card = readSnapshot(dir);

    assert.strictEqual(first.status, "plan_accepted");
    assert.strictEqual(card.phase, "implementing");
    assert.strictEqual(card.status, "blocked");

    const second = await runCardStack(options(dir, executor));
    assert.strictEqual(second.status, "plan_accepted");
    assert.strictEqual(executor.calls.length, 1);
    assert.strictEqual(readSnapshot(dir).phase, "implementing");

    setCard(dir, { status: "running" });
    const third = await runCardStack(options(dir, executor));
    assert.strictEqual(third.status, "plan_accepted");
    assert.strictEqual(readSnapshot(dir).status, "blocked");
    assert.strictEqual(executor.calls.length, 1);
  });
});

void describe("CardStackResult shape", () => {
  void it("always returns a status and the last readable card", async () => {
    const dir = project();
    init(dir);
    const executor = new FakeExecutor();
    const result: CardStackResult = await runCardStack(options(dir, executor));
    assert.strictEqual(result.status, "plan_accepted");
    assert.strictEqual(result.card?.phase, "implementing");
    assert.strictEqual(result.card?.status, "blocked");
  });
});
