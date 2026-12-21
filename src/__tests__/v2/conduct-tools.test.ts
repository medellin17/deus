import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import type {
  ClientMcpTool,
  ClientMcpToolContext,
  ClientMcpToolResult,
} from "@opencode/client/mcp";

import {
  CONDUCT_CHILD_SUMMARY_MAX_CHARS,
  CONDUCT_MCP_NAME,
  CONDUCT_PLAN_MAX_BYTES,
  CONDUCT_TOOL_NAMES,
  buildConductTools,
  clipConductText,
  type ConductCall,
  type ConductChildStatus,
  type ConductChildView,
  type ConductDeps,
  type ConductEventInput,
  type ConductOutcome,
  type ConductToolName,
  type ConductToolState,
} from "../../v2/conduct-tools.ts";
import {
  assertContractsUnchanged,
  childPermissionPolicy,
  childSessionPermissions,
  CONDUCT_CONTINUE_PROMPT,
  CONDUCTOR_SESSION_PERMISSIONS,
  CONTRACT_DENY_MATCHERS,
  CONTRACT_DENY_RULES,
  ContractChangedError,
  conductJournalPath,
  hashContract,
  hashContractFile,
  runConductor,
  suspendConductRun,
  type ConductBoard,
  type ConductChild,
  type ConductorRuntime,
  type ConductorSessionInput,
  type ConductorState,
} from "../../v2/conduct.ts";
import { SESSION_OVERLAY } from "../../v2/executor.ts";
import { DEFAULT_POLICY, decidePermission } from "../../v2/permissions.ts";
import { READ_ONLY_RULES } from "../../v2/pipelines.ts";
import type { RunGateOptions } from "../../v2/gate.ts";
import type { FollowUpInput, FollowUpResult, SessionBaseline } from "../../v2/sessions.ts";
import type { WaitTurnOptions, WaitTurnResult } from "../../v2/session-watch.ts";
import type { CheckCommand, CheckResult, GateResult, RunState } from "../../v2/types.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-conduct-tools-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface HarnessOptions {
  sessionID?: string;
  execute?: (call: ConductCall) => ConductOutcome | Promise<ConductOutcome>;
  state?: Partial<ConductToolState>;
}

interface Harness {
  deps: ConductDeps;
  tools: Map<string, ClientMcpTool>;
  calls: ConductCall[];
  events: ConductEventInput[];
  journal: string;
  workDir: string;
  locks: () => number;
  noted: () => number;
  checkpoints: () => number;
}

function harness(options: HarnessOptions = {}): Harness {
  const dir = tempDir();
  const journal = path.join(dir, "conduct-events.jsonl");
  const calls: ConductCall[] = [];
  const events: ConductEventInput[] = [];
  const signal = new AbortController().signal;
  let locks = 0;
  let noted = 0;
  let checkpoints = 0;

  const state: ConductToolState = {
    waiting: false,
    children: [],
    agents: [{ id: "build", model: "test/model" }],
    workspaceFor: () => ({ kind: "inherit" }),
    workDir: dir,
    turns: 0,
    maxTurns: 60,
    maxActiveChildren: 8,
    maxChildrenTotal: 32,
    spentCost: 0,
    costKnown: true,
    ...options.state,
  };

  const deps: ConductDeps = {
    conductorSessionID: () => options.sessionID ?? "ses-conductor",
    withLock: async (run) => {
      locks++;
      return run();
    },
    turnSignal: () => signal,
    turnDeadlineAt: () => 1_000,
    noteToolCall: () => {
      noted++;
    },
    recordEvent: (event) => {
      events.push(event);
      fs.appendFileSync(journal, `${JSON.stringify(event)}\n`);
    },
    checkpoint: () => {
      checkpoints++;
    },
    toolState: () => state,
    execute: async (call) => {
      calls.push(call);
      return options.execute ? options.execute(call) : { text: "ok" };
    },
  };

  return {
    deps,
    tools: new Map(buildConductTools(deps).map((tool) => [tool.name, tool])),
    calls,
    events,
    journal,
    workDir: dir,
    locks: () => locks,
    noted: () => noted,
    checkpoints: () => checkpoints,
  };
}

function childView(
  id: string,
  status: ConductChildStatus,
  mode: "read" | "change" = "read",
  agent = "build",
): ConductChildView {
  return { id, agent, mode, status };
}

function textOf(result: ClientMcpToolResult): string {
  return result.content[0]?.type === "text" ? result.content[0].text : "";
}

/** Minimal valid arguments of every tool, for tests about something else. */
function validArgs(name: ConductToolName): Record<string, unknown> {
  switch (name) {
    case "spawn":
      return { title: "t", goal: "g", agent: "build" };
    case "send":
      return { child: "child-1", text: "go" };
    case "wait":
      return { child: "child-1" };
    case "observe":
      return {};
    case "result":
      return { child: "child-1" };
    case "cancel":
      return { child: "child-1", reason: "stop" };
    case "needs_person":
      return { question: "q?", class: 2 };
    case "plan_update":
      return { markdown: "note", reason: "why" };
  }
}

async function call(
  h: Harness,
  name: ConductToolName,
  args: Record<string, unknown> = {},
  ctx: ClientMcpToolContext = { sessionID: "ses-conductor" },
): Promise<ClientMcpToolResult> {
  const tool = h.tools.get(name);
  assert.ok(tool, `tool ${name} exists`);
  return tool.handler(args, ctx);
}

void describe("conduct tool surface", () => {
  void it("exposes exactly the eight spec tools and no accept/steer", () => {
    const h = harness();
    assert.deepEqual([...h.tools.keys()], [
      "spawn",
      "send",
      "wait",
      "observe",
      "result",
      "cancel",
      "needs_person",
      "plan_update",
    ]);
    for (const tool of h.tools.values()) {
      assert.equal(tool.inputSchema?.type, "object", `${tool.name} schema is an object`);
    }
    assert.equal(h.tools.has("accept"), false);
    assert.equal(h.tools.has("steer"), false);
  });

  void it("refuses a call from another session and records only that", async () => {
    const h = harness();
    const result = await call(h, "spawn", { title: "t" }, { sessionID: "ses-intruder" });

    assert.equal(result.isError, true);
    assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "not authorized");
    assert.equal(h.calls.length, 0);
    assert.equal(h.noted(), 0);
    assert.equal(h.checkpoints(), 1);
    assert.deepEqual(h.events, [
      { kind: "refused", tool: "spawn", detail: "caller is not the conductor session" },
    ]);
  });

  void it("refuses a call without a session id", async () => {
    const h = harness();
    const result = await call(h, "observe", {}, {});

    assert.equal(result.isError, true);
    assert.equal(h.calls.length, 0);
    assert.equal(h.events[0]?.kind, "refused");
  });

  void it("runs an authorized mutating call under the lock", async () => {
    const h = harness({ execute: () => ({ text: "spawned" }) });
    const result = await call(h, "spawn", { title: "t", goal: "g", agent: "build" });

    assert.equal(result.isError, undefined);
    assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "spawned");
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]?.tool, "spawn");
    assert.deepEqual(h.calls[0]?.args, { title: "t", goal: "g", agent: "build" });
    assert.ok(h.calls[0]?.signal, "turn signal is passed");
    assert.equal(h.calls[0]?.deadlineAt, 1_000);
    assert.equal(h.locks(), 1);
    assert.equal(h.noted(), 1);
    assert.deepEqual(
      h.events.map((event) => `${event.kind}:${event.detail ?? ""}`),
      ["start:", "end:ok"],
    );
  });

  void it("does not take the lock for a read-only call", async () => {
    const h = harness();
    await call(h, "observe");

    assert.equal(h.calls.length, 1);
    assert.equal(h.locks(), 0);
    assert.equal(h.noted(), 1);
  });

  void it("reports a refused outcome in the end event", async () => {
    const h = harness({
      execute: () => ({ text: "no", isError: true }),
      state: { children: [childView("child-1", "idle")] },
    });
    const result = await call(h, "send", { child: "child-1", text: "hi" });

    assert.equal(result.isError, true);
    assert.equal(h.events[1]?.kind, "end");
    assert.equal(h.events[1]?.detail, "refused");
  });

  void it("turns a thrown error into an isError result and an error event", async () => {
    const h = harness({
      execute: () => {
        throw new Error("boom");
      },
      state: { children: [childView("child-1", "idle")] },
    });
    const result = await call(h, "result", { child: "child-1" });

    assert.equal(result.isError, true);
    assert.match(
      result.content[0]?.type === "text" ? result.content[0].text : "",
      /result failed: boom/,
    );
    assert.equal(h.events[1]?.detail, "error: boom");
  });

  void it("dispatches every tool by name", async () => {
    const h = harness({ state: { children: [childView("child-1", "idle")] } });
    for (const name of CONDUCT_TOOL_NAMES) await call(h, name, validArgs(name));

    assert.deepEqual(
      h.calls.map((entry) => entry.tool),
      [...CONDUCT_TOOL_NAMES],
    );
  });

  void it("appends the full event stream to the jsonl journal", async () => {
    const h = harness();
    await call(h, "spawn", {}, { sessionID: "ses-intruder" });
    await call(h, "observe");

    const lines = fs
      .readFileSync(h.journal, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ConductEventInput);
    assert.deepEqual(lines, h.events);
    assert.deepEqual(
      lines.map((event) => event.kind),
      ["refused", "start", "end"],
    );
  });
});

