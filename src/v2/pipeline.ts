import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { renderFanoutRunSummary } from "./fanout.ts";
import {
  dagIsTerminal,
  dagParentsContext,
  dagPropagateBlocked,
  dagSelectWave,
  planNodeToStep,
  type DagStatuses,
} from "./pipeline-dag.ts";
import { renderPlanFanoutRunSummary } from "./plan-fanout.ts";
import { applyBaseline, runGate } from "./gate.ts";
import { isCostKnown, isStepCostKnown, preflightCostCap } from "./pricing.ts";
import {
  evaluateMissionGate,
  findLoadBearingBlockers,
  parseMissionBinding,
  readApprovalFile,
  writeApprovalFile,
  type MissionContract,
} from "./mission.ts";
import { generatePlan, planToSteps, type PlannerInput } from "./planner.ts";
import { formatVerdict } from "./verdict.ts";
import { isWriteStep } from "./workspace.ts";
import type {
  CheckCommand,
  DagPlan,
  Executor,
  GateResult,
  PipelineStepDef,
  PlanNode,
  PlanStep,
  ReviewRoundBinding,
  RunState,
  StepExecution,
} from "./types.ts";

export interface RunPipelineOptions {
  steps: PipelineStepDef[];
  /** Plan for a from-plan run; persisted so the run can be resumed. */
  plan?: PlanStep[];
  /** DAG plan of a parallel fan-out run; `steps` stays empty for it. */
  dag?: { goal: string; nodes: PlanNode[]; parallel?: number };
  pipeline: string;
  task: string;
  runId: string;
  projectDir: string;
  workDir: string;
  worktree: boolean;
  baseCommit?: string;
  baseBranch?: string;
  model: string;
  /** The run model was chosen explicitly and must survive resume. */
  modelExplicit?: boolean;
  timeoutMs: number;
  maxCost?: number;
  /** Total attempts for a gated step, including the first one. */
  maxAttempts?: number;
  checks?: CheckCommand[];
  checkTimeoutMs?: number;
  /** Compare gated checks with the untouched worktree; defaults to true. */
  baseline?: boolean;
  planner?: PlannerInput;
  mission?: {
    contract: MissionContract;
    hash: string;
    filePath: string;
    approvalPath: string;
    approve: boolean;
  };
  executor: Executor;
  resume?: RunState;
  signal?: AbortSignal;
  onProgress?: (event: PipelineProgress) => void;
}

export type PipelineProgress =
  | { type: "baseline-start" }
  | { type: "baseline-end"; gate: GateResult }
  | { type: "planner-start"; attempt: number }
  | { type: "planner-end"; result: StepExecution; plan?: PlanStep[] }
  | { type: "step-start"; index: number; step: PipelineStepDef }
  | { type: "step-skip"; index: number; step: PipelineStepDef }
  | { type: "step-retry"; index: number; step: PipelineStepDef; attempt: number; maxAttempts: number }
  | { type: "gate-start"; index: number; step: PipelineStepDef; attempt: number }
  | { type: "gate-end"; index: number; step: PipelineStepDef; gate: GateResult }
  | { type: "step-end"; index: number; step: PipelineStepDef; result: StepExecution }
  | { type: "run-end"; state: RunState };

export interface PipelineResult {
  runDir: string;
  state: RunState;
}

const MAX_DIFF_CHARS = 30_000;

export function validateRunId(runId: string): void {
  if (!/^run-[0-9A-Za-z]+$/.test(runId)) {
    throw new Error(`invalid run id: ${runId} (expected run-<label>)`);
  }
}

export function runDirFor(projectDir: string, runId: string): string {
  validateRunId(runId);
  return path.join(projectDir, ".deus", "runs", runId);
}

/**
 * Shape validation of a stored review-round binding (SPEC «Интеграция с V2
 * runner»). Fail-closed: a malformed binding refuses before any step instead
 * of being silently ignored. An absent binding is legal — legacy runs carry
 * no field and behave byte-identically.
 */
export function assertReviewRoundBinding(value: unknown): asserts value is ReviewRoundBinding {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("run.json reviewRound must be an object");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.taskDir !== "string" || record.taskDir.trim().length === 0) {
    throw new Error("run.json reviewRound.taskDir must be a non-empty string");
  }
  if (!Number.isInteger(record.round) || (record.round as number) < 1) {
    throw new Error("run.json reviewRound.round must be a positive integer");
  }
  if (typeof record.packetSha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.packetSha256)) {
    throw new Error("run.json reviewRound.packetSha256 must be a sha256 hex string");
  }
  if (typeof record.status !== "string" || record.status.trim().length === 0) {
    throw new Error("run.json reviewRound.status must be a non-empty string");
  }
}

export function makeRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(".", "");
  return `run-${stamp}`;
}

export function loadRunState(projectDir: string, runId: string): RunState {
  const file = path.join(runDirFor(projectDir, runId), "run.json");
  if (!fs.existsSync(file)) {
    throw new Error(`checkpoint not found: ${file}`);
  }
  let state: RunState;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf-8")) as RunState;
  } catch {
    throw new Error(`checkpoint ${file} is not valid JSON`);
  }
  if (state.version !== 1) {
    throw new Error(`unsupported checkpoint version: ${state.version}`);
  }
  // A team run writes the same file with only `steps`; resuming it as a
  // pipeline run would fail later with a confusing TypeError.
  if (typeof state.workDir !== "string" || typeof state.pipeline !== "string") {
    throw new Error(
      `checkpoint ${runId} belongs to a team run, not a pipeline; --resume cannot continue it`,
    );
  }
  // A stored review-round binding is validated on load: a malformed binding
  // must fail closed on every resume path, not only inside runStack.
  if (state.reviewRound !== undefined) assertReviewRoundBinding(state.reviewRound);
  return state;
}

