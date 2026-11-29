import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import type { OpenCodeClient } from "../../v2/client.ts";
import {
  DEFAULT_SWARM_LIMITS,
  parseSwarmMessage,
  parseSwarmReport,
  resolveSwarmLimits,
  runSwarm,
  SwarmError,
  swarmExitCode,
  type SwarmOptions,
} from "../../v2/swarm.ts";
import type { Executor, ExecutorInput, StepExecution } from "../../v2/types.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-swarm-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeRepo(): string {
  const dir = tempDir();
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "deus-test");
  git(dir, "config", "user.email", "deus@example.com");
  fs.writeFileSync(path.join(dir, "readme.md"), "base\n", "utf-8");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

interface FakeReply {
  text: string;
  status?: "succeeded" | "failed";
  error?: string;
  cost?: number;
  costKnown?: boolean;
  after?: () => void;
}

function fakeExecutor(
  script: (input: ExecutorInput, call: number) => FakeReply,
): { executor: Executor; calls: ExecutorInput[]; timeouts: number[] } {
  const calls: ExecutorInput[] = [];
  const timeouts: number[] = [];
  return {
    calls,
    timeouts,
    executor: {
      async run(input: ExecutorInput): Promise<StepExecution> {
        calls.push(input);
        timeouts.push(input.timeoutMs);
        const reply = script(input, calls.length - 1);
        reply.after?.();
        const now = new Date().toISOString();
        return {
          stepId: input.step.id,
          agent: input.step.agent,
          model: "fake/model",
          sessionID: `ses-swarm-${calls.length}`,
          status: reply.status ?? "succeeded",
          text: reply.text,
          transcript: reply.text,
          error: reply.error,
          cost: reply.cost ?? 0.0005,
          costKnown: reply.costKnown ?? true,
          costEstimated: false,
          startedAt: now,
          endedAt: now,
          durationMs: 1,
          permissionDecisions: [],
        };
      },
    },
  };
}

function finalReply(summary = "done"): string {
  return JSON.stringify({
    action: "final",
    report: { summary, findings: [], evidence: [], openQuestions: [] },
  });
}

function continueReply(report = "more"): string {
  return JSON.stringify({ action: "continue", report, evidence: [] });
}

function handoffReply(to: string, report = "next"): string {
  return JSON.stringify({ action: "handoff", to, report, evidence: [] });
}

function swarmOptions(
  repo: string,
  executor: Executor,
  overrides: Partial<SwarmOptions> = {},
): SwarmOptions {
  return {
    projectDir: repo,
    runId: "run-swarmtest",
    task: "investigate the readme",
    entryAgent: "build",
    agents: ["build"],
    model: "opencode-go/hy4-flash-free#high",
    executor,
    ...overrides,
  };
}

function artifacts(repo: string): string {
  return path.join(repo, ".deus", "runs", "run-swarmtest");
}

describe("swarm limits", () => {
  it("fills defaults and rejects non-positive values", () => {
    assert.deepEqual(resolveSwarmLimits(), DEFAULT_SWARM_LIMITS);
    assert.equal(resolveSwarmLimits({ maxHandoffs: 1 }).maxHandoffs, 1);
    assert.throws(() => resolveSwarmLimits({ maxHandoffs: 0 }), /positive integer/);
    assert.throws(() => resolveSwarmLimits({ nodeTimeoutMs: -1 }), /positive integer/);
  });
});

describe("swarm response parser", () => {
  it("accepts one fenced final report", () => {
    const parsed = parseSwarmMessage(
      "```json\n" + finalReply("summary") + "\n```",
    );
    assert.equal(parsed.action, "final");
    if (parsed.action === "final") assert.equal(parsed.report.summary, "summary");
  });

  it("requires a report and a handoff target", () => {
    assert.throws(() => parseSwarmMessage('{"action":"continue"}'), /report/);
    assert.throws(() => parseSwarmMessage('{"action":"handoff","report":"x"}'), /target/);
    assert.throws(() => parseSwarmMessage('{"action":"dance"}'), /action/);
  });

  it("rejects an incomplete final report", () => {
    assert.throws(
      () => parseSwarmMessage('{"action":"final","report":{"summary":"s"}}'),
      /findings/,
    );
    assert.throws(
      () =>
        parseSwarmReport({
          summary: "s",
          findings: [{ severity: "major", problem: "p" }],
          evidence: [],
          openQuestions: [],
        }),
      /recommendation/,
    );
  });
});