void describe("tool argument validation", () => {
  void it("refuses a wrong type before the operation body, under the lock", async () => {
    const h = harness();
    const result = await call(h, "spawn", { title: 42, goal: "g", agent: "build" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /"title" must be a string/);
    assert.equal(h.calls.length, 0);
    assert.equal(h.locks(), 1, "mutating validation runs under the conductor lock");
    assert.deepEqual(
      h.events.map((event) => `${event.kind}:${event.detail ?? ""}`),
      ["start:", "end:refused"],
    );
  });

  void it("refuses an empty required string", async () => {
    const h = harness();
    const result = await call(h, "spawn", { title: "t", goal: "", agent: "build" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /"goal" must be 1\.\.8000 characters long \(got 0\)/);
    assert.equal(h.calls.length, 0);
  });

  void it("ignores an unknown key", async () => {
    const h = harness();
    const result = await call(h, "spawn", {
      title: "t",
      goal: "g",
      agent: "build",
      cwd: "/etc",
    });

    assert.equal(result.isError, undefined);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]?.input.tool, "spawn");
  });

  void it("refuses an unknown child", async () => {
    const h = harness();
    const result = await call(h, "send", { child: "child-9", text: "hi" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /unknown child "child-9"/);
    assert.equal(h.calls.length, 0);
  });
});

void describe("child caps", () => {
  const actives = (count: number): ConductChildView[] =>
    Array.from({ length: count }, (_, index) => childView(`child-${index + 1}`, "idle"));
  const terminals = (count: number): ConductChildView[] =>
    Array.from({ length: count }, (_, index) => childView(`done-${index + 1}`, "done"));

  void it("allows the eighth active child and refuses the ninth", async () => {
    const seven = harness({ state: { children: actives(7) } });
    assert.equal((await call(seven, "spawn", validArgs("spawn"))).isError, undefined);

    const eight = harness({ state: { children: actives(8) } });
    const refused = await call(eight, "spawn", validArgs("spawn"));
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /active child limit reached \(8\)/);
  });

  void it("does not count terminal children as active but enforces the total cap", async () => {
    const at31 = harness({ state: { children: [...actives(1), ...terminals(30)] } });
    assert.equal((await call(at31, "spawn", validArgs("spawn"))).isError, undefined);

    const at32 = harness({ state: { children: [...actives(1), ...terminals(31)] } });
    const refused = await call(at32, "spawn", validArgs("spawn"));
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /total child limit reached \(32\)/);
  });

  void it("refuses when the turn budget is spent", async () => {
    const h = harness({ state: { turns: 60, maxTurns: 60 } });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, true);
    assert.match(textOf(result), /turn limit reached \(60\)/);
  });
});

void describe("agent, workspace and read-only predicate", () => {
  void it("refuses an agent that is not in the live list", async () => {
    const h = harness();
    const result = await call(h, "spawn", { title: "t", goal: "g", agent: "ghost" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /unknown agent "ghost"/);
  });

  void it("matches the live list case-insensitively", async () => {
    const h = harness();
    const result = await call(h, "spawn", { title: "t", goal: "g", agent: "BUILD" });

    assert.equal(result.isError, undefined);
  });

  void it("refuses a change child when the agent workspace is read-only", async () => {
    const h = harness({ state: { workspaceFor: () => ({ kind: "read-only" }) } });
    const change = await call(h, "spawn", { ...validArgs("spawn"), mode: "change" });

    assert.equal(change.isError, true);
    assert.match(textOf(change), /read-only workspace/);

    const read = await call(h, "spawn", { ...validArgs("spawn"), mode: "read" });
    assert.equal(read.isError, undefined, "a read child is always allowed");
  });

  void it("refuses a workspace that escapes the run directory through ..", async () => {
    const root = tempDir();
    const workDir = path.join(root, "work");
    const outside = path.join(root, "outside");
    fs.mkdirSync(workDir);
    fs.mkdirSync(outside);

    const h = harness({
      state: { workDir, workspaceFor: () => ({ kind: "path", path: "../outside" }) },
    });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, true);
    assert.match(textOf(result), /workspace is not usable inside the run directory/);
    assert.equal(textOf(result).includes(outside), false, "no outside path leaks");
  });

  void it("refuses a workspace symlink that resolves outside", async () => {
    const root = tempDir();
    const workDir = path.join(root, "work");
    const outside = path.join(root, "outside");
    fs.mkdirSync(workDir);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(workDir, "link"));

    const h = harness({
      state: { workDir, workspaceFor: () => ({ kind: "path", path: "link" }) },
    });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, true);
    assert.match(textOf(result), /workspace is not usable/);
  });

  void it("accepts a workspace path that stays inside after realpath", async () => {
    const root = tempDir();
    const workDir = path.join(root, "work");
    fs.mkdirSync(path.join(workDir, "sub"), { recursive: true });

    const h = harness({
      state: { workDir, workspaceFor: () => ({ kind: "path", path: "sub" }) },
    });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, undefined);
  });
});

void describe("one change child", () => {
  void it("refuses a second non-terminal change child on spawn", async () => {
    const h = harness({ state: { children: [childView("child-1", "running", "change")] } });
    const refused = await call(h, "spawn", { ...validArgs("spawn"), mode: "change" });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /another change child is not terminal: child-1 \(running\)/);

    const read = await call(h, "spawn", { ...validArgs("spawn"), mode: "read" });
    assert.equal(read.isError, undefined, "read children do not write the tree");
  });

  void it("refuses send to an idle change child while another change child is starting", async () => {
    const h = harness({
      state: {
        children: [
          childView("child-1", "idle", "change"),
          childView("child-2", "starting", "change"),
        ],
      },
    });
    const result = await call(h, "send", { child: "child-1", text: "go" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /another change child is not terminal: child-2 \(starting\)/);
    assert.equal(h.calls.length, 0);
  });

  void it("refuses result of a change child while another change child is starting", async () => {
    const h = harness({
      state: {
        children: [
          childView("child-1", "idle", "change"),
          childView("child-2", "starting", "change"),
        ],
      },
    });
    const result = await call(h, "result", { child: "child-1" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /another change child is not terminal/);
  });

  void it("allows send to the only change child", async () => {
    const h = harness({ state: { children: [childView("child-1", "idle", "change")] } });
    const result = await call(h, "send", { child: "child-1", text: "go" });

    assert.equal(result.isError, undefined);
  });
});

void describe("budget and price", () => {
  const pricedAgent = { id: "build", model: "opencode/deepseek-v4.1-flash" };

  void it("refuses a spawn when the model price is unknown at cap", async () => {
    const h = harness({
      state: {
        agents: [{ id: "build", model: "unknown/model" }],
        maxCost: 1,
        spentCost: 0,
        costKnown: true,
      },
    });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, true);
    assert.match(textOf(result), /cost is unknown for model unknown\/model/);
  });

  void it("refuses a spawn when the spent cost is unknown", async () => {
    const h = harness({ state: { maxCost: 1, costKnown: false } });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, true);
    assert.match(textOf(result), /cannot be enforced safely/);
  });

  void it("refuses a spawn over the budget", async () => {
    const h = harness({ state: { maxCost: 1, spentCost: 2 } });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, true);
    assert.match(textOf(result), /budget exhausted/);
  });

  void it("allows a priced spawn under the cap", async () => {
    const h = harness({
      state: { agents: [pricedAgent], maxCost: 1, spentCost: 0, costKnown: true },
    });
    const result = await call(h, "spawn", validArgs("spawn"));

    assert.equal(result.isError, undefined);
  });

  void it("refuses a malformed model reference", async () => {
    const h = harness();
    const result = await call(h, "spawn", { ...validArgs("spawn"), model: "not-a-ref" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /invalid model reference/);
  });
});

void describe("plan_update, observe and summary limits", () => {
  void it("refuses markdown over 100000 characters", async () => {
    const h = harness();
    const result = await call(h, "plan_update", {
      markdown: "x".repeat(100_001),
      reason: "big",
    });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /"markdown" must be 1\.\.100000 characters long/);
  });

  void it("refuses a PLAN.md that would exceed 512 KiB", async () => {
    const h = harness();
    fs.writeFileSync(path.join(h.workDir, "PLAN.md"), "x".repeat(CONDUCT_PLAN_MAX_BYTES - 10));
    const result = await call(h, "plan_update", { markdown: "y".repeat(20), reason: "grow" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /PLAN\.md would exceed/);
  });

  void it("refuses a PLAN.md symlink that escapes the run directory", async () => {
    const h = harness();
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, "PLAN.md"), "secret");
    fs.symlinkSync(path.join(outside, "PLAN.md"), path.join(h.workDir, "PLAN.md"));

    const result = await call(h, "plan_update", { markdown: "x", reason: "r" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /resolves outside the run directory/);
  });

  void it("accepts a small update and a replace", async () => {
    const h = harness();
    assert.equal(
      (await call(h, "plan_update", { markdown: "note", reason: "append" })).isError,
      undefined,
    );
    assert.equal(
      (await call(h, "plan_update", { markdown: "all", mode: "replace", reason: "rewrite" }))
        .isError,
      undefined,
    );
  });

  void it("clips observe output to 20000 characters", async () => {
    const h = harness({ execute: () => ({ text: "x".repeat(25_000) }) });
    const result = await call(h, "observe");
    const text = textOf(result);

    assert.equal(text.length, 20_000);
    assert.ok(text.endsWith("…"));
  });

  void it("keeps a child summary under 4000 characters", () => {
    const clipped = clipConductText(
      "x".repeat(10_000),
      CONDUCT_CHILD_SUMMARY_MAX_CHARS,
    );
    assert.equal(clipped.length, 4_000);
    assert.ok(clipped.endsWith("…"));
  });
});