function saveRunState(runDir: string, state: RunState): void {
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, "run.json");
  const tmp = `${file}.tmp`;
  state.updatedAt = new Date().toISOString();
  state.cost = totalCost(state);
  state.costKnown = isRunCostKnown(state);
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, file);
}

/** Persists a state that was changed outside of runPipeline, e.g. by apply. */
export function persistRunState(runDir: string, state: RunState): void {
  saveRunState(runDir, state);
  writeRunSummary(runDir, state);
}

function compileTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(task|prev|diff)\}/g, (match, key: string) => {
    return values[key] ?? match;
  });
}

function git(workDir: string, args: string[]): string {
  return execFileSync("git", ["-C", workDir, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
  });
}

export function collectDiff(workDir: string): string {
  try {
    git(workDir, ["rev-parse", "--is-inside-work-tree"]);
    const status = git(workDir, ["status", "--porcelain"]).trim();
    const diff = git(workDir, ["diff", "HEAD", "--no-color", "--", "."]);
    const body = [
      status ? `### git status\n${status}` : "",
      diff.trim() ? `### git diff\n${diff}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    if (!body) return "(no changes)";
    return body.length > MAX_DIFF_CHARS
      ? `${body.slice(0, MAX_DIFF_CHARS)}\n\n… diff truncated`
      : body;
  } catch {
    return "(not a git repository)";
  }
}

function hasWorktreeChanges(workDir: string, baseCommit?: string): boolean {
  try {
    if (git(workDir, ["status", "--porcelain"]).trim()) return true;
    if (!baseCommit) return false;
    return git(workDir, ["rev-parse", "HEAD"]).trim() !== baseCommit;
  } catch {
    return true;
  }
}

function worktreeFingerprint(workDir: string): string | undefined {
  try {
    return `${git(workDir, ["rev-parse", "HEAD"]).trim()}\n${git(workDir, ["status", "--porcelain"]).trim()}`;
  } catch {
    return undefined;
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

export function totalCost(state: RunState): number {
  // A resumed DAG checkpoint stores null in the slots of nodes that never ran.
  const steps = state.steps.reduce(
    (sum, step) => sum + (step?.cost ?? 0) + (step?.priorCost ?? 0),
    0,
  );
  const planner = (state.planner?.cost ?? 0) + (state.planner?.priorCost ?? 0);
  const resolution = state.apply?.resolution?.cost ?? 0;
  return steps + planner + resolution;
}

export function isRunCostKnown(state: RunState): boolean {
  // Once an aggregate has observed unknown spend, a later known attempt must
  // not erase it. New checkpoints still have to prove every component.
  if (state.costKnown === false) return false;
  return (
    state.steps.every((step) => step == null || isStepCostKnown(step)) &&
    (state.planner === undefined || isStepCostKnown(state.planner)) &&
    (state.apply?.resolution === undefined || isCostKnown(state.apply.resolution))
  );
}

function formatCostValue(cost: number | undefined, estimated: boolean, known: boolean): string {
  if (!known || cost === undefined) return "unknown";
  return `${estimated ? "~" : ""}$${cost.toFixed(4)}`;
}

function formatExecutionCost(result: StepExecution): string {
  return formatCostValue(result.cost, result.costEstimated === true, isCostKnown(result));
}

function stepFileName(index: number, id: string): string {
  return `step-${String(index).padStart(2, "0")}-${id}.md`;
}

export function formatGateFeedback(gate: GateResult): string {  return gate.checks
    .filter((check) => check.status !== "passed")
    .map((check) =>
      [
        `### ${check.name}: ${check.command}`,
        `Status: ${check.status}, exit: ${check.exitCode ?? "none"}`,
        "",
        check.output || "(no output)",
      ].join("\n"),
    )
    .join("\n\n");
}

