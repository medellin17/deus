import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  ReviewRoundError,
  freeze,
  sha256,
  type LaneResult,
} from "../../v2/review-round.ts";
import { DEFAULT_LANES, packet, type PinnedPacket } from "../../v2/review-round-packet.ts";
import { fanInLaneFindings } from "../../v2/review-round-closure.ts";
import { cardFile, initCard } from "../../v2/card-checkpoint.ts";
import { loadRunState } from "../../v2/pipeline.ts";
import type { StackAgents } from "../../v2/roles.ts";
import type { StackPlanCard } from "../../v2/stack-plan.ts";
import { runStack, type RunStackOptions } from "../../v2/stack.ts";
import type { Executor, ExecutorInput, StepExecution } from "../../v2/types.ts";

/**
 * C7 — integration of the review round with the V2 runner (SPEC «Интеграция
 * с V2 runner»): `run.json` carries the round binding, resume refuses a
 * changed packet before any step, fan-out A hands the same `packetSha256` to
 * every node, lane results stay separate files summarized by the reused
 * `fanInLaneFindings`, and `card.json` is never touched (single writer
 * `card-checkpoint.ts`).
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-review-integration-"));
  tempDirs.push(dir);
  return dir;
}

function gitRepo(): string {
  const dir = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "review-integration-test@example.invalid"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Review Integration Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".deus/\n", "utf-8");
  fs.writeFileSync(path.join(dir, "README.md"), "# Example\n", "utf-8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: dir });
  return dir;
}

const agents: StackAgents = {
  architect: "architect",
  planner: "planner",
  reviewer: "reviewer",
  implementer: "implementer",
  verifier: "verifier",
};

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

const RUN_ID = "run-c7test";
const PACKET_TEXT = "# Packet\n\nPlain review packet for integration tests.\n";

/** freeze + packet for a git round; returns the task dir and the pinned packet hash. */
function pinnedRound(repo: string): { taskDir: string; packetSha256: string } {
  const taskDir = path.join(repo, "task");
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Example changed\n", "utf-8");
  freeze({ taskDir, round: 1, target: repo });
  const source = path.join(taskDir, "packet-source.md");
  fs.writeFileSync(source, PACKET_TEXT, "utf-8");
  packet({ taskDir, round: 1, file: source });
  return { taskDir, packetSha256: sha256(fs.readFileSync(path.join(taskDir, "review-r1", "packet.md"))) };
}

function readPacketJson(taskDir: string): PinnedPacket {
  return JSON.parse(
    fs.readFileSync(path.join(taskDir, "review-r1", "packet.json"), "utf-8"),
  ) as PinnedPacket;
}