void describe("phase and child guards", () => {
  void it("refuses send, wait and plan_update while waiting", async () => {
    const h = harness({
      state: { waiting: true, children: [childView("child-1", "idle")] },
    });
    for (const name of ["send", "wait", "plan_update"] as const) {
      const result = await call(h, name, validArgs(name));
      assert.equal(result.isError, true, `${name} is refused while waiting`);
      assert.match(textOf(result), /waiting for a human answer/);
    }
  });

  void it("refuses a mutation of a terminal child", async () => {
    const h = harness({ state: { children: [childView("child-1", "done")] } });
    const result = await call(h, "cancel", { child: "child-1", reason: "stop" });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /terminal children are immutable/);
  });

  void it("refuses needs_person while a child is running", async () => {
    const h = harness({ state: { children: [childView("child-1", "running")] } });
    const result = await call(h, "needs_person", { question: "q?", class: 1 });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /child child-1 is running/);
  });

  void it("refuses a needs_person class outside 1..3", async () => {
    const h = harness();
    const result = await call(h, "needs_person", { question: "q?", class: 4 });

    assert.equal(result.isError, true);
    assert.match(textOf(result), /"class" must be <= 3/);
  });
});

// ---------------------------------------------------------------------------
// send, observe, cancel: the operation bodies, driven through the served MCP
// surface of a conductor run on a resumed state (spawn tests live in
// conduct.test.ts; this file owns the K7 tools).
// ---------------------------------------------------------------------------

function conductChild(
  id: string,
  status: ConductChildStatus,
  mode: "read" | "change" = "read",
  overrides: Partial<ConductChild> = {},
): ConductChild {
  return {
    id,
    boardTaskId: `bt-${id}`,
    agent: "build",
    mode,
    status,
    generation: 1,
    ...overrides,
  };
}

function conductRunState(dir: string, conductor: Partial<ConductorState>): RunState {
  return {
    version: 1,
    runId: "run-conduct1",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    pipeline: "conduct",
    task: "do it",
    model: "test/model",
    status: "running",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    steps: [],
    conductor: {
      version: 1,
      phase: "active",
      agent: "deus-conductor",
      model: "test/model",
      autonomy: "auto",
      children: [],
      events: [],
      waitingSeq: 0,
      childrenSeq: 2,
      turns: 0,
      closeAttempt: 0,
      ...conductor,
    },
  };
}

interface BoardCall {
  op: string;
  args: unknown[];
}

interface OpsStep {
  tool: ConductToolName;
  args?: Record<string, unknown>;
}

type OpsInvoke = (
  tool: ConductToolName,
  args?: Record<string, unknown>,
) => Promise<ClientMcpToolResult>;

interface OpsOptions {
  /** Tool calls made by the first conductor turn, in order. */
  script: OpsStep[];
  /** Fire the scripted calls together instead of one after another. */
  parallel?: boolean;
  resume: (dir: string) => RunState;
  followUp?: (input: FollowUpInput) => Partial<FollowUpResult>;
  baseline?: SessionBaseline | Error;
  interrupt?: (sessionID: string) => Promise<void>;
  /** Runs during the given conductor turn, before the scripted tool calls. */
  onConductorTurn?: (turn: number) => void;
  /** Human answer passed to the resumed conductor run. */
  answer?: string;
  /** Result of the wait tool's turn watch; `invoke` calls another tool. */
  waitTurn?: (
    input: WaitTurnOptions,
    invoke: OpsInvoke,
  ) => Partial<WaitTurnResult> | Promise<Partial<WaitTurnResult>>;
  /** Runs before the conductor starts, e.g. to make the directory a git tree. */
  prepareDir?: (dir: string) => void;
  /** Result of any gate; `invoke` calls another tool from inside it. */
  gate?: (
    input: { checks: CheckCommand[]; workDir: string; options: RunGateOptions },
    invoke: OpsInvoke,
  ) => Partial<GateResult> | Promise<Partial<GateResult>>;
}

interface GateCall {
  checks: CheckCommand[];
  workDir: string;
  options: RunGateOptions;
}

interface OpsRun {
  dir: string;
  results: ClientMcpToolResult[];
  conductorPrompts: string[];
  childFollowUps: FollowUpInput[];
  baselineCalls: string[];
  interrupts: string[];
  boardCalls: BoardCall[];
  waitCalls: WaitTurnOptions[];
  gateCalls: GateCall[];
  done: Promise<{ runDir: string; state: RunState }>;
}

/**
 * Runs one conductor turn that invokes the real tool handlers, then aborts on
 * the second turn so the loop always ends. Only the conductor prompt is
 * scripted; child prompts are recorded.
 */
function runOps(options: OpsOptions): OpsRun {
  const dir = tempDir();
  options.prepareDir?.(dir);
  const controller = new AbortController();
  const results: ClientMcpToolResult[] = [];
  const conductorPrompts: string[] = [];
  const childFollowUps: FollowUpInput[] = [];
  const baselineCalls: string[] = [];
  const interrupts: string[] = [];
  const boardCalls: BoardCall[] = [];
  const waitCalls: WaitTurnOptions[] = [];
  const gateCalls: GateCall[] = [];
  let tools: readonly ClientMcpTool[] = [];
  let conductorTurns = 0;

  const invoke = async (step: OpsStep): Promise<ClientMcpToolResult> => {
    const tool = tools.find((candidate) => candidate.name === step.tool);
    assert.ok(tool, `tool ${step.tool} is served`);
    return tool.handler(step.args ?? {}, { sessionID: "ses-conductor" });
  };

  const board: ConductBoard = {
    getTeamByName: () => undefined,
    createTeam: () => ({ teamId: "team-1" }),
    createTask: () => ({ boardTaskId: "bt-new" }),
    claim: () => ({ claimToken: "tok-new" }),
    start: () => undefined,
    block: () => undefined,
    addMessage: (taskId, actor, text) => {
      boardCalls.push({ op: "addMessage", args: [taskId, actor, text] });
    },
    cancel: (taskId, actor, claimToken) => {
      boardCalls.push({ op: "cancel", args: [taskId, actor, claimToken] });
    },
    submit: (taskId, claimToken, verification, result) => {
      boardCalls.push({ op: "submit", args: [taskId, claimToken, verification, result] });
    },
    accept: (taskId, actor) => {
      boardCalls.push({ op: "accept", args: [taskId, actor] });
    },
  };

  const runtime: ConductorRuntime = {
    createSession: async (input: ConductorSessionInput) => ({
      id: input.agent === "deus-conductor" ? "ses-conductor" : "ses-child-new",
    }),
    followUp: async (input) => {
      if (input.sessionID !== "ses-conductor") {
        childFollowUps.push(input);
        const extra = options.followUp?.(input) ?? {};
        return { sessionID: input.sessionID, status: "queued", promptId: "msg-child", ...extra };
      }
      conductorTurns += 1;
      conductorPrompts.push(input.text);
      options.onConductorTurn?.(conductorTurns);
      if (conductorTurns === 1) {
        if (options.parallel) {
          results.push(...(await Promise.all(options.script.map(invoke))));
        } else {
          for (const step of options.script) results.push(await invoke(step));
        }
      }
      return {
        sessionID: input.sessionID,
        status: "completed",
        text: "ok",
        promptId: input.id ?? `inbox-conductor-${conductorTurns}`,
      };
    },
    sessionBaseline: async (sessionID) => {
      baselineCalls.push(sessionID);
      if (options.baseline instanceof Error) throw options.baseline;
      return options.baseline ?? { cost: 0 };
    },
    sessionInfo: async () => ({}),
    interruptSession: async (sessionID) => {
      interrupts.push(sessionID);
      await options.interrupt?.(sessionID);
    },
    waitTurn: async (input) => {
      waitCalls.push(input);
      const extra = options.waitTurn
        ? await options.waitTurn(input, (tool, args) => invoke({ tool, args }))
        : {};
      return {
        status: "idle",
        text: "child answer",
        costKnown: true,
        costEstimated: false,
        permissionsAnswered: 0,
        permissions: [],
        progress: true,
        ...extra,
      };
    },
    pendingPermissions: async () => [],
    replyPermission: async () => {},
  };

  const done = runConductor({
    runId: "run-conduct1",
    projectDir: dir,
    workDir: dir,
    worktree: false,
    task: "do it",
    model: "test/model",
    autonomy: "auto",
    timeoutMs: 5_000,
    checks: [],
    runtime,
    board,
    agents: [{ id: "build", model: "test/model" }],
    workspaceFor: () => ({ kind: "inherit" }),
    resume: options.resume(dir),
    answer: options.answer,
    signal: controller.signal,
    gate: async (checks, workDir, gateOptions) => {
      gateCalls.push({ checks, workDir, options: gateOptions });
      const extra = options.gate
        ? await options.gate({ checks, workDir, options: gateOptions }, (tool, args) =>
            invoke({ tool, args }),
          )
        : undefined;
      return {
        // The default mirrors runGate: no checks is a skip, not a pass.
        status: checks.length === 0 ? "skipped" : "passed",
        checks: [],
        durationMs: 0,
        ...(extra ?? {}),
      };
    },
    mcp: {
      endpoint: { url: "http://127.0.0.1:1" },
      connect: (config) => {
        tools = config.tools;
        return { close: async () => undefined };
      },
    },
    onTurn: (turn) => {
      if (turn === 2) controller.abort();
    },
  });

  return {
    dir,
    results,
    conductorPrompts,
    childFollowUps,
    baselineCalls,
    interrupts,
    boardCalls,
    waitCalls,
    gateCalls,
    done,
  };
}