export function writeStepArtifact(
  runDir: string,
  index: number,
  step: PipelineStepDef,
  result: StepExecution,
  suffix = "",
  baseName = stepFileName(index, step.id).replace(/\.md$/, ""),
): void {
  const base = baseName;
  const name = `${base}${suffix}.md`;

  // The unsuffixed file always holds the latest attempt. Before attempt N
  // replaces it, the attempt it displaces must keep its own name: a reworked
  // plan or review is the evidence of why the run went back, and overwriting
  // it leaves only the retry.
  if (suffix === "" && result.attempt !== undefined && result.attempt > 1) {
    const previous = path.join(runDir, `${base}-attempt-${result.attempt - 1}.md`);
    const current = path.join(runDir, `${base}.md`);
    if (!fs.existsSync(previous) && fs.existsSync(current)) {
      fs.copyFileSync(current, previous);
    }
  }
  const lines: Array<string | undefined> = [
    `# Step ${String(index).padStart(2, "0")} — ${step.id}`,
    "",
    `- Agent: \`${result.agent}\``,
    result.role ? `- Role: \`${result.role}\`` : undefined,
    `- Model: \`${result.model ?? "unknown"}\``,
    `- Session: \`${result.sessionID || "none"}\``,
    result.cwd ? `- Cwd: \`${result.cwd}\`` : undefined,
    result.attempt ? `- Attempt: ${result.attempt}` : undefined,
    `- Status: **${result.status}**`,
    `- Duration: ${formatDuration(result.durationMs)}`,
    `- Cost: ${formatExecutionCost(result)}`,
    result.tokens
      ? `- Tokens: ${result.tokens.input} in / ${result.tokens.output} out / ${result.tokens.reasoning} reasoning`
      : undefined,
    result.error ? `- Error: ${result.error}` : undefined,
    "",
    "## Output",
    "",
    result.text || "(empty)",
  ];

  if (result.verdict) {
    lines.push("", "## Structured verdict", "", formatVerdict(result.verdict));
  }

  if (result.gate) {
    lines.push("", "## Checks", "");
    if (result.gate.baselineStatus) {
      lines.push(`- Baseline: **${result.gate.baselineStatus}**`);
    }
    for (const check of result.gate.checks) {
      lines.push(
        `- **${check.status}** \`${check.name}\`: ${check.command} (${formatDuration(check.durationMs)}, exit ${check.exitCode ?? "none"})`,
      );
    }
    for (const warning of result.gate.warnings ?? []) {
      lines.push(`- Warning: ${warning}`);
    }

    for (const check of result.gate.checks.filter((item) => item.status !== "passed")) {
      lines.push("", `### ${check.name} output`, "", "~~~", check.output || "(no output)", "~~~");
    }
  }

  if (result.permissionDecisions.length > 0) {
    lines.push("", "## Permission decisions", "");
    for (const decision of result.permissionDecisions) {
      lines.push(
        `- **${decision.decision}** \`${decision.action} ${decision.resources.join(" ")}\` — ${decision.reason}`,
      );
    }
  }

  fs.writeFileSync(
    path.join(runDir, name),
    `${lines.filter((line): line is string => line !== undefined).join("\n")}\n`,
    "utf-8",
  );
}