describe("runSwarm", () => {
  it("requires a task", async () => {
    const repo = makeRepo();
    const { executor } = fakeExecutor(() => ({ text: finalReply() }));
    await assert.rejects(
      runSwarm({} as OpenCodeClient, swarmOptions(repo, executor, { task: "  " })),
      (error: unknown) => error instanceof SwarmError && error.code === "invalid_input",
    );
  });

  it("rejects an entry agent outside the allowlist", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor(() => ({ text: finalReply() }));
    await assert.rejects(
      runSwarm({} as OpenCodeClient, swarmOptions(repo, executor, { agents: ["reviewer"] })),
      /not in the allowlist/,
    );
    assert.equal(calls.length, 0);
  });

  it("rejects an unknown live agent before the first session", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor(() => ({ text: finalReply() }));
    await assert.rejects(
      runSwarm(
        {} as OpenCodeClient,
        swarmOptions(repo, executor, {
          agents: ["build", "ghost"],
          liveAgents: [{ id: "build" }],
        }),
      ),
      (error: unknown) => error instanceof SwarmError && error.code === "unknown_agent",
    );
    assert.equal(calls.length, 0);
  });

  it("rejects an unknown model with a cost cap before the first session", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor(() => ({ text: finalReply() }));
    await assert.rejects(
      runSwarm(
        {} as OpenCodeClient,
        swarmOptions(repo, executor, { model: "acme/unknown", maxCost: 1 }),
      ),
      /cost is unknown for model/,
    );
    assert.equal(calls.length, 0);
  });

  it("hands off within the allowlist and keeps the final report", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor((_input, call) =>
      call === 0
        ? { text: handoffReply("reviewer", "hypothesis A") }
        : { text: finalReply("reviewed") },
    );

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, { agents: ["build", "reviewer"] }),
    );

    assert.equal(result.status, "succeeded");
    assert.equal(swarmExitCode(result), 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((call) => call.step.agent),
      ["build", "reviewer"],
    );
    assert.equal(result.report?.summary, "reviewed");
    assert.equal(result.handoffs, 1);
    assert.equal(result.gitChanged, false);
    assert.equal(result.nodes[0]?.action, "handoff");
    assert.equal(result.nodes[0]?.to, "reviewer");
    assert.equal(result.nodes[1]?.action, "final");

    const trace = JSON.parse(
      fs.readFileSync(path.join(artifacts(repo), "run.json"), "utf-8"),
    ) as { steps: Array<{ stepId: string; agent: string }> };
    assert.deepEqual(
      trace.steps.map((step) => step.agent),
      ["build", "reviewer"],
    );

    const record = JSON.parse(
      fs.readFileSync(path.join(artifacts(repo), "swarm.json"), "utf-8"),
    ) as { status: string; report?: { summary: string }; git: { changed: boolean } };
    assert.equal(record.status, "succeeded");
    assert.equal(record.report?.summary, "reviewed");
    assert.equal(record.git.changed, false);
    assert.equal(fs.existsSync(path.join(artifacts(repo), "swarm.md")), true);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "board.db")), false);
  });

  it("lets one agent continue without counting a handoff edge", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor((_input, call) =>
      call < 2 ? { text: continueReply(`step ${call}`) } : { text: finalReply("three nodes") },
    );

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, { limits: { maxIterations: 4 } }),
    );

    assert.equal(result.status, "succeeded");
    assert.equal(result.iterations, 3);
    assert.equal(result.handoffs, 0);
    assert.equal(calls.length, 3);
    assert.deepEqual(
      calls.map((call) => call.step.agent),
      ["build", "build", "build"],
    );
  });

  it("stops a handoff outside the allowlist", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor(() => ({
      text: handoffReply("reviewer"),
    }));

    const result = await runSwarm({} as OpenCodeClient, swarmOptions(repo, executor));

    assert.equal(result.status, "failed");
    assert.equal(result.iterations, 1);
    assert.equal(calls.length, 1);
    assert.match(result.reason ?? "", /not in the allowlist/);
  });

  it("stops a repeated handoff edge", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor((_input, call) =>
      call % 2 === 0 ? { text: handoffReply("reviewer") } : { text: handoffReply("build") },
    );

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, { agents: ["build", "reviewer"] }),
    );

    assert.equal(result.status, "failed");
    assert.equal(result.iterations, 3);
    assert.equal(calls.length, 3);
    assert.match(result.reason ?? "", /repeated handoff/);
  });

  it("stops after maxHandoffs", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor((_input, call) =>
      call === 0 ? { text: handoffReply("reviewer") } : { text: handoffReply("build") },
    );

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, {
        agents: ["build", "reviewer"],
        limits: { maxHandoffs: 1 },
      }),
    );

    assert.equal(result.status, "failed");
    assert.equal(result.iterations, 2);
    assert.equal(calls.length, 2);
    assert.match(result.reason ?? "", /maxHandoffs 1 exceeded/);
  });

  it("fails without a final report when iterations run out", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor(() => ({ text: continueReply() }));

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, { limits: { maxIterations: 2 } }),
    );

    assert.equal(result.status, "failed");
    assert.equal(result.iterations, 2);
    assert.equal(calls.length, 2);
    assert.match(result.reason ?? "", /no final report/);
  });

  it("stops at the execution deadline before a new node", async () => {
    const repo = makeRepo();
    let clock = 0;
    const { executor, calls } = fakeExecutor(() => ({
      text: continueReply(),
      after: () => {
        clock += 2_000;
      },
    }));

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, {
        limits: { executionTimeoutMs: 1_000, nodeTimeoutMs: 1_000 },
        now: () => clock,
      }),
    );

    assert.equal(result.status, "failed");
    assert.equal(calls.length, 1);
    assert.match(result.reason ?? "", /execution timeout/);
  });

  it("passes the node deadline to the executor", async () => {
    const repo = makeRepo();
    const { executor, timeouts } = fakeExecutor(() => ({ text: finalReply() }));

    await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, {
        limits: { executionTimeoutMs: 60_000, nodeTimeoutMs: 1_000 },
      }),
    );

    assert.deepEqual(timeouts, [1_000]);
  });

  it("keeps partial evidence when a node fails", async () => {
    const repo = makeRepo();
    const { executor } = fakeExecutor(() => ({
      text: "",
      status: "failed",
      error: "boom",
    }));

    const result = await runSwarm({} as OpenCodeClient, swarmOptions(repo, executor));

    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /boom/);
    const record = JSON.parse(
      fs.readFileSync(path.join(artifacts(repo), "swarm.json"), "utf-8"),
    ) as { status: string; nodes: Array<{ error?: string }> };
    assert.equal(record.status, "failed");
    assert.equal(record.nodes[0]?.error, "boom");
  });

  it("fails on an invalid action and keeps the node", async () => {
    const repo = makeRepo();
    const { executor } = fakeExecutor(() => ({ text: '{"action":"dance"}' }));

    const result = await runSwarm({} as OpenCodeClient, swarmOptions(repo, executor));

    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /invalid swarm response/);
    assert.equal(result.nodes.length, 1);
  });

  it("stops when cost is unknown under a cap", async () => {
    const repo = makeRepo();
    const { executor } = fakeExecutor(() => ({ text: finalReply(), costKnown: false }));

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, { maxCost: 1 }),
    );

    assert.equal(result.status, "failed");
    assert.equal(result.costKnown, false);
    assert.equal(result.report, undefined);
    assert.match(result.reason ?? "", /cost is unknown/);
  });

  it("fails when a session changes the project", async () => {
    const repo = makeRepo();
    const { executor } = fakeExecutor(() => ({
      text: finalReply(),
      after: () => fs.writeFileSync(path.join(repo, "evil.txt"), "changed\n", "utf-8"),
    }));

    const result = await runSwarm({} as OpenCodeClient, swarmOptions(repo, executor));

    assert.equal(result.status, "failed");
    assert.equal(result.gitChanged, true);
    assert.equal(result.report?.summary, "done");
    assert.match(result.reason ?? "", /project files changed during swarm/);
    assert.match(fs.readFileSync(path.join(artifacts(repo), "swarm.md"), "utf-8"), /\*\*changed\*\*/);
  });

  it("stops before the first session when already aborted", async () => {
    const repo = makeRepo();
    const { executor, calls } = fakeExecutor(() => ({ text: finalReply() }));
    const controller = new AbortController();
    controller.abort();

    const result = await runSwarm(
      {} as OpenCodeClient,
      swarmOptions(repo, executor, { signal: controller.signal }),
    );

    assert.equal(result.status, "interrupted");
    assert.equal(calls.length, 0);
    assert.equal(swarmExitCode(result), 1);
  });
});