void describe("send: queue into the live child session", () => {
  const idleChange = (dir: string): RunState =>
    conductRunState(dir, {
      sessionID: "ses-conductor",
      children: [
        conductChild("child-1", "idle", "change", {
          sessionID: "ses-child-1",
          model: "test/model",
        }),
      ],
    });

  void it("queues without a delivery argument and moves the change child to running", async () => {
    const h = runOps({
      script: [{ tool: "send", args: { child: "child-1", text: "continue with tests" } }],
      baseline: { cost: 1.25 },
      resume: idleChange,
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.equal(h.childFollowUps.length, 1);
    const sent = h.childFollowUps[0];
    assert.ok(sent);
    assert.equal(sent.sessionID, "ses-child-1");
    assert.equal(sent.text, "continue with tests");
    assert.equal(sent.wait, false);
    assert.equal(Object.hasOwn(sent, "delivery"), false, "FollowUpInput has no delivery field");
    assert.equal(sent.model, "test/model");
    assert.deepEqual(h.baselineCalls, ["ses-conductor", "ses-child-1", "ses-conductor"]);

    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "running");
    assert.equal(childState?.generation, 2);
    assert.equal(childState?.lastPromptId, "msg-child");
    assert.deepEqual(childState?.turnBaseline, { cost: 1.25 });
    assert.ok(
      h.boardCalls.some(
        (entry) => entry.op === "addMessage" && String(entry.args[2]).includes("continue with tests"),
      ),
      "the delivery is noted on the child card",
    );
  });

  void it("refuses to revive an idle change child while another change child is non-terminal", async () => {
    for (const status of ["starting", "running", "idle", "gating"] as const) {
      const h = runOps({
        script: [{ tool: "send", args: { child: "child-1", text: "go" } }],
        resume: (dir) =>
          conductRunState(dir, {
            sessionID: "ses-conductor",
            children: [
              conductChild("child-1", "idle", "change", { sessionID: "ses-child-1" }),
              conductChild("child-2", status, "change", { sessionID: "ses-child-2" }),
            ],
          }),
      });
      const result = await h.done;

      assert.equal(h.results[0]?.isError, true, status);
      assert.match(textOf(h.results[0]), /another change child is not terminal/, status);
      assert.equal(h.childFollowUps.length, 0, `${status}: nothing is queued`);
      assert.equal(result.state.conductor?.children[0]?.status, "idle", status);
    }
  });

  void it("refuses send to a child that is not idle", async () => {
    const h = runOps({
      script: [{ tool: "send", args: { child: "child-1", text: "go" } }],
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [conductChild("child-1", "running", "read", { sessionID: "ses-child-1" })],
        }),
    });
    await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /only an idle child takes a new message/);
    assert.equal(h.childFollowUps.length, 0);
  });

  void it("revives a failed child once as a rework", async () => {
    const h = runOps({
      script: [{ tool: "send", args: { child: "child-1", text: "fix the test" } }],
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [
            conductChild("child-1", "failed", "read", {
              sessionID: "ses-child-1",
              attempts: 1,
              generation: 3,
            }),
          ],
        }),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.equal(h.childFollowUps.length, 1);
    assert.equal(h.childFollowUps[0]?.text, "fix the test");
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "running");
    assert.equal(childState?.attempts, 2);
    assert.equal(childState?.generation, 4);
    assert.ok(
      result.state.conductor?.events.some((event) =>
        event.detail?.includes("failed -> running (rework, attempt 2/2)"),
      ),
      "the revive is journaled",
    );
    assert.match(
      fs.readFileSync(conductJournalPath(result.runDir), "utf-8"),
      /failed -> running \(rework, attempt 2\/2\)/,
      "the revive is in the full jsonl journal",
    );
    assert.ok(
      h.boardCalls.some(
        (entry) =>
          entry.op === "addMessage" &&
          /rework: failed -> running \(attempt 2\/2\)/.test(String(entry.args[2])),
      ),
      "the revive is noted on the board",
    );
  });

  void it("refuses a second send to a failed child", async () => {
    const h = runOps({
      script: [{ tool: "send", args: { child: "child-1", text: "again" } }],
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [
            conductChild("child-1", "failed", "read", {
              sessionID: "ses-child-1",
              attempts: 2,
            }),
          ],
        }),
    });
    await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /already used 2 attempts/);
    assert.match(textOf(h.results[0]), /cancel it instead/);
    assert.equal(h.childFollowUps.length, 0);
  });

  void it("does not spend the revive when the rework message is not delivered", async () => {
    const h = runOps({
      script: [{ tool: "send", args: { child: "child-1", text: "fix" } }],
      followUp: () => ({ status: "failed", error: "prompt rejected by the service" }),
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [
            conductChild("child-1", "failed", "read", {
              sessionID: "ses-child-1",
              attempts: 1,
            }),
          ],
        }),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "failed", "a non-delivered rework returns to failed");
    assert.equal(childState?.attempts, 1, "the attempt was not spent");
  });

  void it("returns the child to idle when the delivery fails explicitly", async () => {
    const h = runOps({
      script: [{ tool: "send", args: { child: "child-1", text: "go" } }],
      followUp: () => ({ status: "failed", error: "prompt rejected by the service" }),
      resume: idleChange,
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /send failed: prompt rejected by the service/);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "idle");
    assert.equal(childState?.generation, 3);
    assert.match(childState?.summary ?? "", /send failed/);
  });

  void it("keeps the child running with a warning when the delivery is unknown", async () => {
    const h = runOps({
      script: [{ tool: "send", args: { child: "child-1", text: "go" } }],
      followUp: () => ({
        status: "failed",
        deliveryUnknown: true,
        error: "prompt delivery unknown",
      }),
      resume: idleChange,
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /delivery is unknown/);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "running");
    assert.match(childState?.summary ?? "", /delivery unknown/);
    assert.equal(childState?.lastPromptId, undefined, "no boundary is claimed for an unknown delivery");
  });
});

void describe("observe: read-only snapshot", () => {
  const twoChildren = (dir: string): RunState => {
    fs.writeFileSync(path.join(dir, "PLAN.md"), "# PLAN\ncard K7");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec");
    return conductRunState(dir, {
      sessionID: "ses-conductor",
      children: [
        conductChild("child-1", "running", "change", { sessionID: "ses-child-1" }),
        conductChild("child-2", "idle", "read", { sessionID: "ses-child-2" }),
      ],
    });
  };

  interface ObserveSnapshot {
    phase: string;
    autonomy: string;
    children: Array<{ id: string; status: string; agent: string; board: string }>;
    plan: string;
    spec: string;
    budget: { costKnown: boolean };
  }

  void it("returns the run slice without touching the run or the board", async () => {
    const h = runOps({ script: [{ tool: "observe", args: {} }], resume: twoChildren });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    const snapshot = JSON.parse(textOf(h.results[0])) as ObserveSnapshot;
    assert.equal(snapshot.phase, "active");
    assert.equal(snapshot.autonomy, "auto");
    assert.deepEqual(
      snapshot.children.map((entry) => entry.id),
      ["child-1", "child-2"],
    );
    assert.deepEqual(
      snapshot.children.map((entry) => entry.status),
      ["running", "idle"],
    );
    assert.equal(snapshot.children[0]?.board, "bt-child-1");
    assert.match(snapshot.plan, /card K7/);
    assert.equal(snapshot.spec, path.join(h.dir, "SPEC.md"));
    assert.equal(snapshot.budget.costKnown, true);

    assert.deepEqual(h.childFollowUps, [], "observe sends nothing");
    assert.deepEqual(h.interrupts, []);
    assert.deepEqual(h.boardCalls, []);
    assert.deepEqual(
      (result.state.conductor?.children ?? []).map((entry) => [entry.status, entry.generation]),
      [
        ["running", 1],
        ["idle", 1],
      ],
    );
  });

  void it("filters to one child and refuses an unknown one", async () => {
    const h = runOps({
      script: [
        { tool: "observe", args: { child: "child-2" } },
        { tool: "observe", args: { child: "child-9" } },
      ],
      resume: twoChildren,
    });
    await h.done;

    const filtered = JSON.parse(textOf(h.results[0])) as ObserveSnapshot;
    assert.deepEqual(
      filtered.children.map((entry) => entry.id),
      ["child-2"],
    );
    assert.equal(h.results[1]?.isError, true);
    assert.match(textOf(h.results[1]), /unknown child "child-9"/);
  });

  void it("keeps a huge PLAN.md inside the observe limit", async () => {
    const h = runOps({
      script: [{ tool: "observe", args: {} }],
      resume: (dir) => {
        fs.writeFileSync(path.join(dir, "PLAN.md"), "x".repeat(600_000));
        return conductRunState(dir, { sessionID: "ses-conductor" });
      },
    });
    await h.done;

    const text = textOf(h.results[0]);
    assert.ok(text.length <= 20_000, `observe stays under the limit (${text.length})`);
    const snapshot = JSON.parse(text) as { plan: string };
    assert.equal(snapshot.plan.length, 10_000);
    assert.ok(snapshot.plan.endsWith("…"), "the plan text is marked as cut");
  });
});