function writePlannerArtifact(runDir: string, result: StepExecution): void {
  fs.writeFileSync(
    path.join(runDir, "planner.md"),
    `${[
      "# Planner",
      "",
      `- Agent: \`${result.agent}\``,
      `- Model: \`${result.model ?? "unknown"}\``,
      `- Session: \`${result.sessionID || "none"}\``,
      result.cwd ? `- Cwd: \`${result.cwd}\`` : "",
      result.attempt ? `- Attempt: ${result.attempt}` : "",
      `- Status: **${result.status}**`,
      `- Duration: ${formatDuration(result.durationMs)}`,
      `- Cost: ${formatExecutionCost(result)}`,
      result.error ? `- Error: ${result.error}` : "",
      "",
      "## Output",
      "",
      result.text || "(empty)",
    ]
      .filter((line) => line !== "")
      .join("\n")}\n`,
    "utf-8",
  );
}

export function writeRunSummary(runDir: string, state: RunState): void {
  // state.steps is sparse for DAG runs (blocked nodes have no slot), so the
  // search must skip empty entries.
  const latestVerdict = [...state.steps].reverse().find((step) => step?.verdict !== undefined);
  const lines: Array<string | undefined> = [
    `# Deus V2 run ${state.runId}`,
    "",
    `- Pipeline: \`${state.pipeline}\``,
    `- Status: **${state.status}**`,
    `- Model: \`${state.model}\``,
    `- Project: \`${state.projectDir}\``,
    `- Work dir: \`${state.workDir}\``,
    `- Worktree: ${state.worktree ? "yes" : "no"}`,
    state.baseCommit ? `- Base commit: \`${state.baseCommit.slice(0, 7)}\`` : undefined,
    state.baseline ? `- Baseline: **${state.baseline.status}**` : undefined,
    `- Cost: ${formatCostValue(totalCost(state), true, isRunCostKnown(state))}`,
    state.planner
      ? `- Planner: \`${state.planner.agent}\` (${formatDuration(state.planner.durationMs)}, ${formatCostValue(
          (state.planner.cost ?? 0) + (state.planner.priorCost ?? 0),
          true,
          isStepCostKnown(state.planner),
        )})`
      : undefined,
    state.apply ? `- Apply: **${state.apply.status}**${state.apply.branch ? ` (${state.apply.branch})` : ""}` : undefined,
    state.apply?.resolution
      ? `- Conflict resolution: **${state.apply.resolution.status}** (${formatDuration(state.apply.resolution.durationMs)}, ${formatExecutionCost(state.apply.resolution)})`
      : undefined,
    state.stack ? `- Stack phase: \`${state.stack.phase}\`` : undefined,
    state.stack && state.stack.phase !== "discover"
      ? `- SPEC hash: \`${state.stack.spec.hash}\``
      : undefined,
    state.stack &&
    state.stack.phase !== "discover" &&
    state.stack.phase !== "awaiting_spec"
      ? `- SPEC approved: ${state.stack.approval.approvedAt}`
      : undefined,
    state.stack &&
    (state.stack.phase === "plan_review" ||
      state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "replanning" ||
      state.stack.phase === "closing")
      ? `- PLAN hash: \`${state.stack.plan.hash}\``
      : undefined,
    state.stack &&
    (state.stack.phase === "planning" ||
      state.stack.phase === "plan_review" ||
      state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "replanning" ||
      state.stack.phase === "closing")
      ? `- Plan rework: ${state.stack.planRework}/1`
      : undefined,
    state.stack &&
    (state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "replanning" ||
      state.stack.phase === "closing")
      ? `- PLAN accepted: ${state.stack.acceptedAt}`
      : undefined,
    state.stack &&
    (state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "replanning" ||
      state.stack.phase === "closing") &&
    state.stack.currentCard !== undefined
      ? `- Current card: ${state.stack.currentCard + 1}/${state.plan?.length ?? "?"}`
      : undefined,
    state.stack &&
    (state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "closing") &&
    state.stack.cardRework !== undefined
      ? `- Card rework: ${state.stack.cardRework}/1`
      : undefined,
    state.stack &&
    (state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "replanning" ||
      state.stack.phase === "closing") &&
    state.stack.cardPlanRework !== undefined
      ? `- Card plan rework: ${state.stack.cardPlanRework}/1`
      : undefined,
    state.stack?.phase === "closing" && state.stack.closedAt
      ? `- Closed at: ${state.stack.closedAt}`
      : undefined,
    latestVerdict?.verdict
      ? `- Latest verdict: \`${latestVerdict.verdict.verdict}\` — \`${latestVerdict.stepId}\` (${latestVerdict.verdict.findings.length} finding(s))`
      : undefined,
    state.error ? `- Error: ${state.error}` : undefined,
    "",
    "## Task",
    "",
    state.task,
  ];

  if (state.stack?.phase === "awaiting_spec" && state.stack.questions.length > 0) {
    lines.push("", "## SPEC questions", "");
    for (const question of state.stack.questions) lines.push(`- ${question}`);
  }

  if (state.plan && state.plan.length > 0) {
    lines.push("", "## Plan", "");
    for (const step of state.plan) {
      lines.push(`- \`${step.id}\` — ${step.agent} (${step.mode}): ${step.task.split("\n")[0]}`);
    }
  }

  const fanoutLines = renderFanoutRunSummary(state.stack?.fanout, state.stack?.lastFanout ?? []);
  if (fanoutLines.length > 0) lines.push("", ...fanoutLines);

  const planFanoutLines = renderPlanFanoutRunSummary(state.stack?.planFanout, state.stack?.lastPlanFanout);
  if (planFanoutLines.length > 0) lines.push("", ...planFanoutLines);

  if (state.dag) {
    // A DAG run lists every node: id, status, cost and artifact name (SPEC D9).
    lines.push(
      "",
      "## Nodes",
      "",
      "| Node | Status | Cost | Artifact |",
      "|---|---|---|---|",
      ...state.dag.nodes.map((node) => {
        const execution = state.steps.find((step) => step?.stepId === node.id);
        const status = state.nodeStatus?.[node.id] ?? "pending";
        const cost = execution === undefined ? "—" : formatExecutionCost(execution);
        return `| ${node.id} | ${status} | ${cost} | \`step-${node.id}.md\` |`;
      }),
    );
  } else {
    lines.push(
      "",
      "## Steps",
      "",
      "| # | Step | Agent | Model | Checks | Verdict | Status | Duration |",
      "|---|---|---|---|---|---|---|---|",
      ...state.steps.map(
        (step, index) =>
          `| ${index} | [${step.stepId}](${stepFileName(index, step.stepId)}) | ${step.agent} | ${step.model ?? "unknown"} | ${step.gate?.status ?? "—"} | ${step.verdict?.verdict ?? "—"} | ${step.status} | ${formatDuration(step.durationMs)} |`,
      ),
    );
  }

  fs.writeFileSync(
    path.join(runDir, "run.md"),
    `${lines.filter((line): line is string => line !== undefined).join("\n")}\n`,
    "utf-8",
  );
}

function validateResume(state: RunState, steps: PipelineStepDef[]): void {
  for (let i = 0; i < state.steps.length; i++) {
    // DAG checkpoints are sparse (and JSON turns holes into null).
    if (state.steps[i]?.status !== "succeeded") continue;
    if (steps[i]?.id !== state.steps[i].stepId) {
      throw new Error(
        `cannot resume: pipeline step ${i} changed from "${state.steps[i].stepId}" to "${steps[i]?.id ?? "missing"}"`,
      );
    }
  }
}

/**
 * Executes a deterministic step sequence. Each successful step is persisted
 * before the next one starts, so a killed run can resume without repeating
 * side effects. Steps marked with `gate` are verified by real project checks
 * and retried with the failure output attached.
 */