/** Awaits an async refusal and returns the `ReviewRoundError` it rejected with. */
async function captureRejection(run: () => Promise<unknown>): Promise<ReviewRoundError> {
  let thrown: unknown;
  try {
    await run();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof ReviewRoundError, `expected ReviewRoundError, got ${String(thrown)}`);
  return thrown;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("review-round runner integration", () => {
  it("writes the binding into run.json and reads it back; unbound runs carry no field", async () => {
    const repo = gitRepo();
    const { taskDir, packetSha256 } = pinnedRound(repo);

    const executor = new FakeExecutor((input) => ok(input, draft("# SPEC\n\nShip it.")));
    const options = baseOptions(executor, {
      projectDir: repo,
      workDir: repo,
      runId: RUN_ID,
      reviewRound: { taskDir, round: 1 },
    });
    const result = await runStack(options);

    assert.equal(result.state.status, "waiting");
    const persisted = loadRunState(repo, RUN_ID);
    assert.deepEqual(persisted.reviewRound, {
      taskDir,
      round: 1,
      packetSha256,
      status: "bound",
    });
    // The binding survives every later persist of the same run.
    assert.equal(result.state.reviewRound?.packetSha256, packetSha256);

    // Backward compatibility: a run without the binding carries no field.
    const plainExecutor = new FakeExecutor((input) => ok(input, draft()));
    const plain = baseOptions(plainExecutor, { runId: "run-c7plain" });
    await runStack(plain);
    assert.equal(loadRunState(plain.projectDir, "run-c7plain").reviewRound, undefined);
  });

  it("binds a review round to an existing run on resume", async () => {
    const repo = gitRepo();
    const { taskDir, packetSha256 } = pinnedRound(repo);

    // Run 1 carries no binding.
    const first = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(first, { projectDir: repo, workDir: repo, runId: RUN_ID });
    await runStack(options);
    assert.equal(loadRunState(repo, RUN_ID).reviewRound, undefined);

    // Resume with the binding input: the pin is written before the phase logic.
    const second = new FakeExecutor((input) => ok(input, draft("# changed")));
    const bound = await runStack({
      ...options,
      executor: second,
      resume: loadRunState(repo, RUN_ID),
      reviewRound: { taskDir, round: 1 },
    });

    assert.deepEqual(bound.state.reviewRound, {
      taskDir,
      round: 1,
      packetSha256,
      status: "bound",
    });
    assert.equal(loadRunState(repo, RUN_ID).reviewRound?.packetSha256, packetSha256);
  });

  it("refuses resume when the packet changed, before any step", async () => {
    const repo = gitRepo();
    const { taskDir } = pinnedRound(repo);

    const first = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(first, {
      projectDir: repo,
      workDir: repo,
      runId: RUN_ID,
      reviewRound: { taskDir, round: 1 },
    });
    await runStack(options);

    fs.appendFileSync(path.join(taskDir, "review-r1", "packet.md"), "tampered\n", "utf-8");

    const second = new FakeExecutor((input) => ok(input, draft("# changed")));
    const err = await captureRejection(() =>
      runStack({ ...options, executor: second, resume: loadRunState(repo, RUN_ID), approveSpec: true }),
    );
    assert.equal(err.reason, "review_round_packet_changed");
    assert.deepEqual(second.calls, []);
  });

  it("resumes when the packet is unchanged and keeps the binding", async () => {
    const repo = gitRepo();
    const { taskDir, packetSha256 } = pinnedRound(repo);

    const first = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(first, {
      projectDir: repo,
      workDir: repo,
      runId: RUN_ID,
      reviewRound: { taskDir, round: 1 },
    });
    await runStack(options);

    const second = new FakeExecutor((input) => {
      if (input.step.id === "plan") return ok(input, stackPlan());
      if (input.step.id === "plan-review") return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft());
    });
    const resumed = await runStack({
      ...options,
      executor: second,
      resume: loadRunState(repo, RUN_ID),
      approveSpec: true,
    });

    assert.ok(second.calls.includes("plan"), `expected steps to start, got ${second.calls}`);
    assert.deepEqual(resumed.state.reviewRound, {
      taskDir,
      round: 1,
      packetSha256,
      status: "bound",
    });
  });

  it("refuses a resume that rebinds to another task dir or round", async () => {
    const repo = gitRepo();
    const { taskDir } = pinnedRound(repo);

    const first = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(first, {
      projectDir: repo,
      workDir: repo,
      runId: RUN_ID,
      reviewRound: { taskDir, round: 1 },
    });
    await runStack(options);

    const second = new FakeExecutor((input) => ok(input, draft()));
    const err = await captureRejection(() =>
      runStack({
        ...options,
        executor: second,
        resume: loadRunState(repo, RUN_ID),
        reviewRound: { taskDir: path.join(repo, "other"), round: 2 },
      }),
    );
    assert.equal(err.reason, "review_round_rebind");
    assert.deepEqual(second.calls, []);
  });

  it("hands fan-out A every node the same packetSha256 and keeps lane slots separate", async () => {
    const dir = gitRepo();
    const { taskDir, packetSha256 } = pinnedRound(dir);

    const discoverExecutor = new FakeExecutor((input) => ok(input, draft("# approved spec")));
    const options = baseOptions(discoverExecutor, {
      projectDir: dir,
      workDir: dir,
      runId: RUN_ID,
      reviewRound: { taskDir, round: 1 },
      fanout: {
        review: { n: 3, partition: "area", seed: 0 },
        verify: { n: 1, partition: "angle", seed: 0, angles: ["spec"] },
      },
    });
    await runStack(options);

    const executor = new FakeExecutor((input) => {
      if (input.step.id === "plan") {
        return ok(input, stackPlan("Fan-out goal", [planCard("alpha"), planCard("beta"), planCard("gamma")]));
      }
      if (input.step.id.startsWith("plan-review-g")) return ok(input, review("pass"));
      if (input.step.agent === agents.implementer) return stopImplementation(input);
      return ok(input, draft());
    });
    const resumed = await runStack({
      ...options,
      executor,
      resume: loadRunState(dir, RUN_ID),
      approveSpec: true,
    });

    const nodes = executor.inputs.filter((input) => input.step.id.includes("-node-"));
    assert.equal(nodes.length, 3);
    const hashes = new Set<string>();
    for (const input of nodes) {
      const match = /packetSha256: ([a-f0-9]{64})/.exec(input.prompt);
      assert.ok(match !== null, `node ${input.step.id} prompt lacks the packet hash`);
      hashes.add(match[1]);
    }
    // One packet for the whole wave: every node carries the same pinned hash.
    assert.deepEqual([...hashes], [packetSha256]);
    // Lane results stay separate: one slot per node, none merged.
    assert.equal(new Set(nodes.map((input) => input.step.id)).size, 3);
    const nodeSlots = resumed.state.steps.filter((step) => step.stepId.includes("-node-"));
    assert.equal(nodeSlots.length, 3);
    assert.equal(new Set(nodeSlots.map((step) => step.stepId)).size, 3);
  });

  it("leaves card.json untouched (single writer is card-checkpoint.ts)", async () => {
    const repo = gitRepo();
    const { taskDir } = pinnedRound(repo);
    initCard(repo, { taskId: "bt-c7", stackRun: RUN_ID, flow: "stack", attempt: 1 });
    const cardPath = cardFile(repo, RUN_ID, "bt-c7");
    const before = fs.readFileSync(cardPath, "utf-8");

    const executor = new FakeExecutor((input) => ok(input, draft()));
    const options = baseOptions(executor, {
      projectDir: repo,
      workDir: repo,
      runId: RUN_ID,
      reviewRound: { taskDir, round: 1 },
    });
    await runStack(options);

    assert.equal(fs.readFileSync(cardPath, "utf-8"), before);
  });

  it("loadRunState refuses a malformed binding", () => {
    const repo = gitRepo();
    const dir = path.join(repo, ".deus", "runs", "run-bad");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "run.json"),
      JSON.stringify({
        version: 1,
        runId: "run-bad",
        pipeline: "stack",
        workDir: repo,
        reviewRound: 5,
        steps: [],
      }),
    );
    assert.throws(() => loadRunState(repo, "run-bad"), /reviewRound must be an object/);
  });

  it("keeps lane results in separate files and summarizes them with the reused fan-in", () => {
    const repo = gitRepo();
    const { taskDir } = pinnedRound(repo);
    const reviewDir = path.join(taskDir, "review-r1");
    const pinned = readPacketJson(taskDir);

    const lane1: LaneResult = {
      lane: DEFAULT_LANES[0],
      packetSha256: pinned.packetSha256,
      revisionSha256: pinned.revisionSha256,
      status: "changes_requested",
      findings: [{ severity: "minor", file: "a.ts", line: 10, problem: "same" }],
      evidence: ["e1"],
      residual_risks: [],
    };
    const lane2: LaneResult = {
      ...lane1,
      lane: DEFAULT_LANES[1],
      findings: [{ severity: "critical", file: "a.ts", line: 10, problem: "same" }],
      evidence: ["e2"],
    };
    fs.writeFileSync(path.join(reviewDir, `${DEFAULT_LANES[0]}.json`), JSON.stringify(lane1));
    fs.writeFileSync(path.join(reviewDir, `${DEFAULT_LANES[1]}.json`), JSON.stringify(lane2));

    // Lane results remain separate files; the summary is the reused pure fan-in
    // (invariants/fanout.md:19), never a duplicated dedupe.
    const readBack = DEFAULT_LANES.map((lane) =>
      JSON.parse(fs.readFileSync(path.join(reviewDir, `${lane}.json`), "utf-8")) as LaneResult,
    );
    assert.equal(readBack.length, 2);
    const findings = fanInLaneFindings(readBack);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, "critical");
    assert.equal(readBack[0].findings.length, 1);
    assert.equal(readBack[1].findings.length, 1);
  });
});