void describe("cancel: interrupt and close the card", () => {
  const runningChange = (dir: string): RunState =>
    conductRunState(dir, {
      sessionID: "ses-conductor",
      children: [
        conductChild("child-1", "running", "change", { sessionID: "ses-child-1" }),
      ],
    });

  void it("interrupts the child and cancels its card with the reason", async () => {
    const h = runOps({
      script: [{ tool: "cancel", args: { child: "child-1", reason: "wrong direction" } }],
      resume: runningChange,
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.deepEqual(h.interrupts, ["ses-child-1"]);
    assert.deepEqual(
      h.boardCalls.map((entry) => entry.op),
      ["cancel", "addMessage"],
    );
    assert.deepEqual(h.boardCalls[0]?.args, ["bt-child-1", "deus-conductor", undefined]);
    assert.match(String(h.boardCalls[1]?.args[2]), /wrong direction/);

    const cancelled = result.state.conductor?.children[0];
    assert.equal(cancelled?.status, "cancelled");
    assert.ok((cancelled?.generation ?? 0) >= 3, "the mark and the commit both move generation");
  });

  void it("refuses a second cancel of a terminal child", async () => {
    const h = runOps({
      script: [
        { tool: "cancel", args: { child: "child-1", reason: "stop" } },
        { tool: "cancel", args: { child: "child-1", reason: "again" } },
      ],
      resume: runningChange,
    });
    await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.equal(h.results[1]?.isError, true);
    assert.match(textOf(h.results[1]), /terminal children are immutable/);
    assert.deepEqual(h.interrupts, ["ses-child-1"], "the second call interrupts nothing");
  });

  void it("cancels a failed child and closes its card", async () => {
    const h = runOps({
      script: [{ tool: "cancel", args: { child: "child-1", reason: "give up" } }],
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [
            conductChild("child-1", "failed", "change", {
              sessionID: "ses-child-1",
              attempts: 2,
            }),
          ],
        }),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.deepEqual(h.interrupts, ["ses-child-1"]);
    assert.equal(result.state.conductor?.children[0]?.status, "cancelled");
    assert.ok(h.boardCalls.some((entry) => entry.op === "cancel"), "the card is cancelled");
  });

  void it("cancels a lost child without interrupting a gone session", async () => {
    const h = runOps({
      script: [{ tool: "cancel", args: { child: "child-1", reason: "session is gone" } }],
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [
            conductChild("child-1", "lost", "read", { sessionID: "ses-child-1" }),
          ],
        }),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.deepEqual(h.interrupts, [], "a lost session has nothing to interrupt");
    assert.equal(result.state.conductor?.children[0]?.status, "cancelled");
    assert.ok(h.boardCalls.some((entry) => entry.op === "cancel"));
  });

  void it("keeps the child and the card when the interrupt fails", async () => {
    const h = runOps({
      script: [{ tool: "cancel", args: { child: "child-1", reason: "stop" } }],
      interrupt: async () => {
        throw new Error("interrupt failed");
      },
      resume: runningChange,
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /cancel failed: interrupt failed/);
    assert.deepEqual(h.boardCalls, [], "the card is not cancelled");
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "running");
    assert.match(childState?.summary ?? "", /cancel failed/);
  });

  void it("records the cancelled turn's spend before interrupting", async () => {
    const h = runOps({
      script: [{ tool: "cancel", args: { child: "child-1", reason: "stop" } }],
      baseline: { cost: 1.5 },
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [
            conductChild("child-1", "running", "change", {
              sessionID: "ses-child-1",
              model: "test/model",
              turnBaseline: { cost: 1 },
            }),
          ],
        }),
    });
    const result = await h.done;

    assert.ok(
      h.baselineCalls.includes("ses-child-1"),
      "the session cost is read before the interrupt",
    );
    const step = result.state.steps.find((entry) => entry.stepId === "child-1");
    assert.equal(step?.cost, 0.5, "the turn delta lands in the aggregate");
    assert.equal(step?.costKnown, true);
    assert.equal(result.state.cost, 0.5);
    assert.equal(
      result.state.conductor?.children[0]?.turnBaseline,
      undefined,
      "the consumed baseline is cleared",
    );
  });

  void it("cancels a child that has no session yet", async () => {
    const h = runOps({
      script: [{ tool: "cancel", args: { child: "child-1", reason: "never mind" } }],
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [conductChild("child-1", "idle", "change")],
        }),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.deepEqual(h.interrupts, [], "nothing to interrupt without a session");
    assert.deepEqual(
      h.boardCalls.map((entry) => entry.op),
      ["cancel", "addMessage"],
    );
    assert.equal(result.state.conductor?.children[0]?.status, "cancelled");
  });
});

// ---------------------------------------------------------------------------
// wait: follow the child turn, answer its permissions, commit the delta once
// ---------------------------------------------------------------------------

void describe("wait: follow the child turn", () => {
  const running = (
    overrides: Partial<ConductChild> = {},
  ): ((dir: string) => RunState) =>
    (dir) =>
      conductRunState(dir, {
        sessionID: "ses-conductor",
        children: [
          conductChild("child-1", "running", "read", {
            sessionID: "ses-child-1",
            model: "test/model",
            lastPromptId: "msg-1",
            turnBaseline: { cost: 1 },
            ...overrides,
          }),
        ],
      });

  void it("refuses a child without a turn boundary", async () => {
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      resume: running({ lastPromptId: undefined }),
    });
    await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /no turn boundary/);
    assert.deepEqual(h.waitCalls, [], "nothing is watched without a boundary");
  });

  void it("returns still running on timeout without changing the child", async () => {
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      waitTurn: () => ({ status: "timeout", progress: false }),
      resume: running(),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.match(textOf(h.results[0]), /still running/);
    assert.match(textOf(h.results[0]), /no new output/);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "running");
    assert.equal(childState?.generation, 1);
    assert.deepEqual(childState?.turnBaseline, { cost: 1 }, "the baseline is kept for the next wait");
    assert.deepEqual(
      result.state.steps.filter((step) => step.stepId === "child-1"),
      [],
      "no child step is written for a turn that is still running",
    );
  });

  void it("records the cost delta as a step of the child and returns it to idle", async () => {
    const tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      waitTurn: () => ({
        status: "idle",
        text: "the answer",
        cost: 0.25,
        tokens,
        costKnown: true,
        costEstimated: true,
      }),
      resume: running(),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.match(textOf(h.results[0]), /the answer/);
    assert.match(textOf(h.results[0]), /\$0\.2500 \(estimated\)/);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "idle");
    assert.equal(childState?.generation, 2);
    assert.equal(childState?.turnBaseline, undefined, "the baseline is consumed once");

    const childSteps = result.state.steps.filter((step) => step.stepId === "child-1");
    assert.equal(childSteps.length, 1);
    const step = childSteps[0];
    assert.equal(step?.stepId, "child-1");
    assert.equal(step?.sessionID, "ses-child-1");
    assert.equal(step?.status, "succeeded");
    assert.equal(step?.cost, 0.25);
    assert.deepEqual(step?.tokens, tokens);
    assert.equal(step?.costKnown, true);
    assert.equal(result.state.cost, 0.25);
    // The conductor turn of this fake reports no cost, so the aggregate stays
    // honest: the child's known cost is summed, knowledge is not claimed.
    assert.equal(result.state.costKnown, false);
  });

  void it("keeps an unknown cost unknown instead of zero", async () => {
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      waitTurn: () => ({ status: "idle", text: "answer", costKnown: false }),
      resume: running(),
    });
    const result = await h.done;

    const step = result.state.steps[0];
    assert.equal(step?.cost, undefined);
    assert.equal(step?.costKnown, false);
    assert.equal(result.state.costKnown, false);
    assert.match(textOf(h.results[0]), /cost unknown/);
  });

  void it("marks a failed turn and keeps the partial answer", async () => {
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      waitTurn: () => ({
        status: "failed",
        error: "response truncated: finish=length",
        text: "partial answer",
      }),
      resume: running(),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /response truncated/);
    assert.match(textOf(h.results[0]), /partial answer/);
    assert.equal(result.state.conductor?.children[0]?.status, "failed");
    assert.equal(result.state.steps[0]?.status, "failed");
    assert.equal(result.state.steps[0]?.error, "response truncated: finish=length");
  });

  void it("marks a vanished session lost and blocks the card", async () => {
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      waitTurn: () => ({ status: "failed", sessionLost: true, error: "session not found" }),
      resume: running(),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.equal(result.state.conductor?.children[0]?.status, "lost");
  });

  void it("shares one wait between parallel calls on the same child", async () => {
    let calls = 0;
    const h = runOps({
      script: [
        { tool: "wait", args: { child: "child-1" } },
        { tool: "wait", args: { child: "child-1" } },
      ],
      parallel: true,
      waitTurn: async () => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { status: "idle", text: "shared answer", cost: 0.1, costKnown: true };
      },
      resume: running(),
    });
    const result = await h.done;

    assert.equal(calls, 1, "the second wait joined the first");
    assert.equal(h.waitCalls.length, 1);
    assert.equal(textOf(h.results[0]), textOf(h.results[1]));
    assert.match(textOf(h.results[0]), /shared answer/);
    assert.equal(
      result.state.steps.filter((step) => step.stepId === "child-1").length,
      1,
      "the turn is committed once",
    );
  });

  void it("discards the turn result when the child is cancelled during the wait", async () => {
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      waitTurn: async (_input, invoke) => {
        await invoke("cancel", { child: "child-1", reason: "stop" });
        return { status: "idle", text: "late answer", costKnown: true };
      },
      resume: running(),
    });
    const result = await h.done;

    assert.match(textOf(h.results[0]), /changed while waiting/);
    assert.equal(result.state.conductor?.children[0]?.status, "cancelled");
    const childSteps = result.state.steps.filter((step) => step.stepId === "child-1");
    assert.equal(childSteps.length, 1, "only the cancel's own spend record is kept");
    assert.equal(childSteps[0]?.text, "", "the late result is not accepted");
    assert.match(childSteps[0]?.error ?? "", /cancelled: stop/);
    assert.ok(
      result.state.conductor?.events.some((event) => event.kind === "stale-result"),
      "the discard is journaled",
    );
  });
});

// ---------------------------------------------------------------------------
// result: gate evidence and acceptance by code
// ---------------------------------------------------------------------------