export async function runPipeline(options: RunPipelineOptions): Promise<PipelineResult> {
  preflightCostCap(options.maxCost, [options.model], "pipeline");
  const runDir = runDirFor(options.projectDir, options.runId);
  fs.mkdirSync(runDir, { recursive: true });

  const planToWrite = options.plan ?? options.resume?.plan;
  if (planToWrite?.length) {
    const planFile = path.join(runDir, "plan.json");
    if (!fs.existsSync(planFile)) {
      fs.writeFileSync(
        planFile,
        `${JSON.stringify({ goal: options.task, steps: planToWrite }, null, 2)}\n`,
        "utf-8",
      );
    }
  }

  // A DAG run keeps its plan under `dag`; the linear path never sees it.
  const dagSource = options.dag ?? options.resume?.dag;
  if (dagSource) {
    const planFile = path.join(runDir, "plan.json");
    if (!fs.existsSync(planFile)) {
      fs.writeFileSync(
        planFile,
        `${JSON.stringify({ goal: dagSource.goal, nodes: dagSource.nodes }, null, 2)}\n`,
        "utf-8",
      );
    }
  }

  const now = new Date().toISOString();
  const state: RunState = options.resume
    ? { ...options.resume, status: "running", error: undefined }
    : {
        version: 1,
        runId: options.runId,
        projectDir: options.projectDir,
        workDir: options.workDir,
        worktree: options.worktree,
        baseCommit: options.baseCommit,
        baseBranch: options.baseBranch,
        pipeline: options.pipeline,
        task: options.task,
        model: options.model,
        ...(options.modelExplicit === true ? { modelExplicit: true } : {}),
        status: "running",
        plan: options.plan,
        createdAt: now,
        updatedAt: now,
        steps: [],
      };

  if (options.resume) {
    state.model = options.model;
    if (options.modelExplicit === true) state.modelExplicit = true;
  }

  if (dagSource) {
    state.dag = {
      goal: dagSource.goal,
      nodes: dagSource.nodes,
      parallel: dagSource.parallel ?? 3,
    };
  }

  const finish = (status: RunState["status"], error?: string): PipelineResult => {    state.status = status;
    state.error = error;
    saveRunState(runDir, state);
    writeRunSummary(runDir, state);
    options.onProgress?.({ type: "run-end", state });
    return { runDir, state };
  };

  if (!fs.existsSync(state.workDir)) {
    throw new Error(`work dir does not exist: ${state.workDir}`);
  }

  if (state.mission !== undefined) {
    // A present binding from run.json is validated, never cast.
    state.mission = parseMissionBinding(state.mission, path.join(runDir, "run.json"));
  }
  if (options.mission) {
    const mission = options.mission;
    const short = (h: string | undefined): string => (h ? h.slice(0, 8) : "none");
    const approval = readApprovalFile(mission.approvalPath);
    const gate = evaluateMissionGate({
      contract: mission.contract,
      hash: mission.hash,
      approval,
      binding: state.mission,
      approve: mission.approve,
    });

    if (gate.kind === "waiting") {
      state.mission = gate.binding;
      saveRunState(runDir, state);
      const detail =
        gate.reason === "mismatch"
          ? `mismatch for mission "${mission.contract.id}" (binding hash ${short(state.mission.hash)}, approval hash ${short(approval?.hash)}, current hash ${short(mission.hash)})`
          : `unapproved mission "${mission.contract.id}" (current hash ${short(mission.hash)})`;
      return finish(
        "waiting",
        `mission gate: ${detail}; resume with --approve-mission`,
      );
    }

    if (gate.writeApproval) {
      let currentHash: string;
      try {
        currentHash = crypto
          .createHash("sha256")
          .update(fs.readFileSync(mission.filePath))
          .digest("hex");
      } catch (error) {
        throw new Error(
          `mission gate: cannot re-read mission contract ${mission.filePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (currentHash !== mission.hash) {
        state.mission =
          state.mission ?? {
            id: mission.contract.id,
            schemaVersion: 1,
            contractVersion: 0,
            hash: currentHash,
          };
        saveRunState(runDir, state);
        return finish(
          "waiting",
          `mission gate: mismatch for mission "${mission.contract.id}" (snapshot hash ${short(mission.hash)}, current hash ${short(currentHash)}); resume with --approve-mission`,
        );
      }
      try {
        writeApprovalFile(mission.approvalPath, gate.writeApproval);
      } catch (error) {
        throw new Error(
          `mission gate: cannot write mission approval ${mission.approvalPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    state.mission = gate.binding;
    saveRunState(runDir, state);
  }

  if (options.maxCost !== undefined && !isRunCostKnown(state)) {
    return finish("failed", "checkpoint cost is unknown; --max-cost cannot be enforced safely");
  }

  if (options.planner && !state.plan) {
    const priorPlannerCost =
      options.resume && state.planner
        ? (state.planner.cost ?? 0) + (state.planner.priorCost ?? 0)
        : 0;
    const priorPlannerCostKnown =
      options.resume && state.planner ? isStepCostKnown(state.planner) : true;

    const outcome = await generatePlan(options.executor, {
      task: options.task,
      agents: options.planner.agents,
      agent: options.planner.agent,
      workDir: state.workDir,
      runId: options.runId,
      timeoutMs: options.timeoutMs,
      maxAttempts: options.planner.maxAttempts,
      priorCost: priorPlannerCost,
      priorCostKnown: priorPlannerCostKnown,
      maxCost: options.maxCost,
      mission: options.mission?.contract,
      signal: options.signal,
      onAttempt: (attempt) => options.onProgress?.({ type: "planner-start", attempt }),
      onCheckpoint: (execution) => {
        state.planner = execution;
        writePlannerArtifact(runDir, execution);
        saveRunState(runDir, state);
      },
    });

    state.planner = outcome.execution;
    options.onProgress?.({ type: "planner-end", result: outcome.execution, plan: outcome.plan?.steps });
    writePlannerArtifact(runDir, outcome.execution);

    if (!outcome.plan) {
      const interrupted = options.signal?.aborted === true;
      return finish(
        interrupted ? "interrupted" : "failed",
        interrupted ? "run interrupted" : (outcome.error ?? "planner failed"),
      );
    }

    state.plan = outcome.plan.steps;
    fs.writeFileSync(
      path.join(runDir, "plan.json"),
      `${JSON.stringify(outcome.plan, null, 2)}\n`,
      "utf-8",
    );
    saveRunState(runDir, state);

    if (options.maxCost !== undefined) {
      if (!isRunCostKnown(state)) {
        return finish("failed", "planner cost is unknown; --max-cost cannot be enforced safely");
      }
      if (totalCost(state) >= options.maxCost) {
        return finish(
          "failed",
          `cost cap reached before pipeline steps: ~$${totalCost(state).toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
        );
      }
    }
  }

  const steps = state.dag
    ? state.dag.nodes.map(planNodeToStep)
    : state.plan?.length
      ? planToSteps(state.plan)
      : options.steps;
  if (steps.length === 0) {
    throw new Error("no pipeline steps to run");
  }

  const checks = options.checks ?? [];
  const needsBaseline =
    options.baseline !== false &&
    checks.length > 0 &&
    steps.some((step) => step.gate === true);

  if (needsBaseline && !state.baseline) {
    if (options.resume) {
      state.baseline = {
        status: "skipped",
        checks: [],
        durationMs: 0,
        warnings: ["baseline is unavailable for this checkpoint; checks are strict"],
      };
      saveRunState(runDir, state);
    } else {
      options.onProgress?.({ type: "baseline-start" });
      const baseline = await runGate(checks, state.workDir, {
        timeoutMs: options.checkTimeoutMs,
        stopOnFirstFailure: false,
        signal: options.signal,
      });
      if (baseline.aborted || options.signal?.aborted) {
        state.baseline = {
          status: "skipped",
          checks: [],
          durationMs: 0,
          warnings: ["baseline was interrupted; resumed checks are strict"],
        };
        saveRunState(runDir, state);
        return finish("interrupted", "run interrupted");
      }
      state.baseline = baseline;
      options.onProgress?.({ type: "baseline-end", gate: baseline });
      saveRunState(runDir, state);
    }
  }

  if (options.resume) validateResume(state, steps);

  const effectiveBaseline = options.baseline === false ? undefined : state.baseline;

  let previous = state.planner?.text ?? "";
  for (const step of state.steps) {
    // DAG checkpoints are sparse; the iterator yields null for empty slots.
    if (step?.status === "succeeded") previous = step.text;
  }

  saveRunState(runDir, state);

  const runStep = async (
    index: number,
    step: PipelineStepDef,
    prompt: string,
    initialFeedback: string,
    initialPriorCost: number,
    initialPriorCostKnown: boolean,
    nodeBudget = true,
    artifactBase = stepFileName(index, step.id).replace(/\.md$/, ""),
  ): Promise<StepExecution> => {
    const gated = step.gate === true && checks.length > 0;
    const maxAttempts = gated ? Math.max(1, options.maxAttempts ?? 2) : 1;
    let priorCost = initialPriorCost;
    let priorCostKnown = initialPriorCostKnown;
    let feedback = initialFeedback;
    const spentWith = (cost: number | undefined): number => {
      const stored = state.steps[index];
      const storedCost = (stored?.cost ?? 0) + (stored?.priorCost ?? 0);
      return totalCost(state) - storedCost + priorCost + (cost ?? 0);
    };

    // `!= null` also covers the null holes of a resumed DAG checkpoint.
    const preExisting =
      state.steps[index] != null &&
      hasWorktreeChanges(state.workDir, state.baseCommit);
    const beforeFingerprint = worktreeFingerprint(state.workDir);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const attemptPrompt = feedback
        ? `${prompt}\n\n## Проверка не прошла\n\nПрошлая попытка не прошла проверку. Исправь причину, не удаляй и не отключай тесты. Если тест сам неверен — измени его минимально и объясни почему.\n\n${feedback}`
        : prompt;

      const result = await options.executor.run({
        step,
        prompt: attemptPrompt,
        runId: options.runId,
        index,
        workDir: state.workDir,
        timeoutMs: step.timeoutMs ?? options.timeoutMs,
        signal: options.signal,
      });

      result.attempt = attempt;
      result.costKnown = isCostKnown(result);
      result.priorCost = priorCost;
      result.priorCostKnown = priorCostKnown;

      if (options.signal?.aborted) {
        result.status = "failed";
        result.error = "run interrupted";
        return result;
      }
      // A DAG node checks the cap between waves, not inside the node (SPEC D10).
      if (nodeBudget && options.maxCost !== undefined) {
        const spent = spentWith(result.cost);
        if (!isStepCostKnown(result)) {
          result.status = "failed";
          result.error = "cost is unknown; --max-cost cannot be enforced safely";
          return result;
        }
        if (spent > options.maxCost) {
          result.status = "failed";
          result.error = `cost limit exceeded: ~$${spent.toFixed(4)} > $${options.maxCost.toFixed(4)}`;
          return result;
        }
      }
      if (result.status !== "succeeded") return result;

      const afterFingerprint = worktreeFingerprint(state.workDir);
      if (
        step.requireChanges &&
        !preExisting &&
        beforeFingerprint !== undefined &&
        afterFingerprint !== undefined &&
        afterFingerprint === beforeFingerprint
      ) {
        result.status = "failed";
        result.error = "step produced no changes";
        return result;
      }

      if (!gated) return result;

      options.onProgress?.({ type: "gate-start", index, step, attempt });
      const current = await runGate(checks, state.workDir, {
        timeoutMs: options.checkTimeoutMs,
        stopOnFirstFailure: effectiveBaseline?.status !== "failed",
        signal: options.signal,
      });
      const gate = applyBaseline(effectiveBaseline, current);
      result.gate = gate;
      options.onProgress?.({ type: "gate-end", index, step, gate });

      if (options.signal?.aborted || gate.aborted) {
        result.status = "failed";
        result.error = "run interrupted";
        return result;
      }
      if (gate.status !== "failed") return result;

      if (nodeBudget && options.maxCost !== undefined) {
        const spent = spentWith(result.cost);
        if (spent > options.maxCost) {
          result.status = "failed";
          result.error = `cost limit exceeded: ~$${spent.toFixed(4)} > $${options.maxCost.toFixed(4)}`;
          return result;
        }
        if (spent >= options.maxCost) {
          result.status = "failed";
          result.error = `cost cap reached; not retrying: ~$${spent.toFixed(4)} >= $${options.maxCost.toFixed(4)}`;
          return result;
        }
      }

      if (attempt === maxAttempts) {
        result.status = "failed";
        result.error = gate.error ?? "checks failed";
        return result;
      }

      state.steps[index] = result;
      writeStepArtifact(runDir, index, step, result, `-attempt-${attempt}`, artifactBase);
      saveRunState(runDir, state);
      priorCost += result.cost ?? 0;
      priorCostKnown = priorCostKnown && result.costKnown === true;
      feedback = formatGateFeedback(gate);
      options.onProgress?.({ type: "step-retry", index, step, attempt: attempt + 1, maxAttempts });
    }

    throw new Error("unreachable: step loop ended without a result");
  };

  /**
   * DAG branch (SPEC D2-D10): waves of parallel analyze nodes up to the cap,
   * change nodes alone, code joins, fail-closed blocking, resume by node id
   * and the cost cap between waves. The linear path below stays untouched.
   */
  const runDag = async (): Promise<PipelineResult> => {
    const dag = state.dag;
    if (!dag) throw new Error("unreachable: dag branch without a dag plan");
    const plan: DagPlan = { goal: dag.goal, nodes: dag.nodes };
    const indexOfNode = (id: string): number => dag.nodes.findIndex((node) => node.id === id);
    const executionOf = (id: string): StepExecution | undefined =>
      // state.steps is sparse (blocked nodes have no slot) and JSON turns
      // holes into null, so the lookup must skip empty entries.
      state.steps.find((step) => step?.stepId === id);
    const parentTextOf = (node: PlanNode): string =>
      dagParentsContext(plan, node, (id) => executionOf(id)?.text ?? "");

    let statuses: DagStatuses = { ...(state.nodeStatus ?? {}) };
    // Resume recomputes everything that is not succeeded: failed and
    // interrupted run again, blocked is re-derived from the parents (A6).
    if (options.resume) {
      for (const node of dag.nodes) {
        const status = statuses[node.id];
        if (status !== undefined && status !== "succeeded") delete statuses[node.id];
      }
    }
    state.nodeStatus = statuses;

    for (const node of dag.nodes) {
      if (statuses[node.id] === "succeeded" && executionOf(node.id)?.status === "succeeded") {
        const index = indexOfNode(node.id);
        options.onProgress?.({ type: "step-skip", index, step: steps[index] });
      }
    }

    type NodeOutcome = { kind: "done" } | { kind: "waiting"; message: string };

    const runNode = async (node: PlanNode): Promise<NodeOutcome> => {
      const index = indexOfNode(node.id);
      const step = steps[index];

      // join:"concat" is a deterministic code node: no session, cost 0 (D2).
      if (node.join === "concat") {
        const now = new Date().toISOString();
        const result: StepExecution = {
          stepId: node.id,
          agent: "join",
          sessionID: "",
          status: "succeeded",
          text: parentTextOf(node),
          transcript: "",
          cost: 0,
          costKnown: true,
          startedAt: now,
          endedAt: now,
          durationMs: 0,
          permissionDecisions: [],
        };
        options.onProgress?.({ type: "step-start", index, step });
        state.steps[index] = result;
        statuses[node.id] = "succeeded";
        state.nodeStatus = statuses;
        writeStepArtifact(runDir, index, step, result, "", `step-${node.id}`);
        saveRunState(runDir, state);
        options.onProgress?.({ type: "step-end", index, step, result });
        return { kind: "done" };
      }

      // Mission gate before a change node, same check as the linear loop.
      if (node.mode === "change" && options.mission) {
        const blockers = findLoadBearingBlockers(options.mission.contract);
        if (blockers.length > 0) {
          return {
            kind: "waiting",
            message: `mission gate: load-bearing assumptions unverified: ${blockers.join(", ")} (checkpoint before_first_change); сначала правьте статус допущения в mission.json, затем resume с --approve-mission`,
          };
        }
      }

      const existing = executionOf(node.id);
      const prompt = compileTemplate(step.task, {
        task: options.task,
        prev: node.dependsOn.length > 0 ? parentTextOf(node) : (state.planner?.text ?? ""),
        diff: collectDiff(state.workDir),
      });
      const initialFeedback =
        existing?.status === "failed" && existing.gate?.status === "failed"
          ? formatGateFeedback(existing.gate)
          : "";
      const carriedCost = existing ? (existing.cost ?? 0) + (existing.priorCost ?? 0) : 0;
      const carriedCostKnown = existing ? isStepCostKnown(existing) : true;

      options.onProgress?.({ type: "step-start", index, step });
      const result = await runStep(
        index,
        step,
        prompt,
        initialFeedback,
        carriedCost,
        carriedCostKnown,
        false,
        `step-${node.id}`,
      );

      state.steps[index] = result;
      statuses[node.id] = result.error === "run interrupted" ? "interrupted" : result.status;
      state.nodeStatus = statuses;
      options.onProgress?.({ type: "step-end", index, step, result });
      writeStepArtifact(runDir, index, step, result, "", `step-${node.id}`);
      saveRunState(runDir, state);
      return { kind: "done" };
    };

    for (;;) {
      if (options.signal?.aborted) return finish("interrupted", "run interrupted");
      statuses = dagPropagateBlocked(plan, statuses);
      state.nodeStatus = statuses;
      if (dagIsTerminal(plan, statuses)) break;
      const wave = dagSelectWave(plan, statuses, dag.parallel);
      if (wave.length === 0) break;
      const outcomes = await Promise.all(wave.map((node) => runNode(node)));
      saveRunState(runDir, state);

      for (const outcome of outcomes) {
        if (outcome.kind === "waiting") return finish("waiting", outcome.message);
      }

      if (options.signal?.aborted) return finish("interrupted", "run interrupted");

      // The cap is enforced between waves, on the finished wave total (D10).
      if (options.maxCost !== undefined) {
        if (!isRunCostKnown(state)) {
          return finish("failed", "cost is unknown; --max-cost cannot be enforced safely");
        }
        const spent = totalCost(state);
        if (spent > options.maxCost) {
          return finish(
            "failed",
            `cost cap reached after wave: ~$${spent.toFixed(4)} > $${options.maxCost.toFixed(4)}`,
          );
        }
        if (spent >= options.maxCost) {
          statuses = dagPropagateBlocked(plan, statuses);
          state.nodeStatus = statuses;
          if (!dagIsTerminal(plan, statuses)) {
            return finish(
              "failed",
              `cost cap reached after wave: ~$${spent.toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
            );
          }
        }
      }
    }

    if (dag.nodes.some((node) => statuses[node.id] === "interrupted")) {
      return finish("interrupted", "run interrupted");
    }
    const failed = dag.nodes
      .filter((node) => statuses[node.id] === "failed")
      .map((node) => node.id);
    const blocked = dag.nodes
      .filter((node) => statuses[node.id] === "blocked")
      .map((node) => node.id);
    if (failed.length > 0 || blocked.length > 0) {
      const detail = [
        failed.length > 0 ? `failed: ${failed.join(", ")}` : "",
        blocked.length > 0 ? `blocked: ${blocked.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      return finish("failed", `dag nodes — ${detail}`);
    }
    return finish("succeeded");
  };

  if (state.dag) {
    return runDag();
  }

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    const existing = state.steps[index];

    if (options.signal?.aborted) {
      return finish("interrupted", "run interrupted");
    }
    if (options.maxCost !== undefined) {
      if (!isRunCostKnown(state)) {
        return finish("failed", "cost is unknown; --max-cost cannot be enforced safely");
      }
      if (totalCost(state) >= options.maxCost) {
        return finish(
          "failed",
          `cost cap reached before step ${step.id}: ~$${totalCost(state).toFixed(4)} >= $${options.maxCost.toFixed(4)}`,
        );
      }
    }

    if (existing?.status === "succeeded") {
      previous = existing.text;
      options.onProgress?.({ type: "step-skip", index, step });
      continue;
    }

    if (options.mission) {
      const blockers = findLoadBearingBlockers(options.mission.contract);
      if (blockers.length > 0) {
        const mode = state.plan?.[index]?.mode;
        const isChange = mode !== undefined ? mode === "change" : isWriteStep(step);
        if (isChange) {
          return finish(
            "waiting",
            `mission gate: load-bearing assumptions unverified: ${blockers.join(", ")} (checkpoint before_first_change); сначала правьте статус допущения в mission.json, затем resume с --approve-mission`,
          );
        }
      }
    }

    options.onProgress?.({ type: "step-start", index, step });

    const prompt = compileTemplate(step.task, {
      task: options.task,
      prev: previous,
      diff: collectDiff(state.workDir),
    });

    const initialFeedback =
      existing?.status === "failed" && existing.gate?.status === "failed"
        ? formatGateFeedback(existing.gate)
        : "";

    const carriedCost = existing
      ? (existing.cost ?? 0) + (existing.priorCost ?? 0)
      : 0;
    const carriedCostKnown = existing ? isStepCostKnown(existing) : true;

    const result = await runStep(
      index,
      step,
      prompt,
      initialFeedback,
      carriedCost,
      carriedCostKnown,
    );

    state.steps[index] = result;
    options.onProgress?.({ type: "step-end", index, step, result });
    writeStepArtifact(runDir, index, step, result);
    saveRunState(runDir, state);

    if (result.status !== "succeeded") {
      const interrupted =
        options.signal?.aborted === true || result.error === "run interrupted";
      return finish(
        interrupted ? "interrupted" : "failed",
        interrupted ? "run interrupted" : (result.error ?? "step failed"),
      );
    }

    previous = result.text;

    if (options.maxCost !== undefined) {
      if (!isRunCostKnown(state)) {
        return finish("failed", "cost is unknown; --max-cost cannot be enforced safely");
      }
      if (totalCost(state) > options.maxCost) {
        return finish(
          "failed",
          `cost limit exceeded: ~$${totalCost(state).toFixed(4)} > $${options.maxCost.toFixed(4)}`,
        );
      }
    }
  }

  return finish("succeeded");
}
