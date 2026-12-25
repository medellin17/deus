import type { ConductorState } from "./conduct.ts";
import type { MissionBinding } from "./mission.ts";
import type { AgentWorkspace } from "./registry.ts";
import type { StackRole } from "./roles.ts";
import type { StackState } from "./stack.ts";
import type { Verdict } from "./verdict.ts";

export type PermissionEffect = "allow" | "deny" | "ask";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

export interface PipelineStepDef {
  /** Stable step id, used in artifacts and checkpoints. */
  id: string;
  /** OpenCode agent id, e.g. "build", "plan", "reviewer". */
  agent: string;
  /** Built-in/per-step model override, below CLI and deus.json stepModels. */
  model?: string;
  /** Prompt template. Supports {task}, {prev}, {diff}. */
  task: string;
  /** Optional session-level permission overlay. */
  permissions?: PermissionRule[];
  /** Runner-owned override of the agent's workspace policy for this step. */
  workspace?: AgentWorkspace;
  /** Per-step timeout; falls back to the run-level timeout. */
  timeoutMs?: number;
  /** Run project checks after this step and retry on failure. */
  gate?: boolean;
  /** Fail the step when it produced no changes in the worktree. */
  requireChanges?: boolean;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface PermissionDecision {
  requestID: string;
  action: string;
  resources: string[];
  decision: "allow" | "deny";
  reason: string;
}

export interface CheckCommand {
  /** Stable name shown in artifacts, e.g. "test". */
  name: string;
  /** Shell command executed in the work directory. */
  command: string;
}

export interface CheckResult {
  name: string;
  command: string;
  status: "passed" | "failed" | "timedOut";
  exitCode: number | null;
  durationMs: number;
  output: string;
}

export interface GateResult {
  status: "passed" | "failed" | "skipped";
  checks: CheckResult[];
  durationMs: number;
  error?: string;
  /** Non-fatal notes, e.g. pre-existing failures kept from the baseline. */
  warnings?: string[];
  /** Result of the same checks on the untouched worktree. */
  baselineStatus?: "passed" | "failed" | "skipped";
  /** The run was interrupted while checks were running. */
  aborted?: boolean;
}

export interface StepExecution {
  stepId: string;
  agent: string;
  /** Orchestration role, when the step belongs to a stack phase. */
  role?: StackRole;
  /** Structured reviewer/verifier result, when the phase produces one. */
  verdict?: Verdict;
  /** Actual model used for this attempt. */
  model?: string;
  /** Session working directory when it differs from the run work dir. */
  cwd?: string;
  sessionID: string;
  status: "succeeded" | "failed";
  text: string;
  transcript: string;
  error?: string;
  tokens?: TokenUsage;
  cost?: number;
  costEstimated?: boolean;
  /** False when provider data and model price cannot establish this attempt's cost. */
  costKnown?: boolean;
  /** 1-based attempt number when the step runs behind a gate. */
  attempt?: number;
  /** Cost of the failed attempts that preceded this one. */
  priorCost?: number;
  /** Aggregate knowledge of all attempts carried into this one. */
  priorCostKnown?: boolean;
  /** The prompt call was started but its acceptance could not be confirmed. */
  deliveryUnknown?: boolean;
  /** Project checks that ran after this step. */
  gate?: GateResult;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  permissionDecisions: PermissionDecision[];
}

export interface PlanStep {
  id: string;
  agent: string;
  /** analyze is read-only, change allows edits and commands. */
  mode: "analyze" | "change";
  task: string;
}

export type DagJoin = "concat" | "synthesize";

export interface PlanNode {
  /** Stable node id, unique within the plan; used in artifacts and state. */
  id: string;
  /** OpenCode agent id. Optional for join:"concat" — that node is code-only. */
  agent?: string;
  /** analyze is read-only, change allows edits and commands. */
  mode: "analyze" | "change";
  /** Prompt task. Optional for join:"concat"; otherwise non-empty and <=4000 chars. */
  task?: string;
  /** Ids of parent nodes; order defines the parent context order. */
  dependsOn: string[];
  /** Required when dependsOn has >=2 entries, forbidden when fewer. */
  join?: DagJoin;
}

export interface DagPlan {
  goal: string;
  nodes: PlanNode[];
}

export type DagNodeStatus = "pending" | "succeeded" | "failed" | "blocked" | "interrupted";

export type ApplyStatus = "merged" | "branch" | "no-changes" | "skipped";

export interface ApplyResult {
  status: ApplyStatus;
  branch?: string;
  commit?: string;
  reason?: string;
  mergeCommand?: string;
  /** Agent session that resolved merge conflicts, if any. */
  resolution?: StepExecution;
  /** The run was interrupted before or after apply. */
  aborted?: boolean;
}

/**
 * Review-round binding of a run (SPEC «Интеграция с V2 runner»): the run is
 * pinned to one round packet. `card.json` stays the single writer of card
 * state; the packet lives next to the task dir, and resume refuses before any
 * step when the stored `packetSha256` no longer matches the packet bytes.
 */
export interface ReviewRoundBinding {
  /** Task directory owning `<taskDir>/review-rN/`. */
  taskDir: string;
  /** Round number pinned by the binding. */
  round: number;
  /** SHA-256 of the pinned `packet.md` bytes. */
  packetSha256: string;
  /** Round status recorded with the binding; `"bound"` unless provided. */
  status: string;
}

export interface RunState {
  version: 1;
  runId: string;
  projectDir: string;
  workDir: string;
  worktree: boolean;
  /** HEAD of the project when the worktree was created. */
  baseCommit?: string;
  /** Branch the main worktree was on when the run started. */
  baseBranch?: string;
  pipeline: string;
  task: string;
  model: string;
  /** The run model was chosen explicitly and must survive resume. */
  modelExplicit?: boolean;
  status: "running" | "waiting" | "blocked" | "succeeded" | "failed" | "interrupted";
  /** Present only for the role-based stack pipeline. */
  stack?: StackState;
  /** Present only for the conductor mode. */
  conductor?: ConductorState;
  /** Mission contract binding (version + body hash) attached to this run. */
  mission?: MissionBinding;
  /** Review-round binding; absent for runs without a review round. */
  reviewRound?: ReviewRoundBinding;
  error?: string;
  cost?: number;
  /** Aggregate cost knowledge across steps, planner and conflict resolution. */
  costKnown?: boolean;
  /** Checks on the untouched worktree, used to ignore pre-existing failures. */
  baseline?: GateResult;
  /** Plan produced by the planner; also used to rebuild steps on resume. */
  plan?: PlanStep[];
  /** DAG plan of a parallel fan-out run; node ids are the unit of state. */
  dag?: { goal: string; nodes: PlanNode[]; parallel: number };
  /** Per-node status keyed by node id; a missing key means pending. */
  nodeStatus?: Record<string, DagNodeStatus>;
  planner?: StepExecution;
  apply?: ApplyResult;
  createdAt: string;
  updatedAt: string;
  steps: StepExecution[];
}

export interface ExecutorInput {
  step: PipelineStepDef;
  prompt: string;
  runId: string;
  index: number;
  workDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface Executor {
  run(input: ExecutorInput): Promise<StepExecution>;
}