/** A real git tree, so the result cache can fingerprint it. */
function initGitRepo(dir: string): void {
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".deus/\n");
  fs.writeFileSync(path.join(dir, "file.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "init");
}

void describe("result: gate evidence and acceptance", () => {
  const checkResult = (
    name: string,
    status: CheckResult["status"],
    output = "",
  ): CheckResult => ({
    name,
    command: `run ${name}`,
    status,
    exitCode: status === "passed" ? 0 : 1,
    durationMs: 1,
    output,
  });

  /** A run with one idle child, ready for `result`. */
  const idleChild =
    (overrides: Partial<ConductChild> = {}, runOverrides: Partial<RunState> = {}) =>
    (dir: string): RunState => ({
      ...conductRunState(dir, {
        sessionID: "ses-conductor",
        children: [
          conductChild("child-1", "idle", "change", {
            sessionID: "ses-child-1",
            claimToken: "tok-1",
            summary: "the answer tail",
            ...overrides,
          }),
        ],
      }),
      ...runOverrides,
    });

  const boardOps = (h: OpsRun): string[] => h.boardCalls.map((entry) => entry.op);

  void it("submits and accepts a child whose gate passed", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      gate: () => ({ status: "passed", checks: [checkResult("tests", "passed")], durationMs: 1 }),
      resume: idleChild(),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.deepEqual(boardOps(h), ["submit", "accept"]);
    const [taskId, token, verification, submitted] = h.boardCalls[0]?.args as [
      string,
      string,
      { status: string },
      { summary: string; artifacts: string[] },
    ];
    assert.equal(taskId, "bt-child-1");
    assert.equal(token, "tok-1", "the claim token of the card is used");
    assert.equal(verification.status, "passed");
    assert.deepEqual(h.boardCalls[1]?.args, ["bt-child-1", "deus-conductor"]);
    assert.deepEqual(submitted.artifacts, [
      path.join(".deus", "runs", "run-conduct1", "conduct", "child-1-result.md"),
      path.join(".deus", "runs", "run-conduct1", "conduct", "child-1-gate.json"),
    ]);
    for (const artifact of submitted.artifacts) {
      assert.ok(fs.existsSync(path.join(h.dir, artifact)), artifact);
    }
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "done");
    assert.equal(childState?.gate?.status, "passed");
    assert.equal(
      childState?.generation,
      3,
      "the transition into gating and the commit both move generation",
    );
  });

  void it("submits a failed gate without accepting and returns the child to idle", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      gate: () => ({
        status: "failed",
        checks: [checkResult("tests", "failed", "boom")],
        error: 'check "tests" failed',
      }),
      resume: idleChild(),
    });
    const result = await h.done;

    assert.deepEqual(boardOps(h), ["submit", "addMessage"]);
    assert.equal((h.boardCalls[0]?.args[2] as { status: string }).status, "failed");
    assert.match(String(h.boardCalls[1]?.args[2]), /gate failed/);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "idle");
    assert.equal(childState?.gate?.status, "failed");
    assert.equal(childState?.generation, 3);
  });

  void it("never accepts a skipped gate and notes that there are no checks", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      resume: idleChild(),
    });
    const result = await h.done;

    assert.deepEqual(boardOps(h), ["submit", "addMessage"]);
    assert.equal((h.boardCalls[0]?.args[2] as { status: string }).status, "skipped");
    assert.match(String(h.boardCalls[1]?.args[2]), /no checks/);
    assert.equal(result.state.conductor?.children[0]?.status, "idle");
  });

  void it("does not run the gate again for the same tree", async () => {
    let gateRuns = 0;
    const h = runOps({
      prepareDir: initGitRepo,
      script: [
        { tool: "result", args: { child: "child-1" } },
        { tool: "result", args: { child: "child-1" } },
      ],
      gate: () => {
        gateRuns += 1;
        return {
          status: "failed",
          checks: [checkResult(`gate-${gateRuns}`, "failed")],
          error: "red",
        };
      },
      resume: idleChild(),
    });
    const result = await h.done;

    assert.equal(gateRuns, 1, "the second result reuses the stored gate");
    assert.equal(h.gateCalls.length, 1);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.gate?.checks[0]?.name, "gate-1");
    assert.equal(childState?.status, "idle");
    assert.equal(childState?.gateFingerprint !== undefined, true, "the tree fingerprint is stored");
    assert.equal(
      h.boardCalls.filter((entry) => entry.op === "submit").length,
      1,
      "the card is submitted once, not twice",
    );
  });

  void it("resumes a gating child to idle and reuses its gate by fingerprint", async () => {
    const fingerprint = (dir: string): string => {
      const git = (...args: string[]): string =>
        execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
      return `${git("rev-parse", "HEAD").trim()}\n${git("status", "--porcelain").trim()}`;
    };
    let gateRuns = 0;
    const h = runOps({
      prepareDir: initGitRepo,
      script: [{ tool: "result", args: { child: "child-1" } }],
      gate: () => {
        gateRuns += 1;
        return { status: "failed", checks: [] };
      },
      resume: (dir) =>
        idleChild({
          status: "gating",
          gate: { status: "failed", checks: [], durationMs: 1 },
          gateFingerprint: fingerprint(dir),
        })(dir),
    });
    const result = await h.done;

    assert.equal(gateRuns, 0, "the stored gate is reused after the restart");
    assert.equal(h.gateCalls.length, 0);
    assert.match(textOf(h.results[0]), /cached/);
    assert.equal(result.state.conductor?.children[0]?.status, "idle");
  });

  void it("refuses a child that has not finished its turn", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      resume: idleChild({ status: "running" }),
    });
    await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /only an idle child/);
    assert.deepEqual(h.boardCalls, []);
  });

  void it("refuses to accept a child whose card token is unknown", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      resume: idleChild({ claimToken: undefined }),
    });
    await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /no claim token/);
    assert.deepEqual(h.boardCalls, []);
  });

  void it("refuses while another change child is non-terminal, for read and change children", async () => {
    for (const mode of ["change", "read"] as const) {
      for (const status of ["starting", "running", "idle", "gating"] as const) {
        const h = runOps({
          script: [{ tool: "result", args: { child: "child-1" } }],
          resume: (dir) =>
            conductRunState(dir, {
              sessionID: "ses-conductor",
              children: [
                conductChild("child-1", "idle", mode, {
                  sessionID: "ses-child-1",
                  claimToken: "tok-1",
                }),
                conductChild("child-2", status, "change", { sessionID: "ses-child-2" }),
              ],
            }),
        });
        await h.done;

        const label = `${mode}/${status}`;
        assert.equal(h.results[0]?.isError, true, label);
        assert.match(textOf(h.results[0]), /another change child is not terminal/, label);
        assert.deepEqual(
          h.boardCalls.filter((entry) => entry.op !== "addMessage"),
          [],
          `${label}: nothing was submitted`,
        );
      }
    }
  });

  void it("discards gate evidence when the child is cancelled during the gate", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      gate: async (_input, invoke) => {
        await invoke("cancel", { child: "child-1", reason: "stop" });
        return { status: "passed", checks: [checkResult("tests", "passed")] };
      },
      resume: idleChild(),
    });
    const result = await h.done;

    assert.match(textOf(h.results[0]), /changed while gating/);
    assert.equal(
      h.boardCalls.some((entry) => entry.op === "submit" || entry.op === "accept"),
      false,
      "the stale gate is not accepted",
    );
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "cancelled");
    assert.equal(childState?.gate, undefined, "the stale evidence is not stored");
    assert.ok(
      result.state.conductor?.events.some((event) => event.kind === "stale-result"),
      "the discard is journaled",
    );
  });

  void it("judges the gate against the run baseline", async () => {
    const known = checkResult("tests", "failed", "not ok 1 - known failure");
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      gate: () => ({ status: "failed", checks: [known], durationMs: 1 }),
      resume: idleChild(
        {},
        { baseline: { status: "failed", checks: [known], durationMs: 1 } },
      ),
    });
    const result = await h.done;

    const verification = h.boardCalls[0]?.args[2] as { status: string };
    assert.equal(verification.status, "passed", "the pre-existing failure does not fail the gate");
    assert.deepEqual(boardOps(h), ["submit", "accept"]);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "done");
    assert.ok(
      (childState?.gate?.warnings ?? []).some((warning) => /same failures as before/.test(warning)),
      "the baseline comparison is visible in the evidence",
    );
  });

  void it("refuses before acceptance when the contract changed", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      onConductorTurn: (turn) => {
        if (turn === 1) fs.writeFileSync(path.join(h.dir, "SPEC.md"), "edited behind the run");
      },
      resume: (dir) => {
        fs.writeFileSync(path.join(dir, "SPEC.md"), "the spec");
        fs.writeFileSync(path.join(dir, "PLAN.md"), "# plan");
        return conductRunState(dir, {
          sessionID: "ses-conductor",
          contractHashes: hashContract(dir),
          children: [
            conductChild("child-1", "idle", "change", {
              sessionID: "ses-child-1",
              claimToken: "tok-1",
            }),
          ],
        });
      },
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /contract changed/);
    assert.equal(h.boardCalls.some((entry) => entry.op === "accept"), false);
    assert.equal(result.state.status, "waiting");
    assert.equal(result.state.conductor?.phase, "waiting");
    assert.equal(result.state.conductor?.waiting?.origin, "runner");
    assert.equal(result.state.conductor?.waiting?.reason, "contract-changed");
  });
});

// ---------------------------------------------------------------------------
// K13: plan_update and the contract hash guard
// ---------------------------------------------------------------------------

void describe("plan_update: the only contract write", () => {
  /** A run with both contract files on disk and hashes recorded at start. */
  const activeRun =
    (spec = "the spec", plan = "# план\n") =>
    (dir: string): RunState => {
      fs.writeFileSync(path.join(dir, "SPEC.md"), spec);
      fs.writeFileSync(path.join(dir, "PLAN.md"), plan);
      return conductRunState(dir, {
        sessionID: "ses-conductor",
        contractHashes: hashContract(dir),
      });
    };

  const persistedState = (dir: string): RunState =>
    JSON.parse(
      fs.readFileSync(
        path.join(dir, ".deus", "runs", "run-conduct1", "run.json"),
        "utf-8",
      ),
    ) as RunState;

  void it("appends and replaces PLAN.md, moves only the plan hash, and never touches SPEC.md", async () => {
    const h = runOps({
      script: [
        { tool: "plan_update", args: { markdown: "## K13\n", reason: "append a card" } },
        {
          tool: "plan_update",
          args: { markdown: "# новый план\n", mode: "replace", reason: "rewrite" },
        },
      ],
      resume: activeRun(),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, undefined, textOf(h.results[0]));
    assert.equal(h.results[1]?.isError, undefined, textOf(h.results[1]));
    assert.equal(
      fs.readFileSync(path.join(h.dir, "SPEC.md"), "utf-8"),
      "the spec",
      "SPEC.md is byte-for-byte untouched",
    );
    assert.equal(fs.readFileSync(path.join(h.dir, "PLAN.md"), "utf-8"), "# новый план\n");

    const persisted = persistedState(h.dir);
    assert.equal(
      persisted.conductor?.contractHashes?.plan,
      hashContractFile(path.join(h.dir, "PLAN.md")),
      "the plan hash follows the legal write",
    );
    assert.equal(
      persisted.conductor?.contractHashes?.spec,
      hashContractFile(path.join(h.dir, "SPEC.md")),
      "the spec hash is not touched",
    );

    const ends = (result.state.conductor?.events ?? []).filter(
      (event) => event.kind === "end" && event.tool === "plan_update",
    );
    assert.equal(ends.length, 2);
    for (const event of ends) {
      assert.equal(typeof event.hashBefore, "string");
      assert.equal(typeof event.hashAfter, "string");
      assert.notEqual(event.hashBefore, event.hashAfter);
      assert.match(event.detail ?? "", /plan_update/);
    }
    assert.equal(ends[1]?.hashBefore, ends[0]?.hashAfter, "the second write sees the first");
  });

  void it("leaves the old PLAN.md and no temp file when the write fails", async () => {
    if (process.getuid?.() === 0) return; // root ignores directory permissions
    const h = runOps({
      script: [{ tool: "plan_update", args: { markdown: "more", reason: "grow" } }],
      resume: (dir) => {
        const state = activeRun("the spec", "old plan")(dir);
        fs.mkdirSync(path.dirname(path.join(dir, ".deus", "runs", "run-conduct1")), {
          recursive: true,
        });
        fs.mkdirSync(path.join(dir, ".deus", "runs", "run-conduct1"), { recursive: true });
        fs.chmodSync(dir, 0o555);
        return state;
      },
    });
    await h.done;
    fs.chmodSync(h.dir, 0o755);

    assert.equal(h.results[0]?.isError, true);
    assert.equal(fs.readFileSync(path.join(h.dir, "PLAN.md"), "utf-8"), "old plan");
    assert.deepEqual(
      fs.readdirSync(h.dir).filter((name) => name.includes(".tmp")),
      [],
      "the temp file is removed",
    );
  });
});

void describe("contract protection", () => {
  void it("keeps the same contract paths in the overlay and the policy matchers", () => {
    assert.deepEqual(
      CONTRACT_DENY_RULES.map((rule) => `${rule.action} ${rule.resource} ${rule.effect}`),
      [
        "edit SPEC.md deny",
        "edit **/SPEC.md deny",
        "edit PLAN.md deny",
        "edit **/PLAN.md deny",
        "edit plan.json deny",
        "edit **/plan.json deny",
      ],
    );

    const policy = childPermissionPolicy(DEFAULT_POLICY);
    for (const resource of [
      "SPEC.md",
      "nested/SPEC.md",
      "PLAN.md",
      "nested/PLAN.md",
      "plan.json",
      "deep/dir/plan.json",
    ]) {
      const verdict = decidePermission(policy, { action: "edit", resources: [resource] });
      assert.equal(verdict.decision, "deny", `edit ${resource}`);
      assert.match(verdict.reason, /belongs to the human|runner-owned|plan_update/);
    }
    const readPolicy = childPermissionPolicy(DEFAULT_POLICY, "read");
    for (const action of ["edit", "shell", "subagent"]) {
      assert.equal(
        decidePermission(readPolicy, { action, resources: ["src/a.ts"] }).decision,
        "deny",
        `read child ${action}`,
      );
    }
    assert.equal(
      decidePermission(policy, { action: "read", resources: ["SPEC.md"] }).decision,
      "allow",
      "reading the contract stays allowed",
    );
    assert.deepEqual(
      policy.rules.slice(-CONTRACT_DENY_MATCHERS.length),
      CONTRACT_DENY_MATCHERS,
      "the contract matchers come last: last match wins",
    );
  });

  void it("throws ContractChangedError for an external edit of either contract file", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "SPEC.md"), "spec");
    fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
    const state = conductRunState(dir, { contractHashes: hashContract(dir) });

    assert.doesNotThrow(() => assertContractsUnchanged(dir, state));
    for (const file of ["SPEC.md", "PLAN.md"] as const) {
      fs.writeFileSync(path.join(dir, file), "edited behind the run");
      assert.throws(
        () => assertContractsUnchanged(dir, state),
        (error: unknown) =>
          error instanceof ContractChangedError && error.change.path === file,
      );
      fs.writeFileSync(path.join(dir, file), file === "SPEC.md" ? "spec" : "plan");
    }
  });

  void it("stops the run in a runner waiting on an external contract edit", async () => {
    const h = runOps({
      script: [],
      resume: (dir) => {
        fs.writeFileSync(path.join(dir, "SPEC.md"), "the spec");
        fs.writeFileSync(path.join(dir, "PLAN.md"), "# plan");
        const state = conductRunState(dir, {
          sessionID: "ses-conductor",
          contractHashes: hashContract(dir),
        });
        fs.writeFileSync(path.join(dir, "SPEC.md"), "edited behind the run");
        return state;
      },
    });
    const result = await h.done;

    assert.equal(result.state.status, "waiting");
    assert.notEqual(result.state.status, "succeeded");
    assert.equal(result.state.conductor?.phase, "waiting");
    const waiting = result.state.conductor?.waiting;
    assert.equal(waiting?.origin, "runner");
    assert.equal(waiting?.reason, "contract-changed");
    assert.equal(waiting?.klass, 1);
    assert.match(waiting?.question ?? "", /SPEC\.md/);
    assert.deepEqual(h.conductorPrompts, [], "no turn runs against the changed contract");
    assert.deepEqual(h.results, []);

    const changed = (result.state.conductor?.events ?? []).find(
      (event) => event.kind === "contract-changed",
    );
    assert.ok(changed, "the external edit is journaled");
    assert.match(changed?.detail ?? "", /SPEC\.md/);
    assert.notEqual(changed?.hashBefore, changed?.hashAfter);
    assert.equal(
      changed?.hashAfter,
      hashContractFile(path.join(h.dir, "SPEC.md")),
      "the event records the actual hash",
    );
  });

  void it("refuses closing -> done when the contract changed during the last turn", async () => {
    const h = runOps({
      script: [],
      // The edit lands after the turn's boundary attribution (in the closing
      // gate), so only the closing guard can catch it.
      gate: () => {
        fs.writeFileSync(path.join(h.dir, "PLAN.md"), "rewritten mid-turn");
        return {};
      },
      resume: (dir) => {
        fs.writeFileSync(path.join(dir, "SPEC.md"), "the spec");
        fs.writeFileSync(path.join(dir, "PLAN.md"), "# plan");
        return conductRunState(dir, {
          sessionID: "ses-conductor",
          contractHashes: hashContract(dir),
        });
      },
    });
    const result = await h.done;

    assert.equal(result.state.status, "waiting", "the closing pass is not accepted");
    assert.equal(result.state.conductor?.phase, "waiting");
    assert.equal(result.state.conductor?.waiting?.origin, "runner");
  });

  void it("stops the run when a change child edits the contract during its turn", async () => {
    const h = runOps({
      script: [{ tool: "wait", args: { child: "child-1" } }],
      waitTurn: () => {
        // The child's own shell/edit writes the contract while it is running.
        fs.writeFileSync(path.join(h.dir, "PLAN.md"), "edited by the child");
        return { status: "idle" };
      },
      resume: (dir) => {
        fs.writeFileSync(path.join(dir, "SPEC.md"), "the spec");
        fs.writeFileSync(path.join(dir, "PLAN.md"), "# plan");
        return conductRunState(dir, {
          sessionID: "ses-conductor",
          contractHashes: hashContract(dir),
          children: [conductChild("child-1", "running", "change", { sessionID: "ses-child-1", lastPromptId: "msg-child-1" })],
        });
      },
    });
    const result = await h.done;

    assert.equal(result.state.status, "waiting");
    assert.equal(result.state.conductor?.waiting?.reason, "contract-changed");
    assert.equal(
      (result.state.conductor?.events ?? []).some((event) => event.kind === "contract-edited"),
      false,
      "the child edit is never attributed to the conductor",
    );
  });

  void it("refuses plan_update when PLAN.md moved outside the tool and stops the run", async () => {
    const h = runOps({
      script: [{ tool: "plan_update", args: { markdown: "more", reason: "grow" } }],
      onConductorTurn: (turn) => {
        if (turn === 1) fs.writeFileSync(path.join(h.dir, "PLAN.md"), "edited behind the run");
      },
      resume: (dir) => {
        fs.writeFileSync(path.join(dir, "SPEC.md"), "the spec");
        fs.writeFileSync(path.join(dir, "PLAN.md"), "# plan");
        return conductRunState(dir, {
          sessionID: "ses-conductor",
          contractHashes: hashContract(dir),
        });
      },
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /contract changed/);
    assert.equal(
      fs.readFileSync(path.join(h.dir, "PLAN.md"), "utf-8"),
      "edited behind the run",
      "the tool wrote nothing over the external edit",
    );
    assert.equal(result.state.status, "waiting");
    assert.equal(result.state.conductor?.waiting?.origin, "runner");
    assert.equal(result.state.conductor?.waiting?.reason, "contract-changed");
  });

  void it("suspends with suspendConductRun: waiting snapshot, journal and run.json", () => {
    const dir = tempDir();
    const runDir = path.join(dir, ".deus", "runs", "run-conduct1");
    fs.mkdirSync(runDir, { recursive: true });
    const state = conductRunState(dir, { sessionID: "ses-conductor" });

    const event = suspendConductRun(state, runDir, {
      path: "SPEC.md",
      expected: "aaa",
      actual: "bbb",
    });

    assert.equal(state.status, "waiting");
    assert.equal(state.conductor?.phase, "waiting");
    assert.equal(state.conductor?.waiting?.origin, "runner");
    assert.equal(state.conductor?.waiting?.reason, "contract-changed");
    assert.equal(state.conductor?.waiting?.klass, 1);
    assert.equal(event.kind, "contract-changed");
    assert.equal(event.hashBefore, "aaa");
    assert.equal(event.hashAfter, "bbb");
    const journal = fs.readFileSync(path.join(runDir, "conduct-events.jsonl"), "utf-8");
    assert.match(journal, /"kind":"contract-changed"/);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(runDir, "run.json"), "utf-8"),
    ) as RunState;
    assert.equal(persisted.status, "waiting");
    assert.equal(persisted.conductor?.waiting?.origin, "runner");
  });

  void it("re-bases the hashes on --answer and continues without delivering the text", async () => {
    const answer = "the new SPEC is the contract";
    const h = runOps({
      script: [],
      answer,
      resume: (dir) => {
        fs.writeFileSync(path.join(dir, "SPEC.md"), "v1");
        fs.writeFileSync(path.join(dir, "PLAN.md"), "plan");
        const state = conductRunState(dir, {
          sessionID: "ses-conductor",
          phase: "waiting",
          waiting: {
            id: "wait-1",
            question: "contract changed?",
            klass: 1,
            origin: "runner",
            reason: "contract-changed",
            requestedAt: "2026-12-20T00:00:00.000Z",
          },
          contractHashes: hashContract(dir),
        });
        state.status = "waiting";
        fs.writeFileSync(path.join(dir, "SPEC.md"), "v2");
        return state;
      },
    });
    const result = await h.done;

    assert.equal(result.state.conductor?.waiting, undefined, "the waiting snapshot is cleared");
    assert.deepEqual(
      result.state.conductor?.contractHashes,
      hashContract(h.dir),
      "the human re-based the contract",
    );
    assert.deepEqual(h.conductorPrompts, [CONDUCT_CONTINUE_PROMPT], "the answer text is not sent");
    assert.equal(
      (result.state.conductor?.events ?? []).some((event) => event.kind === "contract-answer"),
      true,
      "the answer is journaled",
    );
  });
});

void describe("review fixes: waiting, budget, containment and aborted gates", () => {
  const FREE_MODEL = "tokenharbor/deepseek-v4.1-flash:free";

  void it("refuses every tool except observe while waiting, including at the tool boundary", async () => {
    const h = harness({
      state: { waiting: true, children: [childView("child-1", "idle")] },
    });
    for (const name of [
      "spawn",
      "send",
      "wait",
      "result",
      "cancel",
      "needs_person",
      "plan_update",
    ] as const) {
      const result = await call(h, name, validArgs(name));
      assert.equal(result.isError, true, `${name} is refused while waiting`);
      assert.match(textOf(result), /waiting for a human answer/);
    }
    const observed = await call(h, "observe", {});
    assert.equal(observed.isError, undefined, "observe stays available while waiting");
  });

  void it("with --max-cost refuses a second in-flight paid child turn", async () => {
    const h = harness({
      state: {
        maxCost: 1,
        spentCost: 0,
        costKnown: true,
        agents: [{ id: "build", model: FREE_MODEL }],
        children: [
          {
            id: "child-1",
            agent: "build",
            model: FREE_MODEL,
            mode: "read",
            status: "running",
          },
        ],
      },
    });
    const spawned = await call(h, "spawn", {
      title: "t",
      goal: "g",
      agent: "build",
    });
    assert.equal(spawned.isError, true);
    assert.match(textOf(spawned), /one in-flight paid child turn/);

    const hSend = harness({
      state: {
        maxCost: 1,
        spentCost: 0,
        costKnown: true,
        children: [
          {
            id: "child-1",
            agent: "build",
            model: FREE_MODEL,
            mode: "read",
            status: "running",
          },
          {
            id: "child-2",
            agent: "build",
            model: FREE_MODEL,
            mode: "read",
            status: "idle",
          },
        ],
      },
    });
    const sent = await call(hSend, "send", { child: "child-2", text: "go" });
    assert.equal(sent.isError, true);
    assert.match(textOf(sent), /one in-flight paid child turn/);
  });

  void it("observe refuses a PLAN.md symlink that resolves outside the run directory", async () => {
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP-SECRET-VALUE", "utf-8");
    const h = runOps({
      script: [{ tool: "observe" }],
      resume: (dir) => conductRunState(dir, { sessionID: "ses-conductor" }),
      prepareDir: (dir) => {
        fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "PLAN.md"));
      },
    });
    await h.done;

    const text = textOf(h.results[0]);
    assert.equal(h.results[0]?.isError, undefined);
    assert.doesNotMatch(text, /TOP-SECRET-VALUE/, "the target outside the worktree is not read");
    assert.match(text, /PLAN\.md недоступен/);
  });

  void it("does not cache or submit an aborted gate; the child returns to idle", async () => {
    const h = runOps({
      script: [{ tool: "result", args: { child: "child-1" } }],
      resume: (dir) =>
        conductRunState(dir, {
          sessionID: "ses-conductor",
          children: [
            conductChild("child-1", "idle", "change", {
              sessionID: "ses-child-1",
              claimToken: "tok-1",
            }),
          ],
        }),
      gate: () => ({ status: "failed", aborted: true, checks: [], durationMs: 0 }),
    });
    const result = await h.done;

    assert.equal(h.results[0]?.isError, true);
    assert.match(textOf(h.results[0]), /gate aborted/);
    const childState = result.state.conductor?.children[0];
    assert.equal(childState?.status, "idle");
    assert.equal(childState?.gate, undefined, "the aborted gate is not cached");
    assert.equal(childState?.gateFingerprint, undefined);
    assert.equal(
      h.boardCalls.some((entry) => entry.op === "submit"),
      false,
      "nothing is submitted to the board",
    );
  });
});

void describe("conductor permission overlay", () => {
  void it("orders broad rules first and exceptions last (the server keeps the last match)", () => {
    const rules = CONDUCTOR_SESSION_PERMISSIONS.map(
      (rule) => `${rule.action} ${rule.resource} ${rule.effect}`,
    );

    assert.equal(rules[0], "read * allow");
    assert.ok(rules.indexOf("read *.env deny") > 0, "secret deny comes after the broad read allow");

    const edit = rules.filter((rule) => rule.startsWith("edit "));
    assert.equal(edit[0], "edit * deny");
    assert.deepEqual(
      edit.filter((rule) => rule.endsWith(" allow")),
      ["edit SPEC.md allow", "edit PLAN.md allow", "edit .context/* allow"],
    );
    for (const hazard of ["edit *..* deny", "edit /* deny", "edit */.context/* deny"]) {
      assert.ok(edit.indexOf(hazard) > edit.indexOf("edit .context/* allow"), hazard);
    }

    const shell = rules.filter((rule) => rule.startsWith("shell "));
    assert.equal(shell[0], "shell * ask");
    assert.deepEqual(
      shell.filter((rule) => rule.endsWith(" allow")),
      [
        "shell git status * allow",
        "shell git diff * allow",
        "shell git log * allow",
        "shell git show * allow",
      ],
    );
    assert.deepEqual(
      shell.filter((rule) => rule.endsWith(" deny")),
      [
        "shell rm * deny",
        "shell mv * deny",
        "shell sed -i* deny",
        "shell tee * deny",
        "shell git commit* deny",
        "shell git push* deny",
        "shell git reset* deny",
        "shell git checkout* deny",
        "shell *--output* deny",
        "shell * -O * deny",
        "shell *--open-files-in-pager* deny",
        "shell *--no-index* deny",
        "shell *--ext-diff* deny",
        "shell *--textconv* deny",
        "shell *--exec-path* deny",
        "shell *--upload-pack* deny",
        "shell * -c * deny",
        "shell *--config* deny",
      ],
    );
  });

  void it("keeps the conductor's own MCP tools and no allow for the off-limits actions", () => {
    assert.equal(CONDUCT_TOOL_NAMES.length, 8, "eight tools, no accept/steer");
    assert.deepEqual(
      CONDUCTOR_SESSION_PERMISSIONS.filter(
        (rule) => rule.action.startsWith(`${CONDUCT_MCP_NAME}_`) && rule.effect === "allow",
      )
        .map((rule) => rule.action)
        .sort(),
      CONDUCT_TOOL_NAMES.map((tool) => `${CONDUCT_MCP_NAME}_${tool}`).sort(),
    );
    for (const action of [
      "subagent",
      "webfetch",
      "websearch",
      "external_directory",
      "skill",
      "execute",
      "automation",
    ]) {
      assert.equal(
        CONDUCTOR_SESSION_PERMISSIONS.some(
          (rule) => rule.action === action && rule.effect === "allow",
        ),
        false,
        `${action} has no allow`,
      );
      assert.equal(
        CONDUCTOR_SESSION_PERMISSIONS.some(
          (rule) => rule.action === action && rule.effect === "deny",
        ),
        true,
        `${action} is denied`,
      );
    }
  });

  void it("keeps the child overlays unchanged", () => {
    assert.deepEqual(childSessionPermissions("read"), [...READ_ONLY_RULES]);
    assert.deepEqual(childSessionPermissions("change"), [
      ...SESSION_OVERLAY,
      ...CONTRACT_DENY_RULES,
    ]);
  });
});
