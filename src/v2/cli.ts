import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { listAgentRefs, loadAgents, type AgentRef } from "./agents.ts";
import { applyRun } from "./apply.ts";
import {
  BoardError,
  openBoard,
  type Board,
  type BoardTask,
  type TaskFlow,
} from "./board.ts";
import {
  approveSpec,
  CardCheckpointError,
  CardConflictError,
  cardDirFor,
  readCard,
  updateCard,
  type CardSnapshot,
} from "./card-checkpoint.ts";
import {
  buildTeamGraph,
  projectGraph,
  renderGraphText,
  toBoardGraph,
  type GraphDiagnostic,
  type TeamGraph,
} from "./board-graph.ts";
import { listTeamTasks } from "./board-ready.ts";
import { createOpenCodeClient, createOpenCodeRuntime } from "./client.ts";
import { STACK_STEP_MODELS_IDS } from "./card-stack.ts";
import { loadConfig, resolveChecks, type DeusConfig } from "./config.ts";
import {
  assertContractsUnchanged,
  assertProjectContractForApply,
  CONDUCT_AGENT,
  CONDUCT_DEFAULT_MODEL,
  conductExitCode,
  conductorAnswerCommand,
  conductorResumeCommand,
  ContractChangedError,
  finalizeConductRun,
  interruptSessionStrict,
  isSessionGoneError,
  runConductor,
  suspendConductRun,
  validateConductorCheckpoint,
  type ConductAutonomy,
  type ConductorRuntime,
} from "./conduct.ts";
import { SessionExecutor } from "./executor.ts";
import { DEFAULT_HTTP_TIMEOUT_MS, withRequestDeadline } from "./http.ts";
import {
  applyModelProfile,
  assertModelRef,
  DEFAULT_MODEL_PROFILE,
  resolveStepModel,
  validateStepModels,
} from "./model.ts";
import { loadPolicy } from "./permissions.ts";
import { isCostKnown, isStepCostKnown, preflightCostCap } from "./pricing.ts";
import {
  isRunCostKnown,
  loadRunState,
  makeRunId,
  persistRunState,
  runDirFor,
  runPipeline,
  validateRunId,
  type PipelineProgress,
} from "./pipeline.ts";
import { parsePlanDocument, validateDagPlan } from "./pipeline-dag.ts";
import { generatePlan, planToSteps, type PlanAgent } from "./planner.ts";
import {
  applyPipelineAgents,
  assertPipelineAgentsAvailable,
  getPipeline,
  validatePipelineAgents,
} from "./pipelines.ts";
import { formatFanoutProgress } from "./fanout.ts";
import { PlanBoardError, runPlanBoardAdapter } from "./plan-board.ts";
import { formatPlanFanoutProgress } from "./plan-fanout.ts";
import { missingStackRoles, resolveStackAgents, STACK_ROLES } from "./roles.ts";
import { assertStackDocumentsUnchanged, runStack, type StackProgress } from "./stack.ts";
import {
  answerAfter,
  assistantText,
  createRunnerSession,
  findBoundaryById,
  followUp,
  listSessionMessages,
  readSessionBaseline,
  toTokens,
} from "./sessions.ts";
import { waitForSessionTurn } from "./session-watch.ts";
import { runSwarm, swarmExitCode, SwarmError, type SwarmLimits } from "./swarm.ts";
import {
  runCodingTeam,
  selectedStackTasks,
  stackModelFor,
  teamExitCode,
  TeamError,
  type TeamRunResult,
} from "./team.ts";
import { loadTeamRun, TeamRecordError, type TeamRunRecord } from "./team-state.ts";
import {
  isWakeDisabled,
  leadSessionFile,
  openWake,
  openWakeReadonly,
  registerLeadSession,
  runWave,
} from "./wake.ts";
import type { FinalGateVerdict } from "./final-gate.ts";
import { loadRegistry, agentModel, agentPolicies } from "./registry.ts";
import {
  approvalPathFor,
  loadMissionContract,
  parseMissionBinding,
  resolveMissionPath,
  type MissionContract,
} from "./mission.ts";
import type { ApplyResult, DagPlan, PipelineStepDef, PlanStep, RunState } from "./types.ts";
import { acquireProjectLock, RunBusyError } from "./lock.ts";
import {
  buildPruneSnapshot,
  deleteListedBranches,
  deleteListedWorktrees,
  selectPruneCandidates,
  withPruneLock,
  type PruneCandidate,
  type PruneSnapshot,
} from "./prune.ts";
import { prepareConductContext, prepareWorkdir, removeWorkdir } from "./worktree.ts";
import { freeze, ReviewRoundError, type RoundStatus } from "./review-round.ts";
import { packet } from "./review-round-packet.ts";
import { parseLaneClaim, record } from "./review-round-record.ts";
import { verify } from "./review-round-verify.ts";

const DEFAULT_MODEL = "opencode-go/hy4-flash-free#high";
const DEFAULT_TIMEOUT_SECONDS = 15 * 60;

export interface CliOptions {
  pipeline: string;
  pipelineExplicit: boolean;
  cwd: string;
  resume?: string;
  approveSpec: boolean;
  mission?: string;
  approveMission: boolean;
  model: string;
  modelExplicit: boolean;
  timeoutSeconds: number;
  timeoutExplicit: boolean;
  maxCost?: number;
  maxCostExplicit: boolean;
  noMaxCost: boolean;
  worktree: boolean;
  worktreeExplicit: boolean;
  merge: boolean;
  mergeExplicit: boolean;
  gate: boolean;
  baseline: boolean;
  baselineExplicit: boolean;
  policy?: string;
  cleanup: boolean;
  json: boolean;
  smoke: boolean;
  board: boolean;
  boardGraph: boolean;
  boardStatus?: string;
  boardMessage?: string;
  wake: boolean;
  wakeStatus: boolean;
  wakeRegister?: string;
  wakeMaxCost?: number;
  wakeMaxSteps?: number;
  wakeMaxWallMs?: number;
  wakeCoalesceMs?: number;
  boardTask?: string;
  boardFlow?: string;
  boardId?: string;
  boardTitle?: string;
  boardGoal?: string;
  boardDoneWhen?: string;
  boardTeam?: string;
  boardActor?: string;
  boardAssignee?: string;
  boardModel?: string;
  boardToken?: string;
  boardReason?: string;
  boardNote?: string;
  boardSummary?: string;
  boardGate?: string;
  boardExecutionRef?: string;
  boardPriority?: number;
  boardDependsOn?: string;
  teamAdd?: boolean;
  teamName?: string;
  teamGoal?: string;
  teamLead?: string;
  teamRun: boolean;
  teamParallel?: number;
  dagParallel?: number;
  teamMaxAttempts?: number;
  teamAutoLead: boolean;
  teamMaxRounds?: number;
  teamTasks?: string;
  teamKeepWorktrees: boolean;
  swarm: boolean;
  swarmAgents?: string;
  swarmMaxHandoffs?: number;
  swarmMaxIterations?: number;
  swarmExecutionTimeoutMs?: number;
  swarmNodeTimeoutMs?: number;
  direct: boolean;
  agent?: string;
  conduct: boolean;
  autonomy: ConductAutonomy;
  autonomyExplicit: boolean;
  answer?: string;
  planOnly: boolean;
  fromPlan?: string;
  boardFromPlan?: string;
  prune: boolean;
  olderThan?: string;
  olderThanExplicit: boolean;
  pruneDryRun: boolean;
  pruneDryRunExplicit: boolean;
  pruneToken?: string;
  pruneTokenExplicit: boolean;
  reviewCommand?: ReviewCommand;
  taskDir?: string;
  /** Raw `--round` value; parsed to a positive integer at dispatch time. */
  round?: string;
  target?: string;
  paths?: string[];
  ownerContinue?: string;
  file?: string;
  methodBaseline?: string;
  lanes?: string[];
  head?: string;
  diffFile?: string;
  status?: string;
  laneSpecs?: string[];
  unavailableLanes?: string[];
  /** Long flags seen on the command line, for the review-subcommand allowlist. */
  seenFlags?: string[];
  /** Parse-level argument error deferred for a review subcommand (F8), so the
   * review dispatcher can exit with JSON on stdout instead of stderr. */
  reviewParseError?: CliInputError;
  task: string;
}

function printHelp(): void {
  console.log(`Deus V2 runner

Usage:
  node --import tsx src/v2/cli.ts [options] "task"
  node --import tsx src/v2/cli.ts --smoke
  node --import tsx src/v2/cli.ts --board --cwd <project>
  node --import tsx src/v2/cli.ts --board-task set-flow --board-id bt-… --board-flow session --cwd <project>
  node --import tsx src/v2/cli.ts --wake --cwd <project>
  node --import tsx src/v2/cli.ts --wake-status --cwd <project>
  node --import tsx src/v2/cli.ts --plan-only "task"
  node --import tsx src/v2/cli.ts --from-plan plan.json "task"
  node --import tsx src/v2/cli.ts --swarm --cwd <project> "investigate ..."
  node --import tsx src/v2/cli.ts --pipeline stack "task"
  node --import tsx src/v2/cli.ts --cwd <project> --pipeline stack --resume <runId> [--approve-spec]
  node --import tsx src/v2/cli.ts --cwd <project> --conduct "<task>"
  node --import tsx src/v2/cli.ts --cwd <project> --conduct --resume <runId>
  node --import tsx src/v2/cli.ts --cwd <project> --answer "<text>" --run <runId>

Review round commands:
  freeze    --task-dir <dir> --round <n> --target <repo> [--paths p1,p2,...] [--owner-continue "<decision>"]
  packet    --task-dir <dir> --round <n> --file <packet.md> [--method-baseline <dir>] [--lanes id1,id2,...]
  verify    --task-dir <dir> --round <n> [--head <sha>] [--diff-file <path>] [--paths p1,p2,...]
  record    --task-dir <dir> --round <n> --status accepted|needs_changes|incomplete
                          --lane <lane>:<status>:<result>[:<meta>] ... [--unavailable <lane> ...]

  Each review command prints one compact JSON object {ok, ...} on stdout:
  exit 0 on success, exit 1 on any refusal (fail-closed). --lane, --unavailable
  and --paths repeat and accept comma-separated values.

Options:
  --pipeline <name>    Pipeline: build, fix, audit, auto, stack (default: build)
  --direct             Run one agent on the task (no pipeline)
  --agent <id>         Agent for --direct; fallback for team tasks (default: build)
  --cwd <path>         Project directory (default: current directory)
  --resume <runId>     Resume a checkpointed run (--pipeline stack or --team-run)
  --run <runId>        Alias of --resume (conduct mode spelling)
  --conduct            Conductor mode: an LLM route driver over runner-owned tools
  --autonomy <level>   strict|balanced|auto for --conduct (default: auto); class 1 always waits
  --answer <text>      Deliver a human answer to a waiting conduct run (needs --run)
  --approve-spec       Approve the current SPEC.md and resume a stack run
  --mission <path>     Mission contract for the auto pipeline (relative to --cwd)
  --approve-mission    Approve the current mission contract and resume an auto run
  --plan-only          Ask the planner for a plan and exit
  --from-plan <file>   Run a plan produced by --plan-only
  --dag-parallel <n>   Nodes at once for a DAG --from-plan plan (default: 3, max 5)
  --board-from-plan <file>
                        Create the --team-name team's board tasks from a stack plan and exit
  --board              Print the task board and exit (read-only)
  --board-graph        Print the team task graph and exit (read-only)
  --board-status <csv> Filter --board-graph by task statuses (comma-separated)
  --board-team <name>  Filter --board-graph by team name
  --board-message <text> Add a human note to a task (needs --board-id, --board-actor)
  --wake               Deliver one wave of pending wake events and exit
  --wake-status        Print the wake outbox and exit (read-only)
  --team-add           Create a team (--team-name, --team-goal, --team-lead)
  --team-run           Run the team's ready tasks; --resume continues a run
  --team-parallel <n>  Agents at once for --team-run (default: 3, max 8)
  --team-tasks <ids>   Comma-separated board task ids for --team-run
  --team-max-attempts <n> Attempts before a task is blocked (default: 3)
  --team-auto-lead     Let a tool-less advisor return failed tasks with a note
  --team-max-rounds <n> Pools per auto-lead run, 1..9 (default: --team-max-attempts)
  --team-keep-worktrees Keep worktrees and branches after a successful merge
  --swarm              Read-only bounded swarm investigation; --agent is the entry
  --swarm-agents <ids> Comma-separated handoff allowlist (default: entry agent)
  --swarm-max-handoffs <n> Handoffs before the swarm stops (default: 3)
  --swarm-max-iterations <n> Nodes before the swarm stops (default: 8)
  --swarm-execution-timeout <s> Whole-swarm deadline (default: 900)
  --swarm-node-timeout <s> Per-agent deadline (default: 120)
  --board-task <act>   Board mutation: add|set-flow|claim|start|submit|accept|rework|retry|block|cancel|await-spec|spec-ready|reset-stack
  --board-task cancel  Stack card in claimed/running/review; running needs owner claim or lead and stops at the next safe boundary
  --board-flow <flow>  Task flow for add|set-flow: session|stack|stack_strict
                       Stack flow reconciles card cost; maxCost is a stop threshold, not a hard cap
  --board-id <id>      Task id for --board-task
  --board-actor <name> Who performs the mutation (default: main)
  --board-assignee <name> Optional assignee for "add" (default: unassigned)
  --board-model <ref>  Optional per-task model for "add", e.g. provider/model#variant
  --board-title/--board-goal/--board-done-when/--board-team  Fields for "add"
  --board-token <tok>  Claim token for start|submit|block|cancel
  --board-execution-ref <ref>  run-…/step-id for "start"
  --board-summary <text> / --board-gate <passed|failed|skipped>  For "submit"
  --board-reason <text> / --board-note <text>  For "block" / "await-spec" / "rework"
  --board-depends-on <ids> / --board-priority <n>  For "add".
  --wake-register <id> Record the team lead's session for wake delivery
  --wake-max-cost <usd>  Soft per-wave ceiling on reconciled cost (default: 1.00)
  --wake-max-steps <n>   Hard wave ceiling on delivered messages (default: 20)
  --wake-max-wall-ms <ms> Hard wave ceiling on wall clock (default: 1800000)
  --wake-coalesce-ms <ms> Coalesce events per recipient (0 disables, default: 30000)
  --model <ref>        provider/model#variant (default: ${DEFAULT_MODEL})
  --timeout <seconds>  Per-step timeout (default: ${DEFAULT_TIMEOUT_SECONDS})
  --max-cost <usd>     Stop before new work at the cap; fail if known spend exceeds it
  --no-max-cost        Explicitly disable maxCost from deus.json or --max-cost
  --policy <file>      JSON permission policy
  --no-worktree        Run in the project directory instead of a git worktree
  --worktree           Force a git worktree even if deus.json disables it
  --no-gate            Do not run project checks
  --no-baseline        Do not compare checks with the untouched worktree
  --baseline           Force baseline comparison even if deus.json disables it
  --merge              Merge a successful run (default)
  --no-merge           Keep the deus/run-* branch without merging
  --cleanup            Remove the worktree after a successful run
  --json               Print the final run state as JSON
  --smoke              Check service, model and session flow without a project
  --prune              List old worktrees and merged deus/* branches, then exit (dry-run by default)
  --older-than <N[smhd]>  Age threshold for --prune (default: 30d); with --prune-token it deletes
  --dry-run            With --prune, only list candidates and print a prune-token (never deletes)
  --prune-token <tok>  Token printed by a --prune dry-run; required to delete
  --help               Show this help

Exit codes:
  0  success (merged, no changes, or intentionally left in a branch)
  2  human checkpoint: SPEC approval, blocked stack, or pending merge
  1  failed or interrupted
`);
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    pipeline: "build",
    pipelineExplicit: false,
    cwd: process.cwd(),
    approveSpec: false,
    approveMission: false,
    model: DEFAULT_MODEL,
    modelExplicit: false,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    timeoutExplicit: false,
    maxCostExplicit: false,
    noMaxCost: false,
    worktree: true,
    worktreeExplicit: false,
    merge: true,
    mergeExplicit: false,
    gate: true,
    baseline: true,
    baselineExplicit: false,
    cleanup: false,
    json: false,
    smoke: false,
    board: false,
    boardGraph: false,
    wake: false,
    wakeStatus: false,
    boardActor: "main",
    teamRun: false,
    teamKeepWorktrees: false,
    teamAutoLead: false,
    swarm: false,
    direct: false,
    conduct: false,
    autonomy: "auto",
    autonomyExplicit: false,
    planOnly: false,
    prune: false,
    olderThanExplicit: false,
    pruneDryRun: false,
    pruneDryRunExplicit: false,
    pruneTokenExplicit: false,
    task: "",
  };

  const positional: string[] = [];
  // Every long flag seen on the command line, for explicit-presence guards
  // (the --prune allowlist must catch e.g. `--pipeline build` even though
  // "build" is also the default value).
  const seenFlags = new Set<string>();
  // --run is an alias of --resume: one field, two spellings.
  let resumeFlag: string | undefined;
  let runFlag: string | undefined;

  // F8 (SPEC "Команды и правила fail-closed"): a parse-level argument error on
  // a review subcommand (unknown flag, missing value, invalid shared-flag
  // value) is deferred onto the options so the review dispatcher exits with
  // compact JSON on stdout. Every other command keeps throwing to stderr.
  let deferredParseError: CliInputError | undefined;
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (typeof arg === "string" && arg.startsWith("--") && arg !== "--") {
        seenFlags.add(arg);
      }
      const next = (): string => {
        const value = argv[++i];
        if (value === undefined) throw new CliInputError(`missing value for ${arg}`);
        return value;
      };

      switch (arg) {
        case "--help":
        case "-h":
          printHelp();
          process.exit(0);
        case "--pipeline":
          options.pipeline = next();
          options.pipelineExplicit = true;
          break;
        case "--cwd":
          options.cwd = path.resolve(next());
          break;
        case "--resume":
          options.resume = next();
          resumeFlag = options.resume;
          break;
        case "--run":
          options.resume = next();
          runFlag = options.resume;
          break;
        case "--conduct":
          options.conduct = true;
          break;
        case "--autonomy": {
          const value = next();
          if (value !== "strict" && value !== "balanced" && value !== "auto") {
            throw new CliInputError("--autonomy must be strict, balanced or auto");
          }
          options.autonomy = value;
          options.autonomyExplicit = true;
          break;
        }
        case "--answer":
          options.answer = next();
          break;
        case "--approve-spec":
          options.approveSpec = true;
          break;
        case "--mission":
          options.mission = next();
          break;
        case "--approve-mission":
          options.approveMission = true;
          break;
        case "--model":
          options.model = next();
          options.modelExplicit = true;
          break;
        case "--timeout":
          options.timeoutSeconds = Number(next());
          if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0) {
            throw new CliInputError("--timeout must be a positive number of seconds");
          }
          options.timeoutExplicit = true;
          break;
        case "--max-cost":
          options.maxCost = Number(next());
          if (!Number.isFinite(options.maxCost) || options.maxCost < 0) {
            throw new CliInputError("--max-cost must be a non-negative number");
          }
          options.maxCostExplicit = true;
          break;
        case "--no-max-cost":
          options.noMaxCost = true;
          break;
        case "--policy":
          options.policy = path.resolve(next());
          break;
        case "--no-worktree":
          options.worktree = false;
          options.worktreeExplicit = true;
          break;
        case "--worktree":
          options.worktree = true;
          options.worktreeExplicit = true;
          break;
        case "--no-gate":
          options.gate = false;
          break;
        case "--no-baseline":
          options.baseline = false;
          options.baselineExplicit = true;
          break;
        case "--baseline":
          options.baseline = true;
          options.baselineExplicit = true;
          break;
        case "--merge":
          options.merge = true;
          options.mergeExplicit = true;
          break;
        case "--no-merge":
          options.merge = false;
          options.mergeExplicit = true;
          break;
        case "--cleanup":
          options.cleanup = true;
          break;
        case "--json":
          options.json = true;
          break;
        case "--smoke":
          options.smoke = true;
          break;
        case "--board":
          options.board = true;
          break;
        case "--board-graph":
          options.boardGraph = true;
          break;
        case "--board-status":
          options.boardStatus = next();
          break;
        case "--board-message":
          options.boardMessage = next();
          break;
        case "--wake":
          options.wake = true;
          break;
        case "--board-task":
          options.boardTask = next();
          break;
        case "--board-flow":
          options.boardFlow = next();
          break;
        case "--board-id":
          options.boardId = next();
          break;
        case "--board-title":
          options.boardTitle = next();
          break;
        case "--board-goal":
          options.boardGoal = next();
          break;
        case "--board-done-when":
          options.boardDoneWhen = next();
          break;
        case "--board-team":
          options.boardTeam = next();
          break;
        case "--board-actor":
          options.boardActor = next();
          break;
        case "--board-assignee":
          options.boardAssignee = next();
          break;
        case "--board-model":
          options.boardModel = next();
          break;
        case "--board-token":
          options.boardToken = next();
          break;
        case "--board-reason":
          options.boardReason = next();
          break;
        case "--board-note":
          options.boardNote = next();
          break;
        case "--board-summary":
          options.boardSummary = next();
          break;
        case "--board-gate":
          options.boardGate = next();
          break;
        case "--board-execution-ref":
          options.boardExecutionRef = next();
          break;
        case "--board-priority":
          options.boardPriority = Number(next());
          if (!Number.isInteger(options.boardPriority)) {
            throw new CliInputError("--board-priority must be an integer");
          }
          break;
        case "--board-depends-on":
          options.boardDependsOn = next();
          break;
        case "--team-add":
          options.teamAdd = true;
          break;
        case "--team-run":
          options.teamRun = true;
          break;
        case "--team-parallel":
          options.teamParallel = Number(next());
          if (!Number.isInteger(options.teamParallel) || options.teamParallel < 1) {
            throw new CliInputError("--team-parallel must be a positive integer");
          }
          break;
        case "--dag-parallel":
          options.dagParallel = Number(next());
          if (
            !Number.isInteger(options.dagParallel) ||
            options.dagParallel < 1 ||
            options.dagParallel > 5
          ) {
            throw new CliInputError("--dag-parallel must be an integer between 1 and 5");
          }
          break;
        case "--team-tasks":
          options.teamTasks = next();
          break;
        case "--team-max-attempts":
          options.teamMaxAttempts = Number(next());
          if (!Number.isInteger(options.teamMaxAttempts) || options.teamMaxAttempts < 1) {
            throw new CliInputError("--team-max-attempts must be a positive integer");
          }
          break;
        case "--team-auto-lead":
          options.teamAutoLead = true;
          break;
        case "--team-max-rounds":
          options.teamMaxRounds = Number(next());
          if (
            !Number.isInteger(options.teamMaxRounds) ||
            options.teamMaxRounds < 1 ||
            options.teamMaxRounds > 9
          ) {
            throw new CliInputError("--team-max-rounds must be an integer between 1 and 9");
          }
          break;
        case "--team-keep-worktrees":
          options.teamKeepWorktrees = true;
          break;
        case "--swarm":
          options.swarm = true;
          break;
        case "--swarm-agents":
          options.swarmAgents = next();
          break;
        case "--swarm-max-handoffs":
          options.swarmMaxHandoffs = Number(next());
          if (!Number.isInteger(options.swarmMaxHandoffs) || options.swarmMaxHandoffs < 1) {
            throw new CliInputError("--swarm-max-handoffs must be a positive integer");
          }
          break;
        case "--swarm-max-iterations":
          options.swarmMaxIterations = Number(next());
          if (!Number.isInteger(options.swarmMaxIterations) || options.swarmMaxIterations < 1) {
            throw new CliInputError("--swarm-max-iterations must be a positive integer");
          }
          break;
        case "--swarm-execution-timeout":
          options.swarmExecutionTimeoutMs = Number(next()) * 1_000;
          if (
            !Number.isInteger(options.swarmExecutionTimeoutMs) ||
            options.swarmExecutionTimeoutMs < 1
          ) {
            throw new CliInputError("--swarm-execution-timeout must be a positive number of seconds");
          }
          break;
        case "--swarm-node-timeout":
          options.swarmNodeTimeoutMs = Number(next()) * 1_000;
          if (!Number.isInteger(options.swarmNodeTimeoutMs) || options.swarmNodeTimeoutMs < 1) {
            throw new CliInputError("--swarm-node-timeout must be a positive number of seconds");
          }
          break;
        case "--team-name":
          options.teamName = next();
          break;
        case "--team-goal":
          options.teamGoal = next();
          break;
        case "--team-lead":
          options.teamLead = next();
          break;
        case "--wake-status":
          options.wakeStatus = true;
          break;
        case "--wake-register":
          options.wakeRegister = next();
          break;
        case "--wake-max-cost":
          options.wakeMaxCost = Number(next());
          if (!Number.isFinite(options.wakeMaxCost) || options.wakeMaxCost < 0) {
            throw new CliInputError("--wake-max-cost must be a non-negative number");
          }
          break;
        case "--wake-max-steps":
          options.wakeMaxSteps = Number(next());
          if (!Number.isInteger(options.wakeMaxSteps) || options.wakeMaxSteps <= 0) {
            throw new CliInputError("--wake-max-steps must be a positive integer");
          }
          break;
        case "--wake-max-wall-ms":
          options.wakeMaxWallMs = Number(next());
          if (!Number.isFinite(options.wakeMaxWallMs) || options.wakeMaxWallMs <= 0) {
            throw new CliInputError("--wake-max-wall-ms must be a positive number");
          }
          break;
        case "--wake-coalesce-ms":
          options.wakeCoalesceMs = Number(next());
          if (!Number.isFinite(options.wakeCoalesceMs) || options.wakeCoalesceMs < 0) {
            throw new CliInputError("--wake-coalesce-ms must be a non-negative number");
          }
          break;
        case "--direct":
          options.direct = true;
          break;
        case "--agent":
          options.agent = next();
          break;
        case "--plan-only":
          options.planOnly = true;
          break;
        case "--from-plan":
          options.fromPlan = path.resolve(next());
          break;
        case "--board-from-plan":
          options.boardFromPlan = path.resolve(next());
          break;
        case "--prune":
          options.prune = true;
          break;
        case "--older-than":
          options.olderThan = next();
          options.olderThanExplicit = true;
          break;
        case "--dry-run":
          options.pruneDryRun = true;
          options.pruneDryRunExplicit = true;
          break;
        case "--prune-token":
          options.pruneToken = next();
          options.pruneTokenExplicit = true;
          break;
        case "--task-dir":
          options.taskDir = next();
          break;
        case "--round":
          options.round = next();
          break;
        case "--target":
          options.target = next();
          break;
        case "--paths":
          options.paths = appendCsv(options.paths, next());
          break;
        case "--owner-continue":
          options.ownerContinue = next();
          break;
        case "--file":
          options.file = next();
          break;
        case "--method-baseline":
          options.methodBaseline = next();
          break;
        case "--lanes":
          options.lanes = appendCsv(options.lanes, next());
          break;
        case "--head":
          options.head = next();
          break;
        case "--diff-file":
          options.diffFile = next();
          break;
        case "--status":
          options.status = next();
          break;
        case "--lane":
          (options.laneSpecs ??= []).push(next());
          break;
        case "--unavailable":
          (options.unavailableLanes ??= []).push(next());
          break;
        case "--":
          positional.push(...argv.slice(i + 1));
          i = argv.length;
          break;
        default:
          if (arg.startsWith("-")) throw new CliInputError(`unknown option: ${arg}`);
          if (positional.length === 0 && (REVIEW_COMMANDS as readonly string[]).includes(arg)) {
            // Top-level review-round subcommand; the flags above fill its options.
            options.reviewCommand = arg as ReviewCommand;
            break;
          }
          positional.push(arg);
      }
    }
  } catch (error) {
    if (!(error instanceof CliInputError) || options.reviewCommand === undefined) throw error;
    deferredParseError = error;
  }

  options.task = positional.join(" ").trim();
  if (options.reviewCommand !== undefined) {
    // Review subcommands carry their own flags plus --cwd only. Validation
    // happens in runReviewRound so every refusal can exit as JSON on stdout.
    options.seenFlags = [...seenFlags];
    options.reviewParseError = deferredParseError;
    return options;
  }
  if (resumeFlag !== undefined && runFlag !== undefined && resumeFlag !== runFlag) {
    throw new CliInputError("--run and --resume must name the same run");
  }
  if (options.answer !== undefined) {
    if (options.answer.trim().length === 0) {
      throw new CliInputError("--answer must not be empty");
    }
    if (options.resume === undefined) {
      throw new CliInputError("--answer requires --run <runId> (or --resume)");
    }
  }
  if (options.conduct) {
    const together: Array<[boolean, string]> = [
      [options.pipelineExplicit, "--pipeline"],
      [options.direct, "--direct"],
      [options.agent !== undefined, "--agent"],
      [options.fromPlan !== undefined, "--from-plan"],
      [options.planOnly, "--plan-only"],
      [options.teamRun, "--team-run"],
      [options.teamAdd === true, "--team-add"],
      [options.swarm, "--swarm"],
      [options.board, "--board"],
      [options.boardGraph, "--board-graph"],
      [options.boardTask !== undefined, "--board-task"],
      [options.boardMessage !== undefined, "--board-message"],
      [options.boardFromPlan !== undefined, "--board-from-plan"],
      [options.wake, "--wake"],
      [options.wakeStatus, "--wake-status"],
      [options.wakeRegister !== undefined, "--wake-register"],
      [options.smoke, "--smoke"],
      [options.prune, "--prune"],
      [options.mission !== undefined, "--mission"],
    ];
    for (const [present, flag] of together) {
      if (present) throw new CliInputError(`--conduct cannot be combined with ${flag}`);
    }
  }
  // --prune allowlist (PLAN I6, S2-2/R3-4): with --prune only --cwd, --prune,
  // --older-than, --dry-run and --prune-token may be seen (--help/-h exits
  // inside the switch above). Detection is by seen flags, never by values
  // against defaults. ADR pin 1 (no session factory): --service-url is
  // deliberately absent from this parser, so it stays an unknown option in
  // both combinations.
  if (options.prune) {
    const allowed = new Set(["--cwd", "--prune", "--older-than", "--dry-run", "--prune-token"]);
    for (const flag of seenFlags) {
      if (!allowed.has(flag)) {
        throw new CliInputError(`--prune cannot be combined with ${flag}`);
      }
    }
    if (options.task.length > 0) {
      throw new CliInputError("--prune cannot be combined with a positional task");
    }
  } else {
    for (const flag of ["--older-than", "--dry-run", "--prune-token"]) {
      if (seenFlags.has(flag)) {
        throw new CliInputError(`${flag} requires --prune`);
      }
    }
  }
  if (options.wake && options.wakeRegister !== undefined) {
    throw new CliInputError("--wake-register cannot be combined with --wake");
  }
  if (options.board && options.boardTask !== undefined) {
    throw new CliInputError("--board cannot be combined with --board-task");
  }
  if (options.boardGraph) {
    const together: Array<[boolean, string]> = [
      [options.mission !== undefined, "--mission"],
      [options.approveMission, "--approve-mission"],
      [options.board, "--board"],
      [options.boardTask !== undefined, "--board-task"],
      [options.boardMessage !== undefined, "--board-message"],
      [options.teamRun, "--team-run"],
      [options.wake, "--wake"],
      [options.wakeStatus, "--wake-status"],
      [options.wakeRegister !== undefined, "--wake-register"],
      [options.swarm, "--swarm"],
    ];
    for (const [present, flag] of together) {
      if (present) throw new CliInputError(`--board-graph cannot be combined with ${flag}`);
    }
    for (const status of splitCsv(options.boardStatus)) {
      if (!BOARD_GRAPH_STATUSES.includes(status)) {
        throw new CliInputError(`--board-status: unknown status "${status}"`);
      }
    }
  } else if (options.boardStatus !== undefined) {
    throw new CliInputError("--board-status is only valid with --board-graph");
  }
  if (options.boardMessage !== undefined) {
    const together: Array<[boolean, string]> = [
      [options.mission !== undefined, "--mission"],
      [options.approveMission, "--approve-mission"],
      [options.board, "--board"],
      [options.boardTask !== undefined, "--board-task"],
      [options.teamRun, "--team-run"],
      [options.wake, "--wake"],
      [options.wakeStatus, "--wake-status"],
      [options.wakeRegister !== undefined, "--wake-register"],
      [options.swarm, "--swarm"],
    ];
    for (const [present, flag] of together) {
      if (present) throw new CliInputError(`--board-message cannot be combined with ${flag}`);
    }
    if (options.boardMessage.trim().length === 0) {
      throw new CliInputError("--board-message must not be empty");
    }
    if (options.boardId === undefined || options.boardId.trim().length === 0) {
      throw new CliInputError("--board-message requires --board-id");
    }
  }
  if (options.teamAdd && options.boardTask !== undefined) {
    throw new CliInputError("--team-add cannot be combined with --board-task");
  }
  if (options.teamAdd && options.board) {
    throw new CliInputError("--team-add cannot be combined with --board");
  }
  if (options.boardTask !== undefined && options.task.length > 0) {
    throw new CliInputError("--board-task does not take a positional task");
  }
  if (options.smoke && options.boardTask !== undefined) {
    throw new CliInputError("--smoke cannot be combined with --board-task");
  }
  if (options.smoke && options.mission !== undefined) {
    throw new CliInputError("--smoke cannot be combined with --mission");
  }
  if (options.smoke && options.approveMission) {
    throw new CliInputError("--smoke cannot be combined with --approve-mission");
  }
  if (options.boardTask !== undefined) {
    const together: Array<[boolean, string]> = [
      [options.mission !== undefined, "--mission"],
      [options.approveMission, "--approve-mission"],
      [options.wake, "--wake"],
      [options.wakeStatus, "--wake-status"],
      [options.wakeRegister !== undefined, "--wake-register"],
    ];
    for (const [present, flag] of together) {
      if (present) throw new CliInputError(`--board-task cannot be combined with ${flag}`);
    }
  }
  if (options.boardFlow !== undefined) {
    if (options.boardTask !== "add" && options.boardTask !== "set-flow") {
      throw new CliInputError("--board-flow is only valid with --board-task add or set-flow");
    }
    if (!["session", "stack", "stack_strict"].includes(options.boardFlow)) {
      throw new CliInputError("--board-flow must be session, stack or stack_strict");
    }
  }
  if (options.teamRun) {
    const together: Array<[boolean, string]> = [
      [options.mission !== undefined, "--mission"],
      [options.approveMission, "--approve-mission"],
      [options.teamAdd === true, "--team-add"],
      [options.board, "--board"],
      [options.boardTask !== undefined, "--board-task"],
      [options.boardMessage !== undefined, "--board-message"],
      [options.wake, "--wake"],
      [options.wakeStatus, "--wake-status"],
      [options.wakeRegister !== undefined, "--wake-register"],
      [options.smoke, "--smoke"],
      [options.planOnly, "--plan-only"],
      [options.fromPlan !== undefined, "--from-plan"],
      [options.approveSpec, "--approve-spec"],
      [options.task.length > 0, "a positional task"],
      [!options.gate, "--no-gate"],
      [options.mergeExplicit, "--merge/--no-merge"],
      [options.worktreeExplicit, "--worktree/--no-worktree"],
      [options.baselineExplicit, "--baseline/--no-baseline"],
      [options.pipelineExplicit, "--pipeline"],
      [options.direct, "--direct"],
      [options.cleanup, "--cleanup"],
      [options.json, "--json"],
    ];
    for (const [present, flag] of together) {
      if (present) {
        throw new CliInputError(`--team-run cannot be combined with ${flag}`);
      }
    }
    if (options.teamName === undefined) {
      throw new CliInputError("--team-run requires --team-name");
    }
    if (options.teamParallel !== undefined && options.teamParallel > 8) {
      throw new CliInputError("--team-parallel must not exceed 8");
    }
    if (options.teamMaxRounds !== undefined && !options.teamAutoLead) {
      throw new CliInputError("--team-max-rounds requires --team-auto-lead");
    }
  }
  if (options.boardFromPlan !== undefined) {
    const together: Array<[boolean, string]> = [
      [options.mission !== undefined, "--mission"],
      [options.approveMission, "--approve-mission"],
      [options.teamRun, "--team-run"],
      [options.teamAdd === true, "--team-add"],
      [options.board, "--board"],
      [options.boardGraph, "--board-graph"],
      [options.boardTask !== undefined, "--board-task"],
      [options.resume !== undefined, "--resume"],
      [options.fromPlan !== undefined, "--from-plan"],
      [options.pipelineExplicit, "--pipeline"],
      [options.smoke, "--smoke"],
      [options.task.length > 0, "a positional task"],
    ];
    for (const [present, flag] of together) {
      if (present) throw new CliInputError(`--board-from-plan cannot be combined with ${flag}`);
    }
    if (options.teamName === undefined) {
      throw new CliInputError("--board-from-plan requires --team-name");
    }
  }
  if (!options.teamRun) {
    const strays: Array<[boolean, string]> = [
      [options.teamTasks !== undefined, "--team-tasks"],
      [options.teamMaxAttempts !== undefined, "--team-max-attempts"],
      [options.teamAutoLead, "--team-auto-lead"],
      [options.teamMaxRounds !== undefined, "--team-max-rounds"],
      [options.teamParallel !== undefined, "--team-parallel"],
      [options.teamKeepWorktrees, "--team-keep-worktrees"],
    ];
    for (const [present, flag] of strays) {
      if (present) throw new CliInputError(`${flag} is only valid with --team-run`);
    }
  }
  // `--board-from-plan` carries the required `--team-name` of its own, so the
  // stray guard below must not reject it.
  if (!options.teamRun && options.teamAdd !== true && options.boardFromPlan === undefined) {
    const strays: Array<[boolean, string]> = [
      [options.teamName !== undefined, "--team-name"],
      [options.teamGoal !== undefined, "--team-goal"],
      [options.teamLead !== undefined, "--team-lead"],
    ];
    for (const [present, flag] of strays) {
      if (present) throw new CliInputError(`${flag} is only valid with --team-add or --team-run`);
    }
  }
  if (options.swarm) {
    const together: Array<[boolean, string]> = [
      [options.mission !== undefined, "--mission"],
      [options.approveMission, "--approve-mission"],
      [options.resume !== undefined, "--resume"],
      [options.approveSpec, "--approve-spec"],
      [options.teamRun, "--team-run"],
      [options.teamAdd === true, "--team-add"],
      [options.board, "--board"],
      [options.boardTask !== undefined, "--board-task"],
      [options.boardMessage !== undefined, "--board-message"],
      [options.wake, "--wake"],
      [options.wakeStatus, "--wake-status"],
      [options.wakeRegister !== undefined, "--wake-register"],
      [options.smoke, "--smoke"],
      [options.planOnly, "--plan-only"],
      [options.fromPlan !== undefined, "--from-plan"],
      [options.direct, "--direct"],
      [options.pipelineExplicit, "--pipeline"],
      [options.worktreeExplicit, "--worktree/--no-worktree"],
      [options.mergeExplicit, "--merge/--no-merge"],
      [options.baselineExplicit, "--baseline/--no-baseline"],
      [options.timeoutExplicit, "--timeout (use --swarm-node-timeout)"],
      [options.cleanup, "--cleanup"],
      [options.json, "--json"],
      [!options.gate, "--no-gate"],
    ];
    for (const [present, flag] of together) {
      if (present) throw new CliInputError(`--swarm cannot be combined with ${flag}`);
    }
    if (options.swarmAgents !== undefined) {
      const agents = options.swarmAgents
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      if (agents.length === 0) {
        throw new CliInputError("--swarm-agents must list at least one agent id");
      }
    }
  } else {
    const strays: Array<[boolean, string]> = [
      [options.swarmAgents !== undefined, "--swarm-agents"],
      [options.swarmMaxHandoffs !== undefined, "--swarm-max-handoffs"],
      [options.swarmMaxIterations !== undefined, "--swarm-max-iterations"],
      [options.swarmExecutionTimeoutMs !== undefined, "--swarm-execution-timeout"],
      [options.swarmNodeTimeoutMs !== undefined, "--swarm-node-timeout"],
    ];
    for (const [present, flag] of strays) {
      if (present) throw new CliInputError(`${flag} is only valid with --swarm`);
    }
  }
  if (options.teamRun && options.teamTasks !== undefined) {
    const ids = options.teamTasks
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    if (ids.length === 0) {
      throw new CliInputError("--team-tasks must list at least one board task id");
    }
  }
  if (options.approveSpec && !options.resume) {
    throw new CliInputError("--approve-spec requires --resume");
  }
  if (options.approveMission && !options.resume) {
    throw new CliInputError("--approve-mission requires --resume");
  }
  {
    const earlyMode =
      options.smoke ||
      options.swarm ||
      options.teamRun ||
      options.teamAdd === true ||
      options.board ||
      options.boardGraph ||
      options.boardTask !== undefined ||
      options.boardMessage !== undefined ||
      options.boardFromPlan !== undefined ||
      options.wake ||
      options.wakeStatus ||
      options.wakeRegister !== undefined ||
      options.planOnly;
    const explicitNonAuto = options.pipelineExplicit && options.pipeline !== "auto";
    if (options.mission !== undefined && (earlyMode || explicitNonAuto)) {
      throw new CliInputError("--mission is only valid with the auto pipeline");
    }
    if (options.approveMission && (earlyMode || explicitNonAuto)) {
      throw new CliInputError("--approve-mission is only valid with the auto pipeline");
    }
  }
  if (options.pipeline === "stack") {
    const together: Array<[boolean, string]> = [
      [options.planOnly, "--plan-only"],
      [options.fromPlan !== undefined, "--from-plan"],
      [options.direct, "--direct"],
      [options.agent !== undefined, "--agent"],
    ];
    for (const [present, flag] of together) {
      if (present) throw new CliInputError(`--pipeline stack cannot be combined with ${flag}`);
    }
  }
  // --dag-parallel only applies to a DAG --from-plan run (SPEC D5): a resumed
  // DAG run keeps the parallel recorded in its checkpoint.
  if (options.dagParallel !== undefined) {
    if (options.resume !== undefined) {
      throw new CliInputError(
        "--dag-parallel is not valid with --resume (a DAG resume keeps its parallel)",
      );
    }
    if (options.fromPlan === undefined) {
      throw new CliInputError("--dag-parallel requires --from-plan with a DAG plan");
    }
  }
  {
    const reviewStrays: Array<[boolean, string]> = [
      [options.taskDir !== undefined, "--task-dir"],
      [options.round !== undefined, "--round"],
      [options.target !== undefined, "--target"],
      [options.paths !== undefined, "--paths"],
      [options.ownerContinue !== undefined, "--owner-continue"],
      [options.file !== undefined, "--file"],
      [options.methodBaseline !== undefined, "--method-baseline"],
      [options.lanes !== undefined, "--lanes"],
      [options.head !== undefined, "--head"],
      [options.diffFile !== undefined, "--diff-file"],
      [options.status !== undefined, "--status"],
      [options.laneSpecs !== undefined, "--lane"],
      [options.unavailableLanes !== undefined, "--unavailable"],
    ];
    for (const [present, flag] of reviewStrays) {
      if (present) {
        throw new CliInputError(
          `${flag} is only valid with a review-round subcommand (freeze, packet, verify, record)`,
        );
      }
    }
  }
  return options;
}

function ensureDeusDir(dir: string): void {
  fs.mkdirSync(path.join(dir, ".deus", "kb"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".deus", "runs"), { recursive: true });
  const gitignore = path.join(dir, ".deus", ".gitignore");
  if (!fs.existsSync(gitignore)) {
    fs.writeFileSync(gitignore, "# Deus runtime data\n*\n", "utf-8");
  }
}

function log(message: string): void {
  console.error(message);
}

function configuredMaxCost(
  options: Pick<CliOptions, "noMaxCost" | "maxCostExplicit" | "maxCost">,
  config: DeusConfig,
): number | undefined {
  if (options.noMaxCost) return undefined;
  return options.maxCostExplicit ? options.maxCost : config.maxCost;
}

export function formatCost(cost?: number, estimated?: boolean, known?: boolean): string {
  if (known === false || cost === undefined) return "unknown";
  return `${estimated ? "~" : ""}$${cost.toFixed(4)}`;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function printProgress(event: PipelineProgress): void {
  switch (event.type) {
    case "baseline-start":
      log("[baseline] running checks on the untouched worktree ...");
      break;
    case "baseline-end":
      log(`[baseline] checks ${event.gate.status} (${formatDuration(event.gate.durationMs)})`);
      break;
    case "planner-start":
      log(`[planner] attempt ${event.attempt} ...`);
      break;
    case "planner-end": {
      const { result, plan } = event;
      const status =
        result.status === "succeeded"
          ? `${plan?.length ?? 0} step(s)`
          : `failed: ${result.error}`;
      log(
        `[planner] ${status} (${formatDuration(result.durationMs)}, ${formatCost(result.cost, result.costEstimated, isCostKnown(result))})`,
      );
      break;
    }
    case "step-start":
      log(`[${event.index + 1}] ${event.step.id} (${event.step.agent}) ...`);
      break;
    case "step-skip":
      log(`[${event.index + 1}] ${event.step.id} — already completed`);
      break;
    case "step-retry":
      log(
        `[${event.index + 1}] ${event.step.id} — checks failed, retry ${event.attempt}/${event.maxAttempts}`,
      );
      break;
    case "gate-start":
      log(`[${event.index + 1}] ${event.step.id} — checks (attempt ${event.attempt}) ...`);
      break;
    case "gate-end": {
      const warnings = event.gate.warnings?.length ?? 0;
      log(
        `[${event.index + 1}] ${event.step.id} — checks ${event.gate.status}${warnings > 0 ? `, ${warnings} warning(s)` : ""} (${formatDuration(event.gate.durationMs)})`,
      );
      break;
    }
    case "step-end": {
      const { result } = event;
      const status = result.status === "succeeded" ? "ok" : `failed: ${result.error}`;
      log(
        `[${event.index + 1}] ${event.step.id} — ${status} (${formatDuration(result.durationMs)}, ${formatCost(result.cost, result.costEstimated, isCostKnown(result))})`,
      );
      break;
    }
    case "run-end":
      log(`run ${event.state.status}: ${event.state.runId}`);
      break;
  }
}

export function printStackProgress(event: StackProgress): void {
  switch (event.type) {
    case "discover-start":
      log(`[stack] discover — attempt ${event.attempt} ...`);
      break;
    case "discover-end": {
      const { result } = event;
      const status = result.status === "succeeded" ? "ok" : `failed: ${result.error}`;
      log(
        `[stack] discover — ${status} (${formatDuration(result.durationMs)}, ${formatCost(result.cost, result.costEstimated, isCostKnown(result))})`,
      );
      break;
    }
    case "plan-start":
      log(`[stack] plan — attempt ${event.attempt} ...`);
      break;
    case "plan-end": {
      const { result } = event;
      const status = result.status === "succeeded" ? "ok" : `failed: ${result.error}`;
      log(
        `[stack] plan — ${status} (${formatDuration(result.durationMs)}, ${formatCost(result.cost, result.costEstimated, isCostKnown(result))})`,
      );
      break;
    }
    case "plan-review-start":
      log(`[stack] plan review — attempt ${event.attempt} ...`);
      break;
    case "plan-review-end": {
      const { result } = event;
      const status = result.status === "succeeded" ? "ok" : `failed: ${result.error}`;
      log(
        `[stack] plan review — ${status} (${formatDuration(result.durationMs)}, ${formatCost(result.cost, result.costEstimated, isCostKnown(result))})`,
      );
      break;
    }
    case "baseline-start":
      log("[stack] baseline — running checks before implementation ...");
      break;
    case "baseline-end":
      log(`[stack] baseline — checks ${event.gate.status} (${formatDuration(event.gate.durationMs)})`);
      break;
    case "implement-start":
      log(`[stack] ${event.step.id} — attempt ${event.attempt} ...`);
      break;
    case "implement-end":
    case "close-end":
    case "verify-end": {
      const { result } = event;
      const status = result.status === "succeeded" ? "ok" : `failed: ${result.error}`;
      log(
        `[stack] ${result.stepId} — ${status} (${formatDuration(result.durationMs)}, ${formatCost(result.cost, result.costEstimated, isCostKnown(result))})`,
      );
      break;
    }
    case "verify-start":
      log(`[stack] ${event.step.id} — attempt ${event.attempt} ...`);
      break;
    case "close-start":
      log(`[stack] close — attempt ${event.attempt} ...`);
      break;
    case "gate-start":
      log(`[stack] ${event.step.id} — checks (attempt ${event.attempt}) ...`);
      break;
    case "gate-end":
      log(`[stack] ${event.step.id} — checks ${event.gate.status} (${formatDuration(event.gate.durationMs)})`);
      break;
    case "fanout-node-start":
    case "fanout-node-end":
    case "fanout-aggregate":
      log(formatFanoutProgress(event));
      break;
    case "plan-fanout-node-start":
    case "plan-fanout-node-end":
    case "plan-fanout-judge":
    case "plan-fanout-selected":
      log(formatPlanFanoutProgress(event));
      break;
    case "phase-change":
      log(`[stack] phase: ${event.phase}`);
      break;
    case "run-end":
      log(`run ${event.state.status}: ${event.state.runId}`);
      break;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function stackExitCode(state: RunState, applyPending = false): number {
  if (state.status === "succeeded") return applyPending ? 2 : 0;
  if (state.status === "waiting" || state.status === "blocked") return 2;
  return 1;
}

export function pipelineExitCode(state: RunState, mergePending = false): number {
  if (state.status === "waiting") return 2;
  if (state.status === "succeeded") return mergePending ? 2 : 0;
  return 1;
}

export function missionResumeCommand(
  state: RunState,
  missionPath?: string,
  cliPath = fileURLToPath(import.meta.url),
): string {
  const model = state.modelExplicit ? ` --model ${shellQuote(state.model)}` : "";
  const mission = missionPath ? ` --mission ${shellQuote(missionPath)}` : "";
  return `${shellQuote(process.execPath)} --import tsx ${shellQuote(cliPath)} --cwd ${shellQuote(state.projectDir)} --pipeline auto --resume ${shellQuote(state.runId)}${model}${mission} --approve-mission`;
}

export function stackResumeCommand(
  state: RunState,
  cliPath = fileURLToPath(import.meta.url),
): string {
  const approval = state.stack?.phase === "awaiting_spec" ? " --approve-spec" : "";
  const model = state.modelExplicit ? ` --model ${shellQuote(state.model)}` : "";
  return `${shellQuote(process.execPath)} --import tsx ${shellQuote(cliPath)} --cwd ${shellQuote(state.projectDir)} --pipeline stack --resume ${shellQuote(state.runId)}${model}${approval}`;
}

function printApply(result: ApplyResult): void {
  if (result.status === "merged") {
    const extra = result.resolution ? ", conflicts resolved" : "";
    log(`apply:    merged ${result.branch} -> ${result.commit}${extra}`);
    return;
  }
  if (result.status === "branch") {
    log(`apply:    branch ${result.branch} (${result.reason ?? "not merged"})`);
    if (result.mergeCommand) log(`merge:    ${result.mergeCommand}`);
    return;
  }
  if (result.status === "no-changes") {
    log("apply:    no changes");
    return;
  }
  log(`apply:    skipped (${result.reason ?? "unknown"})`);
}

export function printHumanResult(
  result: { runDir: string; state: RunState },
  missionPath?: string,
): void {
  const { state } = result;
  log("");
  log(`run:      ${state.runId}`);
  log(`status:   ${state.status}`);
  log(`pipeline: ${state.pipeline}`);
  log(`model:    ${state.model}`);
  log(`workdir:  ${state.workDir}`);
  log(`cost:     ${formatCost(state.cost, true, isRunCostKnown(state))}`);
  if (state.baseline) log(`baseline: ${state.baseline.status}`);
  if (state.mission) {
    log(`mission:  ${state.mission.id} v${state.mission.contractVersion} (${state.mission.hash.slice(0, 12)})`);
  }
  if (state.stack) {
    log(`stack:    ${state.stack.phase}`);
    if (state.stack.phase !== "discover" && state.stack.phase !== "awaiting_spec") {
      log(`spec:     ${path.join(state.workDir, state.stack.spec.path)} (${state.stack.spec.hash.slice(0, 12)})`);
    }
    if (
      state.stack.phase === "plan_review" ||
      state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "closing"
    ) {
      log(`plan:     ${path.join(state.workDir, state.stack.plan.path)} (${state.stack.plan.hash.slice(0, 12)})`);
    }
    if (
      state.stack.phase === "planning" ||
      state.stack.phase === "plan_review" ||
      state.stack.phase === "implementing" ||
      state.stack.phase === "verifying" ||
      state.stack.phase === "closing"
    ) {
      log(`rework:   ${state.stack.planRework}/1`);
    }
    if (
      (state.stack.phase === "implementing" ||
        state.stack.phase === "verifying" ||
        state.stack.phase === "closing") &&
      state.stack.currentCard !== undefined
    ) {
      log(`card:     ${state.stack.currentCard + 1}/${state.plan?.length ?? "?"}`);
      log(`card rework: ${state.stack.cardRework ?? 0}/1`);
    }
    if (state.stack.phase === "awaiting_spec" && state.stack.questions.length > 0) {
      log(`questions: ${state.stack.questions.length}`);
      for (const question of state.stack.questions) log(`  - ${question}`);
    }
    const verdict = [...state.steps].reverse().find((step) => step.verdict !== undefined)?.verdict;
    if (verdict) {
      log(`verdict:  ${verdict.verdict} (${verdict.findings.length} finding(s))`);
    }
  }
  if (
    state.stack &&
    state.status !== "running"
  ) {
    log(`resume:   ${stackResumeCommand(state)}`);
  }
  if (state.conductor) {
    log(`conduct:  ${state.conductor.phase}`);
    if (state.conductor.waiting) {
      log(`question: ${state.conductor.waiting.question}`);
      if (state.conductor.waiting.options?.length) {
        log(`options:  ${state.conductor.waiting.options.join(" | ")}`);
      }
    }
    const finalGate = state.conductor.finalGate;
    if (finalGate) {
      const detail =
        finalGate.status === "skipped"
          ? ` (${finalGate.reason})`
          : finalGate.report !== undefined
            ? ` report=${finalGate.report}`
            : "";
      log(`final gate: ${finalGate.status}${detail}`);
      if (finalGate.status === "failed") log(`final gate error: ${finalGate.error}`);
    }
  }
  if (state.conductor && state.status !== "running") {
    log(`resume:   ${conductorResumeCommand(state)}`);
    if (state.conductor.waiting) log(`answer:   ${conductorAnswerCommand(state)}`);
  }
  if (state.mission && state.status === "waiting") {
    log(`resume:   ${missionResumeCommand(state, missionPath)}`);
  }
  log(`artifacts: ${result.runDir}`);
  if (state.apply) printApply(state.apply);
  const warnings = [
    ...(state.baseline?.warnings ?? []),
    ...state.steps.flatMap((step) => step?.gate?.warnings ?? []),
  ];
  for (const warning of [...new Set(warnings)]) log(`warning:  ${warning}`);
  if (state.error) log(`error:    ${state.error}`);
}

function warnAboutDirtyTree(projectDir: string): void {
  try {
    const status = execFileSync("git", ["-C", projectDir, "status", "--porcelain"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (status) {
      log(
        "warning: the project has uncommitted changes; the worktree starts from HEAD and does not include them",
      );
    }
  } catch {
    // Not a git repository; prepareWorkdir already handles the fallback.
  }
}

function resolvePolicyPath(
  options: CliOptions,
  config: DeusConfig,
  projectDir: string,
): string {
  if (options.policy) {
    if (!fs.existsSync(options.policy)) {
      throw new Error(`policy file not found: ${options.policy}`);
    }
    return options.policy;
  }

  if (config.policy) {
    const resolved = path.resolve(projectDir, config.policy);
    if (!fs.existsSync(resolved)) {
      throw new Error(`policy file not found: ${resolved}`);
    }
    return resolved;
  }

  return path.join(projectDir, ".deus", "policy.json");
}

function readPlanFile(file: string): unknown {
  if (!fs.existsSync(file)) {
    throw new Error(`plan file not found: ${file}`);
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    throw new Error(
      `plan file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runSmoke(options: CliOptions, signal: AbortSignal): Promise<number> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-v2-smoke-"));
  const client = await createOpenCodeClient(signal);
  const executor = new SessionExecutor(client, {
    model: options.model,
    policy: loadPolicy(options.policy),
    keepSessions: false,
    onLog: log,
  });

  const step: PipelineStepDef = {
    id: "smoke",
    agent: "build",
    task: "Reply with exactly: deus-ok",
  };

  try {
    const result = await executor.run({
      step,
      prompt: "Reply with exactly: deus-ok. Do not use any tools.",
      runId: "smoke",
      index: 0,
      workDir: tempDir,
      timeoutMs: 120_000,
      signal,
    });

    const ok = result.status === "succeeded" && result.text.includes("deus-ok");
    log(`smoke: ${ok ? "ok" : "failed"}`);
    if (!ok) {
      log(`response: ${JSON.stringify(result.text)}`);
      if (result.error) log(`error: ${result.error}`);
    }
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    }
    return ok ? 0 : 1;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runPlanOnly(
  options: CliOptions,
  projectDir: string,
  config: DeusConfig,
  signal: AbortSignal,
): Promise<number> {
  if (!options.task) throw new Error("--plan-only requires a task");

  warnAboutDirtyTree(projectDir);

  const runId = makeRunId();
  const model = options.modelExplicit
    ? options.model
    : (config.model ?? DEFAULT_MODEL);
  assertModelRef(model, options.modelExplicit ? "--model" : "run model");
  const timeoutSeconds = options.timeoutExplicit
    ? options.timeoutSeconds
    : (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS);
  const maxCost = configuredMaxCost(options, config);
  const registry = loadRegistry(projectDir);
  preflightCostCap(
    maxCost,
    options.modelExplicit
      ? [model]
      : [model, ...registry.list().flatMap((agent) => (agent.model ? [agent.model] : []))],
    "plan-only",
  );

  // Discovery/ensure can block on a broken local service, so it must finish
  // before this run takes the project lock.
  const client = await createOpenCodeClient(signal);
  // The planner runs an agent in the project directory, so it takes the same
  // project lock as a real run.
  const runLock = acquireProjectLock(projectDir, runId, "pipeline");
  process.once("exit", () => runLock.release());
  const executor = new SessionExecutor(client, {
    model,
    modelFor: (step) =>
      options.modelExplicit
        ? model
        : resolveStepModel({
            step,
            registry,
            fallback: model,
          }),
    policy: loadPolicy(resolvePolicyPath(options, config, projectDir)),
    keepSessions: false,
    onLog: log,
  });

  const agents = await loadAgents(client, projectDir, { signal });
  const outcome = await generatePlan(executor, {
    task: options.task,
    agents,
    workDir: projectDir,
    runId,
    timeoutMs: timeoutSeconds * 1000,
    maxCost,
    signal,
    onAttempt: (attempt) => log(`[planner] attempt ${attempt} ...`),
  });

  log(
    `[planner] ${outcome.plan ? `${outcome.plan.steps.length} step(s)` : "failed"} (${formatDuration(outcome.execution.durationMs)}, ${formatCost(
          outcome.execution.cost,
          outcome.execution.costEstimated,
          isCostKnown(outcome.execution),
        )})`,
  );

  if (!outcome.plan) {
    log(`error: ${outcome.error ?? "planner failed"}`);
    return 1;
  }

  const spent = (outcome.execution.cost ?? 0) + (outcome.execution.priorCost ?? 0);
  if (maxCost !== undefined && !isStepCostKnown(outcome.execution)) {
    log("error: cost is unknown; --max-cost cannot be enforced safely");
    return 1;
  }
  if (maxCost !== undefined && spent > maxCost) {
    log(`error: cost limit exceeded: $${spent.toFixed(4)} > $${maxCost.toFixed(4)}`);
    return 1;
  }

  const runDir = runDirFor(projectDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const planFile = path.join(runDir, "plan.json");
  fs.writeFileSync(planFile, `${JSON.stringify(outcome.plan, null, 2)}\n`, "utf-8");

  log(`plan:     ${planFile}`);
  console.log(JSON.stringify(outcome.plan, null, 2));
  return 0;
}

function oneLineNote(value: string, max = 120): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function showBoard(projectDir: string): number {
  let board: Board;
  try {
    board = openBoard(projectDir, { readonly: true });
  } catch (error) {
    if (error instanceof BoardError && error.code === "not_found") {
      console.log("board: not created yet");
      return 0;
    }
    throw error;
  }

  try {
    for (const team of board.listTeams()) {
      console.log(`team ${team.name} (${team.teamId}) — ${team.status}`);
      const tasks = board.list({ teamId: team.teamId });
      if (tasks.length === 0) {
        console.log("  (no tasks)");
        continue;
      }

      const printNotes = (taskId: string) => {
        for (const note of board.humanMessages(taskId, 3).reverse()) {
          const text = (note.payload as { text?: unknown }).text;
          if (typeof text === "string" && text.trim().length > 0) {
            console.log(`    note [${note.actor}, ${note.createdAt}]: ${oneLineNote(text)}`);
          }
        }
      };

      // A stack card's phase lives in `card.json`; read it read-only so the
      // board stays a pure view. A missing or broken card is a warning, not a
      // crash, and never hides the board task itself.
      const stackSuffix = (task: BoardTask): { suffix: string; specPath?: string } => {
        const flow = task.flow;
        if (flow !== "stack" && flow !== "stack_strict") return { suffix: "" };
        if (task.stackRun === undefined) return { suffix: ` flow=${flow}` };
        const base = ` flow=${flow}`;
        const runPart = ` stack_run=${task.stackRun}`;
        let phase: string;
        try {
          const snapshot = readCard(projectDir, task.stackRun, task.boardTaskId);
          if (snapshot === undefined) {
            log(
              `warning: stack: missing card.json for ${task.boardTaskId} (${task.stackRun})`,
            );
            return { suffix: `${base} stack: missing${runPart}` };
          }
          phase = snapshot.card.phase;
        } catch (error) {
          if (error instanceof CardCheckpointError) {
            log(
              `warning: stack: invalid card.json for ${task.boardTaskId} (${task.stackRun})`,
            );
            return { suffix: `${base} stack: invalid${runPart}` };
          }
          throw error;
        }
        return {
          suffix: `${base} stack=${phase}${runPart}`,
          specPath: path.posix.join(
            ".deus",
            "runs",
            task.stackRun,
            task.boardTaskId,
            "SPEC.md",
          ),
        };
      };

      // `awaiting_spec` is a human pause, not a run stage: it gets its own
      // block above the ordinary tasks, with the command that unparks it.
      // A session card keeps the phase-1 block; a stack card adds its flow,
      // phase, run and SPEC path, but still prints exactly one `approve:`.
      const awaiting = tasks.filter((task) => task.status === "awaiting_spec");
      const rest = tasks.filter((task) => task.status !== "awaiting_spec");
      if (awaiting.length > 0) {
        console.log("  awaiting spec:");
        for (const task of awaiting) {
          const assignee = task.assignee ? ` @${task.assignee}` : "";
          const stack = stackSuffix(task);
          console.log(
            `  ${task.boardTaskId} ${task.title} (attempt ${task.attempt})${assignee}${stack.suffix}`,
          );
          if (stack.specPath !== undefined) {
            console.log(`    spec: ${stack.specPath}`);
          }
          console.log(
            `  approve: deus --board-task spec-ready --board-id ${task.boardTaskId}`,
          );
          printNotes(task.boardTaskId);
        }
        if (rest.length > 0) console.log("");
      }

      for (const task of rest) {
        const assignee = task.assignee ? ` @${task.assignee}` : "";
        const model = task.model ? ` model=${task.model}` : "";
        const stack = stackSuffix(task);
        console.log(
          `  [${task.status}] ${task.boardTaskId} ${task.title}${assignee}${model} (attempt ${task.attempt})${stack.suffix}`,
        );
        printNotes(task.boardTaskId);
      }
    }

    const events = board.events({ limit: 20, order: "desc" }).reverse();
    if (events.length > 0) {
      console.log("");
      console.log("recent events:");
      for (const event of events) {
        console.log(
          `  ${event.createdAt} ${event.type} ${event.boardTaskId ?? "-"} (${event.actor})`,
        );
      }
    }
    return 0;
  } finally {
    board.close();
  }
}

function boardGraphDiagnostic(diagnostic: GraphDiagnostic): string {
  switch (diagnostic.code) {
    case "cycle":
      return `error: cycle: ${diagnostic.taskIds.join(" -> ")} -> ${diagnostic.taskIds[0]}`;
    case "missing_dependency":
      return `error: missing_dependency: ${diagnostic.taskId} is missing ${diagnostic.missing.join(", ")}`;
    case "invalid_dependency_json":
      return `error: invalid_dependency_json: ${diagnostic.taskId} depends_on_json is not a string array`;
  }
}

/**
 * Read-only graph view: opens the board without creating, migrating or
 * writing events. Exits 1 when the graph has cycles, missing dependencies or
 * corrupt `depends_on_json`; the rest of the graph is still printed.
 */
function showBoardGraph(projectDir: string, options: CliOptions): number {
  let board: Board;
  try {
    board = openBoard(projectDir, { readonly: true });
  } catch (error) {
    if (error instanceof BoardError && error.code === "not_found") {
      if (options.json) {
        console.log(JSON.stringify(toBoardGraph([], false), null, 2));
      } else {
        console.log("board: not created yet");
      }
      return 0;
    }
    throw error;
  }

  const statuses = options.boardStatus !== undefined ? splitCsv(options.boardStatus) : undefined;

  try {
    const teams: TeamGraph[] = [];
    for (const team of board.listTeams()) {
      if (options.boardTeam !== undefined && team.name !== options.boardTeam) continue;
      const tasks = listTeamTasks(board, team.teamId);
      const graph = buildTeamGraph({
        team: { teamId: team.teamId, name: team.name, status: team.status },
        tasks,
        now: Date.now(),
      });
      teams.push(projectGraph(graph, statuses));
    }

    if (options.boardTeam !== undefined && teams.length === 0) {
      log(`error: not_found: team ${options.boardTeam}`);
      return 1;
    }

    const graph = toBoardGraph(teams, true);
    if (options.json) {
      console.log(JSON.stringify(graph, null, 2));
    } else {
      console.log(teams.map((team) => renderGraphText(team, statuses)).join("\n\n"));
    }
    for (const diagnostic of graph.diagnostics) {
      log(boardGraphDiagnostic(diagnostic));
    }
    return graph.diagnostics.length > 0 ? 1 : 0;
  } finally {
    board.close();
  }
}

async function runWake(
  projectDir: string,
  options: CliOptions,
  signal: AbortSignal,
): Promise<number> {
  // Registration is configuration, not delivery: the kill-switch must not
  // silence it.
  if (options.wakeRegister !== undefined) {
    const sessionID = options.wakeRegister;
    const client = await createOpenCodeClient(signal);
    try {
      await withRequestDeadline(
        signal,
        Date.now() + DEFAULT_HTTP_TIMEOUT_MS,
        DEFAULT_HTTP_TIMEOUT_MS,
        "session.get(wake-register)",
        (requestSignal) => client.session.get({ sessionID }, { signal: requestSignal }),
      );
    } catch (error) {
      log(
        `wake: session is not readable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
    registerLeadSession(projectDir, sessionID, options.agent ?? "main");
    log(`wake: team lead session recorded -> ${leadSessionFile(projectDir)}`);
    return 0;
  }

  const dbFile = path.join(projectDir, ".deus", "board.db");
  if (!fs.existsSync(dbFile)) {
    log("wake: board is not created yet; nothing to deliver");
    return 0;
  }

  if (isWakeDisabled(projectDir)) {
    const queue = openWakeReadonly(projectDir);
    if (!queue) {
      log("wake: disabled by kill-switch; outbox is not created yet");
      return 0;
    }
    const pending = queue.stats().pending;
    queue.close();
    log(`wake: disabled by kill-switch (DEUS_WAKE=0 or .deus/wake.disabled); pending=${pending}`);
    return 0;
  }

  const queue = openWake(projectDir);
  try {
    const client = await createOpenCodeClient(signal);
    const result = await runWave(client, queue, {
      maxCost: options.wakeMaxCost,
      maxSteps: options.wakeMaxSteps,
      maxWallMs: options.wakeMaxWallMs,
      coalesceMs: options.wakeCoalesceMs,
      signal,
    });
    console.log(
      `wake: ${result.outcome} delivered=${result.delivered} messages=${result.messages} ` +
        `failed=${result.failed} expired=${result.expired} skipped=${result.skipped} ` +
        `pending=${result.pendingLeft} wavecost=~$${result.cost.toFixed(4)} ` +
        `coststate=${result.costState}`,
    );
    for (const warning of result.warnings) log(`wake: warning: ${warning}`);
    if (result.error) log(`wake: error: ${result.error}`);
    return result.error || result.failed > 0 ? 1 : 0;
  } finally {
    queue.close();
  }
}

function showWakeStatus(projectDir: string): number {
  if (!fs.existsSync(path.join(projectDir, ".deus", "board.db"))) {
    console.log("wake: board is not created yet");
    return 0;
  }

  const queue = openWakeReadonly(projectDir);
  if (!queue) {
    console.log("wake: outbox is not created yet; open the board once to migrate");
    return 0;
  }

  try {
    const stats = queue.stats();
    console.log(
      `wake: pending=${stats.pending} delivered=${stats.delivered} failed=${stats.failed} ` +
        `expired=${stats.expired} cancelled=${stats.cancelled} totalcost=~$${stats.knownCost.toFixed(4)} ` +
        `pending_cost_batches=${stats.pendingCostBatches} unknown_cost_batches=${stats.unknownCostBatches}`,
    );
    if (stats.nextAt) console.log(`next_at: ${stats.nextAt}`);
    for (const event of queue.list({ limit: 20 })) {
      const to = event.recipient.sessionID || "no session";
      const error = event.lastError ? ` (${event.lastError})` : "";
      console.log(
        `  [${event.status}] ${event.eventType} ${event.boardTaskId ?? "-"} -> ${to}${error}`,
      );
    }
    return 0;
  } finally {
    queue.close();
  }
}


class CliInputError extends Error {
  readonly code = "invalid_input";
}

/** Statuses `--board-status` accepts. `awaiting_spec` is part of schema v6. */
const BOARD_GRAPH_STATUSES = [
  "backlog",
  "claimed",
  "running",
  "review",
  "done",
  "blocked",
  "cancelled",
  "awaiting_spec",
];

function splitCsv(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
}

/** Collects a repeatable CSV flag into an array (review-round `--paths`/`--lanes`). */
function appendCsv(current: string[] | undefined, value: string): string[] {
  return [...(current ?? []), ...splitCsv(value)];
}

function actorName(value: string | undefined): string {
  const actor = (value ?? "main").trim();
  if (actor.length === 0) {
    throw new CliInputError("--board-actor must not be empty");
  }
  return actor;
}

function requireOption(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim().length === 0) {
    throw new CliInputError(`${flag} is required`);
  }
  return value;
}

function runTeamAdd(projectDir: string, options: CliOptions): number {
  let board: Board | undefined;
  try {
    const name = requireOption(options.teamName, "--team-name");
    const goal = requireOption(options.teamGoal, "--team-goal");
    const leadAgent = actorName(options.teamLead ?? options.boardActor);
    board = openBoard(projectDir);
    const team = board.createTeam({ name, goal, leadAgent });
    console.log(`team: ${team.teamId}`);
    return 0;
  } catch (error) {
    return reportBoardError(error);
  } finally {
    board?.close();
  }
}

function runBoardMessage(projectDir: string, options: CliOptions): number {
  // Check existence read-only first: opening writable would create .deus and
  // the main team before we could report that there is no board.
  let probe: Board | undefined;
  try {
    probe = openBoard(projectDir, { readonly: true });
  } catch (error) {
    return reportBoardError(error);
  } finally {
    probe?.close();
  }

  let board: Board | undefined;
  try {
    const id = requireOption(options.boardId, "--board-id");
    const actor = actorName(options.boardActor);
    const text = requireOption(options.boardMessage, "--board-message");
    board = openBoard(projectDir);
    board.addHumanMessage(id, actor, text);
    console.log(`task ${id}: note added`);
    return 0;
  } catch (error) {
    return reportBoardError(error);
  } finally {
    board?.close();
  }
}

function reportBoardError(error: unknown): number {
  if (error instanceof BoardError) {
    console.error(`error: ${error.code}: ${error.message}`);
    return 1;
  }
  if (error instanceof CliInputError) {
    console.error(`error: ${error.code}: ${error.message}`);
    return 1;
  }
  if (error instanceof CardCheckpointError) {
    console.error(`error: ${error.code}: ${error.message}`);
    return 1;
  }
  throw error;
}

// ---------------------------------------------------------------------------
// --prune (PLAN §1.2 variant B, card I6): strict two-step retention. A delete
// run is impossible without the token of a preceding separate dry-run.
// Token payload is pinned here: candidate lines `kind|id|basisTs|reason`
// sorted by (kind,id), joined with "\n", plus a trailing "\n" only when at
// least one line exists, plus `threshold=<ms>`; the token hash is the sha256
// hex of that payload and the issued second is not part of it (TTL is an
// advisory stale-delete guard, the recomputed snapshot is the real check).
// ---------------------------------------------------------------------------

const PRUNE_DEFAULT_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_TOKEN_TTL_SEC = 3600;

function parsePruneThresholdMs(raw: string): number | null {
  const match = /^([1-9][0-9]*)([smhd])$/.exec(raw);
  if (match === null) return null;
  const unitMs = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    match[2] as "s" | "m" | "h" | "d"
  ];
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount)) return null;
  const ms = amount * unitMs;
  return Number.isSafeInteger(ms) ? ms : null;
}

interface PruneListing {
  candidates: PruneCandidate[];
  candidateLines: string[];
  skippedLines: string[];
  hash: string;
}

function buildPruneListing(
  snapshot: PruneSnapshot,
  thresholdMs: number,
  nowTs: number,
): PruneListing {
  const selection = selectPruneCandidates({
    thresholdMs,
    nowTs,
    entries: snapshot.entries,
    liveKeys: snapshot.liveKeys,
    mergedBranches: snapshot.mergedBranches,
    sourcesOk: snapshot.sourcesOk,
  });
  const byKindId = (
    a: { kind: string; id: string },
    b: { kind: string; id: string },
  ): number => {
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const candidates = [...selection.candidates].sort(byKindId);
  const candidateLines = candidates.map(
    (candidate) =>
      `${candidate.kind}|${candidate.id}|${candidate.basisTs}|${candidate.reason}`,
  );
  const payload = `${candidateLines.join("\n")}${candidateLines.length > 0 ? "\n" : ""}threshold=${thresholdMs}`;
  const hash = crypto.createHash("sha256").update(payload, "utf-8").digest("hex");
  const skipped = [
    ...snapshot.skippedExtra.map((entry) => ({
      kind: entry.kind ?? "",
      id: entry.id ?? "",
      reason: entry.reason,
    })),
    ...selection.skipped.map((entry) => ({
      kind: entry.kind,
      id: entry.id,
      reason: entry.reason,
    })),
  ].sort((a, b) => {
    const byId = byKindId(a, b);
    if (byId !== 0) return byId;
    return a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0;
  });
  return {
    candidates,
    candidateLines,
    hash,
    skippedLines: skipped.map((entry) => `skipped|${entry.kind}|${entry.id}|${entry.reason}`),
  };
}

function printPruneListing(listing: PruneListing): void {
  for (const line of listing.candidateLines) console.log(line);
  for (const line of listing.skippedLines) console.log(line);
}

function runPrune(options: CliOptions): number {
  const cwd = path.resolve(options.cwd);

  let thresholdMs = PRUNE_DEFAULT_THRESHOLD_MS;
  if (options.olderThanExplicit) {
    const parsed = parsePruneThresholdMs(options.olderThan ?? "");
    if (parsed === null) {
      console.error("error: --older-than must be <positive integer><s|m|h|d>, e.g. 30d");
      return 1;
    }
    thresholdMs = parsed;
  }

  const dryRun = !options.olderThanExplicit || options.pruneDryRunExplicit;
  if (dryRun) {
    const listing = buildPruneListing(buildPruneSnapshot(cwd), thresholdMs, Date.now());
    printPruneListing(listing);
    const issued = Math.floor(Date.now() / 1000);
    console.log(`prune-token: ${issued}.${listing.hash}`);
    return 0;
  }

  if (options.pruneToken === undefined) {
    console.error(
      "error: --prune-token is required to delete; run a dry-run first (--prune) and pass its prune-token",
    );
    return 1;
  }
  const token = options.pruneToken;

  try {
    return withPruneLock(cwd, makeRunId(), () => {
      const snapshot = buildPruneSnapshot(cwd);
      // Source gate before the token (R3-2): a broken source aborts with
      // zero deletions even when the snapshot (and token) would be empty.
      if (!snapshot.sourcesOk) {
        console.error(
          "error: prune source error during enumeration; aborting, nothing deleted",
        );
        return 1;
      }
      const listing = buildPruneListing(snapshot, thresholdMs, Date.now());
      const match = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token);
      const ageSec =
        match === null ? Number.NaN : Math.floor(Date.now() / 1000) - Number(match[1]);
      if (
        match === null ||
        !(ageSec >= 0 && ageSec <= PRUNE_TOKEN_TTL_SEC) ||
        match[2] !== listing.hash
      ) {
        console.error(
          "error: --prune-token is invalid, stale or does not match the current listing; run a new dry-run (--prune) and retry",
        );
        return 1;
      }

      printPruneListing(listing);
      let sourceError = false;

      const worktreeResult = deleteListedWorktrees(
        cwd,
        listing.candidates.filter((candidate) => candidate.kind === "worktree"),
        { thresholdMs },
      );
      for (const id of worktreeResult.deleted) console.log(`deleted|worktree|${id}`);
      for (const entry of worktreeResult.skipped) {
        console.log(`skipped|worktree|${entry.id}|${entry.reason}`);
      }
      sourceError = sourceError || worktreeResult.sourceError;

      const branchResult = deleteListedBranches(
        cwd,
        listing.candidates.filter((candidate) => candidate.kind === "branch"),
        { thresholdMs },
      );
      for (const id of branchResult.deleted) console.log(`deleted|branch|${id}`);
      for (const entry of branchResult.skipped) {
        console.log(`skipped|branch|${entry.id}|${entry.reason}`);
      }
      sourceError = sourceError || branchResult.sourceError;

      return sourceError ? 1 : 0;
    });
  } catch (error) {
    if (error instanceof RunBusyError) {
      console.error(`error: project lock is busy, nothing deleted: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** A failed card write never undoes an already committed board cancellation. */
function warnCard(message: string): void {
  log(`warning: card: ${message}; board cancellation succeeded`);
}

function cancelCardWithCas(
  projectDir: string,
  stackRun: string,
  taskId: string,
  snapshot: CardSnapshot,
): void {
  const cancel = (expectedFileHash: string): void => {
    updateCard(
      projectDir,
      stackRun,
      taskId,
      (card) => (card.status === "cancelled" ? undefined : { ...card, status: "cancelled" }),
      { expectedFileHash },
    );
  };

  if (snapshot.card.status === "cancelled") return;

  try {
    cancel(snapshot.fileHash);
    return;
  } catch (error) {
    if (!(error instanceof CardConflictError)) {
      warnCard(error instanceof Error ? error.message : String(error));
      return;
    }
  }

  // One re-read resolves the race; a second conflict is audited, not retried
  // forever.
  try {
    const current = readCard(projectDir, stackRun, taskId);
    if (!current) {
      warnCard(`card.json disappeared after a conflict`);
      return;
    }
    if (current.card.status !== "cancelled") cancel(current.fileHash);
  } catch (error) {
    warnCard(error instanceof Error ? error.message : String(error));
  }
}

function probeTask(projectDir: string, id: string): BoardTask {
  const probe = openBoard(projectDir, { readonly: true });
  try {
    const task = probe.getTask(id);
    if (!task) throw new BoardError("not_found", `task not found: ${id}`);
    return task;
  } finally {
    probe.close();
  }
}

interface PreparedSpecReady {
  specHash: string;
  approvalMode: string;
}

/**
 * Stack-only part of `spec-ready`: confirm/hash/approve the checkpoint before
 * any board write. Returns `undefined` for the exact `backlog` no-op (card is
 * already an approved planning checkpoint whose SPEC bytes still match), so the
 * caller can skip the board write entirely.
 */
function prepareStackSpecReady(
  projectDir: string,
  task: BoardTask,
): PreparedSpecReady | undefined {
  const stackRun = task.stackRun;
  if (stackRun === undefined) {
    throw new BoardError("invalid_input", `task ${task.boardTaskId} has no stack run`);
  }
  // Status guard runs before any card write; `backlog` is no-op-only.
  if (task.status !== "awaiting_spec" && task.status !== "backlog") {
    throw new BoardError(
      "invalid_transition",
      `cannot mark spec ready for a task in status ${task.status}`,
    );
  }

  const snapshot = readCard(projectDir, stackRun, task.boardTaskId);
  if (snapshot === undefined) {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      `card.json is missing for stack run ${stackRun}`,
    );
  }
  if (snapshot.card.flow !== task.flow) {
    throw new CardCheckpointError(
      "invalid_checkpoint",
      `card flow ${snapshot.card.flow} does not match board flow ${task.flow}`,
    );
  }

  const cardDir = cardDirFor(projectDir, stackRun, task.boardTaskId);
  if (task.status === "backlog") {
    const approval = snapshot.card.approval;
    if (snapshot.card.phase !== "planning" || approval === undefined) {
      throw new BoardError(
        "invalid_transition",
        `task is backlog but its card is not an approved planning checkpoint`,
      );
    }
    // An existing approval turns `approveSpec` into a pure hash check: a
    // mismatch fails here and nothing is written.
    approveSpec(snapshot, cardDir, approval.mode);
    return undefined;
  }

  const approved = approveSpec(snapshot, cardDir, "human");
  const approval = approved.card.approval;
  if (approval === undefined) {
    throw new CardCheckpointError("invalid_checkpoint", "approval was not recorded");
  }
  return { specHash: approval.hash, approvalMode: approval.mode };
}

// `--board-from-plan`: flags, the config gate and printing only. The whole
// parse/probe/lock/check/create sequence lives in `runPlanBoardAdapter` (C4);
// errors are printed here because `reportBoardError` knows only Board,
// CliInput and CardCheckpoint errors.
function runBoardFromPlan(projectDir: string, options: CliOptions): number {
  try {
    const config = loadConfig(projectDir);
    if (config.fanout?.implement?.mode !== "C1") {
      console.error('error: invalid_input: adapter is disabled; set fanout.implement.mode="C1"');
      return 1;
    }
    const result = runPlanBoardAdapter({
      projectDir,
      teamName: requireOption(options.teamName, "--team-name"),
      planFile: requireOption(options.boardFromPlan, "--board-from-plan"),
      maxParallel: config.fanout?.implement?.maxParallel ?? 3,
    });
    for (const line of result.lines) console.log(line);
    return 0;
  } catch (error) {
    if (error instanceof PlanBoardError || error instanceof RunBusyError) {
      console.error(`error: ${error.code}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

function runBoardTask(projectDir: string, options: CliOptions): number {
  let board: Board | undefined;

  try {
    const action = requireOption(options.boardTask, "--board-task");
    const actor = actorName(options.boardActor);

    // `await-spec`/`spec-ready` are free status changes: the board is probed
    // read-only first so a missing board or task is `not_found` without
    // creating `.deus` and the main team.
    if (action === "await-spec" || action === "spec-ready") {
      const id = requireOption(options.boardId, "--board-id");
      let task: BoardTask | undefined;
      const probe = openBoard(projectDir, { readonly: true });
      try {
        task = probe.getTask(id);
        if (!task) throw new BoardError("not_found", `task not found: ${id}`);
      } catch (error) {
        return reportBoardError(error);
      } finally {
        probe.close();
      }

      // Stack cards confirm the SPEC checkpoint for free; session cards keep the
      // phase-1 status-only behavior (no files, no `.deus` beyond the board).
      if (action === "spec-ready" && task !== undefined && task.stackRun !== undefined) {
        try {
          const prepared = prepareStackSpecReady(projectDir, task);
          if (prepared !== undefined) {
            board = openBoard(projectDir);
            board.markSpecReady(id, actor, {
              stackRun: task.stackRun,
              specHash: prepared.specHash,
              approvalMode: prepared.approvalMode,
            });
          }
          console.log(`task: ${id} status: backlog`);
          return 0;
        } catch (error) {
          return reportBoardError(error);
        }
      }

      board = openBoard(projectDir);
      if (action === "await-spec") {
        board.awaitSpec(id, actor, { reason: options.boardReason });
        console.log(`task: ${id} status: awaiting_spec`);
      } else {
        board.markSpecReady(id, actor);
        console.log(`task: ${id} status: backlog`);
      }
      return 0;
    }

    if (action === "set-flow") {
      const id = requireOption(options.boardId, "--board-id");
      const flow = requireOption(options.boardFlow, "--board-flow") as TaskFlow;

      // Read-only probe first: no `.deus`, no writable open until the task and
      // any existing checkpoint are known to be safe to change.
      const task = probeTask(projectDir, id);
      if (task.stackRun !== undefined) {
        const snapshot = readCard(projectDir, task.stackRun, id);
        if (snapshot) {
          throw new BoardError(
            "invalid_transition",
            `card.json exists for stack run ${task.stackRun}; reset the stack before changing flow`,
          );
        }
      }

      board = openBoard(projectDir);
      board.setFlow(id, flow);
      console.log(`task: ${id} flow: ${flow}`);
      return 0;
    }

    if (action === "reset-stack") {
      const id = requireOption(options.boardId, "--board-id");

      const task = probeTask(projectDir, id);
      board = openBoard(projectDir);
      board.resetStack(id, actor, "reset-stack");
      console.log("status: backlog");
      console.log("stack_run: cleared");
      if (task.stackRun !== undefined) {
        // The old run directory is evidence; reset only clears the pointer.
        console.log(`old card: ${cardDirFor(projectDir, task.stackRun, id)}`);
      }
      return 0;
    }

    if (action === "cancel") {
      const id = requireOption(options.boardId, "--board-id");
      const task = probeTask(projectDir, id);

      // Safe-boundary cancel (SPEC §3.5.6): claimed/running/review are allowed.
      // `board.cancel` owns the owner/claimToken check, so a non-owner cannot
      // stop a live run. The checkpoint is only tombstoned when it exists:
      // a claimed card without `stack_run`/card has no state to write.
      let snapshot: CardSnapshot | undefined;
      let cardProblem: string | undefined;
      if (task.stackRun !== undefined) {
        try {
          snapshot = readCard(projectDir, task.stackRun, id);
          if (!snapshot) cardProblem = "card.json is missing";
        } catch (error) {
          cardProblem = error instanceof Error ? error.message : String(error);
        }
      }

      board = openBoard(projectDir);
      board.cancel(id, actor, options.boardToken);
      if (task.stackRun !== undefined) {
        if (cardProblem !== undefined) warnCard(cardProblem);
        else if (snapshot) cancelCardWithCas(projectDir, task.stackRun, id, snapshot);
      }
      console.log(`task: ${id} status: cancelled`);
      return 0;
    }

    board = openBoard(projectDir);

    switch (action) {
      case "add": {
        const teamName = options.boardTeam ?? "main";
        const team = board.getTeamByName(teamName);
        if (!team) throw new BoardError("not_found", `team not found: ${teamName}`);
        const dependsOn = options.boardDependsOn
          ? options.boardDependsOn
              .split(",")
              .map((value) => value.trim())
              .filter((value) => value.length > 0)
          : undefined;
        const task = board.createTask({
          teamId: team.teamId,
          title: requireOption(options.boardTitle, "--board-title"),
          goal: requireOption(options.boardGoal, "--board-goal"),
          doneWhen: options.boardDoneWhen,
          assignee:
            options.boardAssignee === undefined
              ? undefined
              : requireOption(options.boardAssignee, "--board-assignee"),
          model:
            options.boardModel === undefined
              ? undefined
              : requireOption(options.boardModel, "--board-model"),
          priority: options.boardPriority,
          dependsOn,
          flow: (options.boardFlow ?? "session") as TaskFlow,
          actor,
        });
        console.log(`task: ${task.boardTaskId}`);
        return 0;
      }

      case "claim": {
        const id = requireOption(options.boardId, "--board-id");
        const claim = board.claim(id, actor);
        if (!claim) {
          console.log("claim: none (the task is already held)");
          return 0;
        }
        console.log(`claim_token: ${claim.claimToken}`);
        console.log(`lease_until: ${claim.leaseUntil}`);
        return 0;
      }

      case "start": {
        const id = requireOption(options.boardId, "--board-id");
        board.start(
          id,
          requireOption(options.boardToken, "--board-token"),
          requireOption(options.boardExecutionRef, "--board-execution-ref"),
        );
        console.log(`task: ${id} status: running`);
        return 0;
      }

      case "submit": {
        const id = requireOption(options.boardId, "--board-id");
        const gate = requireOption(options.boardGate, "--board-gate");
        if (gate !== "passed" && gate !== "failed" && gate !== "skipped") {
          throw new CliInputError("--board-gate must be passed, failed or skipped");
        }
        board.submit(
          id,
          requireOption(options.boardToken, "--board-token"),
          { status: gate },
          { summary: requireOption(options.boardSummary, "--board-summary") },
        );
        console.log(`task: ${id} status: review`);
        return 0;
      }

      case "accept": {
        const id = requireOption(options.boardId, "--board-id");
        board.accept(id, actor);
        console.log(`task: ${id} status: done`);
        return 0;
      }

      case "rework": {
        const id = requireOption(options.boardId, "--board-id");
        board.rework(id, actor, options.boardNote);
        console.log(`task: ${id} status: backlog`);
        return 0;
      }

      case "retry": {
        const id = requireOption(options.boardId, "--board-id");
        board.retry(id, actor);
        console.log(`task: ${id} status: backlog`);
        return 0;
      }

      case "block": {
        const id = requireOption(options.boardId, "--board-id");
        board.block(
          id,
          actor,
          requireOption(options.boardReason, "--board-reason"),
          options.boardToken,
        );
        console.log(`task: ${id} status: blocked`);
        return 0;
      }

      default:
        throw new CliInputError(
          `unknown --board-task action: ${action} (add|set-flow|claim|start|submit|accept|rework|retry|block|cancel|await-spec|spec-ready|reset-stack)`,
        );
    }
  } catch (error) {
    return reportBoardError(error);
  } finally {
    board?.close();
  }
}


export interface TeamRunFlags {
  autoLead: boolean;
  maxRounds?: number;
  maxCost?: number;
  maxParallel?: number;
  maxAttempts?: number;
  keepWorktrees: boolean;
  taskIds?: string[];
  agent: string;
  actor?: string;
  /** An explicit --model wins over task and agent models. */
  modelExplicit: boolean;
}

/**
 * Maps CLI flags (and the `maxCost` default from deus.json) to runner options.
 * Exported so a test can prove the flags are wired instead of accepted and
 * dropped.
 */
type TeamFlagInput = Pick<
  CliOptions,
  | "teamAutoLead"
  | "teamMaxRounds"
  | "maxCostExplicit"
  | "maxCost"
  | "noMaxCost"
  | "teamParallel"
  | "teamMaxAttempts"
  | "teamKeepWorktrees"
  | "teamTasks"
  | "agent"
  | "boardActor"
  | "modelExplicit"
>;

export function teamRunFlags(options: TeamFlagInput, config: DeusConfig): TeamRunFlags {
  return {
    autoLead: options.teamAutoLead,
    maxRounds: options.teamMaxRounds,
    maxCost: configuredMaxCost(options, config),
    maxParallel: options.teamParallel,
    maxAttempts: options.teamMaxAttempts,
    keepWorktrees: options.teamKeepWorktrees,
    taskIds: options.teamTasks
      ?.split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    agent: options.agent ?? "build",
    actor: options.boardActor,
    modelExplicit: options.modelExplicit,
  };
}

/** Model output must not be able to forge the line-based summary. */
function oneLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u001b]/g, "").trim();
}

/** A run id no other run (or pipeline) already owns. */
export function freshRunIdFor(projectDir: string): string {
  let runId = makeRunId();
  while (fs.existsSync(runDirFor(projectDir, runId))) {
    runId = `${makeRunId()}${crypto.randomBytes(2).toString("hex")}`;
  }
  return runId;
}

/**
 * A resumed run keeps the id it was started with. A new run needs an id no
 * other run (or pipeline) already owns: the directory, worktree and branch are
 * derived from it.
 */
export function teamRunIdFor(projectDir: string, resume?: string): string {
  return resume ?? freshRunIdFor(projectDir);
}

export function teamResumeCommand(
  input: {
    projectDir: string;
    teamName: string;
    runId: string;
    model: string;
    modelExplicit?: boolean;
  },
  cliPath = fileURLToPath(import.meta.url),
): string {
  const model = input.modelExplicit ? ` --model ${shellQuote(input.model)}` : "";
  return (
    `${shellQuote(process.execPath)} --import tsx ${shellQuote(cliPath)} ` +
    `--cwd ${shellQuote(input.projectDir)} --team-run ` +
    `--team-name ${shellQuote(input.teamName)} --resume ${shellQuote(input.runId)}${model}`
  );
}

export interface SwarmRunFlags {
  agents?: string[];
  limits: Partial<SwarmLimits>;
  agent: string;
  modelExplicit: boolean;
}

type SwarmFlagInput = Pick<
  CliOptions,
  | "swarmAgents"
  | "swarmMaxHandoffs"
  | "swarmMaxIterations"
  | "swarmExecutionTimeoutMs"
  | "swarmNodeTimeoutMs"
  | "agent"
  | "modelExplicit"
>;

/** CLI limits override `deus.json`; anything absent falls back to RUN defaults. */
export function swarmRunFlags(options: SwarmFlagInput, config: DeusConfig): SwarmRunFlags {
  return {
    agents: options.swarmAgents
      ?.split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    limits: {
      maxHandoffs: options.swarmMaxHandoffs ?? config.swarm?.maxHandoffs,
      maxIterations: options.swarmMaxIterations ?? config.swarm?.maxIterations,
      executionTimeoutMs: options.swarmExecutionTimeoutMs ?? config.swarm?.executionTimeoutMs,
      nodeTimeoutMs: options.swarmNodeTimeoutMs ?? config.swarm?.nodeTimeoutMs,
    },
    agent: options.agent ?? "build",
    modelExplicit: options.modelExplicit,
  };
}

async function runSwarmCli(signal: AbortSignal, options: CliOptions): Promise<number> {
  const projectDir = path.resolve(options.cwd);
  if (options.task.trim().length === 0) {
    throw new CliInputError("--swarm requires a task");
  }

  ensureDeusDir(projectDir);
  const config = loadConfig(projectDir);
  const flags = swarmRunFlags(options, config);
  // Policy and registry errors must fail before discovery, like team runs.
  const policy = loadPolicy(resolvePolicyPath(options, config, projectDir));
  const registry = loadRegistry(projectDir);
  const client = await createOpenCodeClient(signal);
  const liveAgents = await listAgentRefs(client, projectDir, { signal });
  const runId = freshRunIdFor(projectDir);

  try {
    const result = await runSwarm(client, {
      projectDir,
      runId,
      task: options.task,
      entryAgent: flags.agent,
      agents: flags.agents ?? [flags.agent],
      model: options.model,
      modelProfile: config.modelProfile ?? DEFAULT_MODEL_PROFILE,
      modelExplicit: flags.modelExplicit,
      registry,
      liveAgents,
      policy,
      limits: flags.limits,
      maxCost: configuredMaxCost(options, config),
      signal,
      onProgress: (line) => log(`swarm: ${line}`),
    });

    console.log(
      `swarm: status=${result.status} iterations=${result.iterations} ` +
        `handoffs=${result.handoffs} cost=${formatCost(result.cost, true, result.costKnown)}` +
        `${result.reason ? ` reason=${oneLine(result.reason)}` : ""}`,
    );
    if (result.report !== undefined) {
      console.log(`swarm: summary: ${oneLine(result.report.summary)}`);
    }
    console.log(`artifacts: ${runDirFor(projectDir, result.runId)}`);
    return swarmExitCode(result);
  } catch (error) {
    if (error instanceof SwarmError) {
      console.error(`error: ${error.code}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/**
 * The short final-gate line printed after `teamSummaryLine`. A run gate never
 * launched (`skipped`/absent) prints nothing; the report segment is omitted
 * when the artifact could not be written (`report === undefined`).
 */
export function finalGateLine(verdict?: FinalGateVerdict): string {
  if (verdict === undefined || verdict.status === "skipped") return "";
  if (verdict.status === "passed") {
    return (
      `final-gate: pass baseline=${verdict.baselineHead.slice(0, 7)} ` +
      `head=${verdict.head.slice(0, 7)}` +
      `${verdict.report !== undefined ? ` report=${verdict.report}` : ""}`
    );
  }
  return (
    `final-gate: fail — ${oneLine(verdict.error)}` +
    `${verdict.failedChecks.length > 0 ? `; failed=${verdict.failedChecks.join(",")}` : ""}` +
    `${verdict.report !== undefined ? `; report=${verdict.report}` : ""}`
  );
}

/** The final `team:` line; pure so its shape is testable without a live run. */
export function teamSummaryLine(result: TeamRunResult): string {
  return (
    `team: merged=${result.merged} review=${result.review} blocked=${result.blocked} ` +
    `errors=${result.errors} skipped=${result.skipped} waiting=${result.waiting} ` +
    `awaiting_spec=${result.awaitingSpec} ` +
    `rounds=${result.rounds} cost=${formatCost(result.cost, true, result.costKnown)} ` +
    `lead=${formatCost(result.leadCost, true, result.leadCostKnown)}` +
    `${result.costCapped ? " stopped-by-cost" : ""} run=${result.runId}`
  );
}

/**
 * Cold start on a fresh directory can answer with an incomplete scoped
 * `agent.list`. When a stack card is selected and a required role is missing,
 * re-query both sources exactly once. The returned `agents`/`plan` always come
 * from the same attempt, so `assertStackAvailability` sees the same list.
 * After one retry a still-missing role throws the same factual error as
 * `resolveStackAgents` (no session, claim or board mutation).
 */
export async function discoverTeamAgentsWithRetry(
  discover: () => Promise<{ agents: AgentRef[]; plan: PlanAgent[] }>,
  needStack: boolean,
): Promise<{ agents: AgentRef[]; plan: PlanAgent[]; discoveries: number }> {
  const first = await discover();
  if (!needStack) return { ...first, discoveries: 1 };
  const missing = missingStackRoles(first.plan);
  if (missing.length === 0) return { ...first, discoveries: 1 };

  const second = await discover();
  const stillMissing = missingStackRoles(second.plan);
  if (stillMissing.length > 0) {
    throw new Error(`stack role agent "${stillMissing[0]}" is not available`);
  }
  return { ...second, discoveries: 2 };
}

async function runTeam(signal: AbortSignal, options: CliOptions): Promise<number> {
  const projectDir = path.resolve(options.cwd);
  const teamName = options.teamName as string;
  const config = loadConfig(projectDir);
  const checks = resolveChecks(config, projectDir);
  const board = openBoard(projectDir);

  try {
    const team = board.getTeamByName(teamName);
    if (!team) {
      throw new TeamError("not_found", `team not found: ${teamName}`);
    }

    const flags = teamRunFlags(options, config);

    // A resumed run keeps its id: worktrees, branches and the checkpoint all
    // hang off it. A checkpoint of another team (or a pipeline) is refused
    // before discovery, so a typo costs no session.
    let resumeRecord: TeamRunRecord | undefined;
    if (options.resume !== undefined) {
      try {
        validateRunId(options.resume);
        resumeRecord = loadTeamRun(projectDir, options.resume);
      } catch (error) {
        if (error instanceof TeamRecordError) throw new TeamError(error.code, error.message);
        throw new TeamError(
          "invalid_input",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (resumeRecord !== undefined && resumeRecord.teamId !== team.teamId) {
        const owner =
          board.listTeams().find((row) => row.teamId === resumeRecord?.teamId)?.name ??
          resumeRecord.teamId;
        throw new TeamError(
          "invalid_input",
          `run ${options.resume} belongs to team "${owner}", not "${teamName}"`,
        );
      }
    }

    preflightCostCap(flags.maxCost, [options.model], "team");
    // Policy errors must fail before discovery, exactly like the pipeline path.
    const policy = loadPolicy(resolvePolicyPath(options, config, projectDir));
    // Team sessions run in per-task worktrees, but the agent header lives in
    // the project: that is where workspace and budget are declared.
    const registry = loadRegistry(projectDir);
    const policies = agentPolicies(registry);
    // The stack runtime decision is board-only and validated before the live
    // client: a bad selection must cost nothing and never reach a session.
    const stackTasks = selectedStackTasks(board, team.teamId, flags.taskIds);
    if (stackTasks.length > 0) {
      // The stack id set is static, so validate before the service discovery:
      // an unknown key must cost no client call, claim or session.
      try {
        validateStepModels(
          config.stepModels,
          STACK_STEP_MODELS_IDS.map((id) => ({ id, agent: "", task: "" })),
          "stack",
        );
      } catch (error) {
        throw new TeamError(
          "invalid_input",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    const client = await createOpenCodeClient(signal);
    const needStack = stackTasks.length > 0;
    const discovery = await discoverTeamAgentsWithRetry(async () => ({
      agents: await listAgentRefs(client, projectDir, { signal }),
      plan: await loadAgents(client, projectDir, { signal }),
    }), needStack);
    // Assignees are agent ids: the live list validates them and supplies the
    // agent's own model before any task session is opened.
    const agents = discovery.agents;
    // The stack runtime exists only when a selected card actually uses a stack
    // flow: an unselected stack card in the team never demands roles/models.
    let cardStack: Parameters<typeof runCodingTeam>[2]["cardStack"];
    if (needStack) {
      const stackAgents = resolveStackAgents(discovery.plan, registry);
      const modelFor = stackModelFor({
        projectDir,
        model: options.model,
        modelExplicit: options.modelExplicit,
        stepModels: config.stepModels,
        profile: config.modelProfile ?? DEFAULT_MODEL_PROFILE,
      });
      const stackExecutor = new SessionExecutor(client, {
        model: options.model,
        modelFor,
        policy,
        keepSessions: true,
        onLog: (line) => log(`team: ${line}`),
        workspaceFor: policies.workspaceFor,
      });
      cardStack = { agents: stackAgents, executor: stackExecutor, modelFor };
    }
    const runId = teamRunIdFor(projectDir, options.resume);
    if (options.resume !== undefined && resumeRecord === undefined) {
      log(`team: resume ${runId} has no team checkpoint; continuing from the board`);
    }
    const result = await runCodingTeam(client, board, {
      projectDir,
      teamId: team.teamId,
      runId,
      resume: options.resume !== undefined,
      model: options.model,
      checks,
      peerContext: config.team?.peerContext ?? "off",
      agents,
      policy,
      policies,
      ...(cardStack !== undefined ? { cardStack } : {}),
      timeoutMs: options.timeoutSeconds * 1_000,
      signal,
      onProgress: (line) => log(`team: ${line}`),
      ...flags,
    });

    for (const task of result.tasks) {
      const details = [
        `task: ${task.boardTaskId}`,
        task.status,
        `status: ${task.boardStatus ?? "-"}`,
        task.agent ? `agent: ${task.agent}` : undefined,
        task.model ? `model: ${task.model}` : undefined,
        task.branch ? `branch: ${task.branch}` : undefined,
        task.commit ? `commit: ${task.commit}` : undefined,
        task.gate ? `gate: ${task.gate.status}` : undefined,
        task.reason ? `reason: ${oneLine(task.reason)}` : undefined,
        task.lead ? `lead: ${task.lead.decision} (${oneLine(task.lead.reason)})` : undefined,
        task.cost !== undefined || task.costKnown === false
          ? `cost=${formatCost(task.cost, false, task.costKnown)}`
          : undefined,
      ].filter(Boolean);
      console.log(details.join(" "));
    }
    console.log(teamSummaryLine(result));
    const gateLine = finalGateLine(result.finalGate);
    if (gateLine.length > 0) console.log(gateLine);

    const exitCode = teamExitCode(result);
    if (exitCode !== 0) {
      console.log(
        `resume:   ${teamResumeCommand({
          projectDir,
          teamName,
          runId: result.runId,
          model: options.model,
          modelExplicit: options.modelExplicit,
        })}`,
      );
    }
    console.log(`artifacts: ${runDirFor(projectDir, result.runId)}`);

    return exitCode;
  } catch (error) {
    if (error instanceof TeamError) {
      console.error(`error: ${error.code}: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    board.close();
  }
}

/**
 * Loads a checkpoint the conduct flags may act on. Any other run kind is
 * refused by name, before `.deus` is created and before the service is touched.
 */
function loadConductRunState(projectDir: string, runId: string): RunState {
  let state: RunState;
  try {
    state = loadRunState(projectDir, runId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/belongs to a team run/.test(message)) {
      throw new CliInputError(`run ${runId} is not a conduct run`);
    }
    throw error;
  }
  if (state.pipeline !== "conduct") {
    throw new CliInputError(`run ${runId} is not a conduct run`);
  }
  // A checkpoint that cannot be continued is refused by name before any
  // service call, worktree or session (same contract as the team checkpoint).
  validateConductorCheckpoint(state);
  return state;
}

/* ------------------------------ review round ------------------------------- */

const REVIEW_COMMANDS = ["freeze", "packet", "verify", "record"] as const;

type ReviewCommand = (typeof REVIEW_COMMANDS)[number];

/** Flags a review subcommand may carry, on top of the shared `--cwd`. */
const REVIEW_FLAGS = new Set([
  "--task-dir",
  "--round",
  "--target",
  "--paths",
  "--owner-continue",
  "--file",
  "--method-baseline",
  "--lanes",
  "--head",
  "--diff-file",
  "--status",
  "--lane",
  "--unavailable",
  "--cwd",
]);

function reviewJson(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function parseReviewRound(raw: string | undefined): number {
  if (raw === undefined) throw new CliInputError("--round is required");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new CliInputError(`--round must be a positive integer: ${raw}`);
  }
  return value;
}

/**
 * Runs one review-round subcommand (SPEC "Команды и правила fail-closed").
 * Success: exit 0 with compact JSON `{ok:true, ...}` on stdout. Any refusal —
 * a CLI input error or a `ReviewRoundError`: exit 1 with JSON
 * `{ok:false, reason, message}` on stdout, no stack trace and no silent 0.
 */
function runReviewRoundCommand(options: CliOptions): number {
  const command = options.reviewCommand;
  if (command === undefined) return 0; // parseArgs sets it on this path
  try {
    return runReviewRound(options, command);
  } catch (error) {
    if (error instanceof ReviewRoundError) {
      reviewJson({ ok: false, command, reason: error.reason, message: error.message });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      reviewJson({ ok: false, command, reason: "invalid_arguments", message });
    }
    return 1;
  }
}

function runReviewRound(options: CliOptions, command: ReviewCommand): number {
  // F8 (SPEC "Команды и правила fail-closed"): parse-level argument errors
  // (unknown flag, missing value, invalid shared-flag value) exit as JSON on
  // stdout, never as a stack trace on stderr.
  if (options.reviewParseError !== undefined) throw options.reviewParseError;
  for (const flag of options.seenFlags ?? []) {
    if (!REVIEW_FLAGS.has(flag)) {
      throw new CliInputError(`${command} cannot be combined with ${flag}`);
    }
  }
  if (options.task.length > 0) {
    throw new CliInputError(`${command} does not take a positional task`);
  }

  const cwd = options.cwd;
  const taskDir = path.resolve(cwd, requireOption(options.taskDir, "--task-dir"));
  const round = parseReviewRound(options.round);

  if (command === "freeze") {
    const revision = freeze({
      taskDir,
      round,
      target: path.resolve(cwd, requireOption(options.target, "--target")),
      paths: options.paths,
      ownerContinue: options.ownerContinue,
    });
    reviewJson({ ok: true, command, round, revision });
    return 0;
  }

  if (command === "packet") {
    const pinned = packet({
      taskDir,
      round,
      file: path.resolve(cwd, requireOption(options.file, "--file")),
      methodBaseline:
        options.methodBaseline === undefined ? undefined : path.resolve(cwd, options.methodBaseline),
      lanes: options.lanes,
    });
    reviewJson({ ok: true, command, round, packet: pinned });
    return 0;
  }

  if (command === "verify") {
    const report = verify({
      taskDir,
      round,
      head: options.head,
      diffFile: options.diffFile === undefined ? undefined : path.resolve(cwd, options.diffFile),
      paths: options.paths,
    });
    reviewJson({ ok: true, command, round, report });
    return 0;
  }

  const result = record({
    taskDir,
    round,
    status: requireOption(options.status, "--status") as RoundStatus,
    lanes: (options.laneSpecs ?? []).map((spec) => parseLaneClaim(spec)),
    unavailable: options.unavailableLanes,
    head: options.head,
    diffFile: options.diffFile === undefined ? undefined : path.resolve(cwd, options.diffFile),
    paths: options.paths,
  });
  reviewJson({ ok: true, command, round, receipt: result.receipt, verdict: result.verdict });
  return 0;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  // Review-round subcommands are pure filesystem/git operations over the
  // review-round-* modules: no .deus, no service, no lock. Every refusal
  // exits 1 with JSON `{ok:false, reason}` on stdout (fail-closed).
  if (options.reviewCommand !== undefined) {
    process.exitCode = runReviewRoundCommand(options);
    return;
  }

  {
    const earlyMode =
      options.smoke ||
      options.swarm ||
      options.teamRun ||
      options.teamAdd === true ||
      options.board ||
      options.boardGraph ||
      options.boardTask !== undefined ||
      options.boardMessage !== undefined ||
      options.boardFromPlan !== undefined ||
      options.wake ||
      options.wakeStatus ||
      options.wakeRegister !== undefined ||
      options.planOnly;
    if (options.mission !== undefined && earlyMode) {
      throw new CliInputError("--mission is only valid with the auto pipeline");
    }
    if (options.approveMission && earlyMode) {
      throw new CliInputError("--approve-mission is only valid with the auto pipeline");
    }
  }

  const controller = new AbortController();
  let signalCount = 0;
  const onSignal = (signal: string): void => {
    signalCount++;
    if (signalCount > 1) process.exit(130);
    log(`${signal}: interrupting...`);
    controller.abort();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  if (options.smoke) {
    process.exitCode = await runSmoke(options, controller.signal);
    return;
  }

  if (options.swarm) {
    process.exitCode = await runSwarmCli(controller.signal, options);
    return;
  }

  if (options.teamRun) {
    process.exitCode = await runTeam(controller.signal, options);
    return;
  }

  if (options.teamAdd) {
    process.exitCode = runTeamAdd(path.resolve(options.cwd), options);
    return;
  }

  if (options.boardMessage !== undefined) {
    process.exitCode = runBoardMessage(path.resolve(options.cwd), options);
    return;
  }

  if (options.boardTask !== undefined) {
    process.exitCode = runBoardTask(path.resolve(options.cwd), options);
    return;
  }

  // Before `ensureDeusDir`: the adapter owns `.deus` and the board itself.
  if (options.boardFromPlan !== undefined) {
    process.exitCode = runBoardFromPlan(path.resolve(options.cwd), options);
    return;
  }

  // Before `ensureDeusDir`: prune enumeration is read-only (M-15).
  if (options.prune) {
    process.exitCode = runPrune(options);
    return;
  }

  if (options.board) {
    process.exitCode = showBoard(path.resolve(options.cwd));
    return;
  }

  if (options.boardGraph) {
    process.exitCode = showBoardGraph(path.resolve(options.cwd), options);
    return;
  }

  if (options.wakeStatus) {
    process.exitCode = showWakeStatus(path.resolve(options.cwd));
    return;
  }

  if (options.wake || options.wakeRegister !== undefined) {
    process.exitCode = await runWake(path.resolve(options.cwd), options, controller.signal);
    return;
  }

  if (options.resume && options.fromPlan) {
    throw new Error("--resume cannot be combined with --from-plan");
  }

  if (options.planOnly && options.resume) {
    throw new Error("--plan-only cannot be combined with --resume");
  }

  if (options.planOnly && options.fromPlan) {
    throw new Error("--plan-only cannot be combined with --from-plan");
  }

  const projectDir = path.resolve(options.cwd);

  // Conduct-specific flag validation, before any `.deus` is created and before
  // the service is touched: a wrong mode combination must cost nothing.
  const conductRequested = options.conduct || options.answer !== undefined;
  let conductResumeState: RunState | undefined;
  if (options.resume && (conductRequested || options.autonomyExplicit)) {
    conductResumeState = loadConductRunState(projectDir, options.resume);
  }
  if (options.autonomyExplicit && !options.conduct) {
    const conductResume =
      conductResumeState?.pipeline === "conduct" || options.answer !== undefined;
    if (!conductResume) {
      throw new CliInputError("--autonomy requires --conduct or a conduct resume");
    }
  }
  if (options.answer !== undefined) {
    const checkpoint = conductResumeState?.conductor;
    if (checkpoint?.phase !== "waiting" || !checkpoint.waiting) {
      throw new CliInputError(`run ${options.resume} is not waiting for an answer`);
    }
  }

  ensureDeusDir(projectDir);
  const config = loadConfig(projectDir);

  if (options.planOnly && !options.pipelineExplicit && config.pipeline === "stack") {
    throw new CliInputError("--plan-only cannot be used when deus.json selects the stack pipeline");
  }

  if (options.planOnly && (options.mission !== undefined || config.mission !== undefined)) {
    throw new CliInputError("--mission is not valid with --plan-only");
  }

  if (options.planOnly) {
    process.exitCode = await runPlanOnly(options, projectDir, config, controller.signal);
    return;
  }

  if (!options.task && !options.resume && !options.fromPlan) {
    printHelp();
    throw new Error("task is required (or use --resume)");
  }

  const state =
    conductResumeState ?? (options.resume ? loadRunState(projectDir, options.resume) : undefined);
  // Every resume path validates a conduct checkpoint, including a bare
  // `--resume` that derives the mode from the checkpoint itself.
  if (state?.pipeline === "conduct") validateConductorCheckpoint(state);
  const runId = state?.runId ?? makeRunId();
  let task = state?.task ?? options.task;

  let pipelineName: string;
  if (state) {
    pipelineName = state.pipeline;
  } else if (options.conduct) {
    pipelineName = "conduct";
  } else if (options.fromPlan) {
    pipelineName = "plan";
  } else if (options.direct) {
    pipelineName = "direct";
  } else if (options.pipelineExplicit) {
    pipelineName = options.pipeline;
  } else {
    pipelineName = config.pipeline ?? "build";
  }

  if (options.approveSpec && pipelineName !== "stack") {
    throw new Error("--approve-spec is only valid for a stack pipeline resume");
  }
  if (options.mission !== undefined && pipelineName !== "auto") {
    throw new Error("--mission is only valid for the auto pipeline");
  }
  if (options.approveMission && (pipelineName !== "auto" || !options.resume)) {
    throw new Error("--approve-mission is only valid for an auto pipeline resume");
  }

  // An explicit autonomy on a conduct resume overrides the checkpoint before
  // the waiting shortcut: the waiting path must persist it, otherwise the
  // answer would later resume under the old (possibly looser) level.
  if (pipelineName === "conduct" && state?.conductor && options.autonomyExplicit) {
    state.conductor.autonomy = options.autonomy;
    persistRunState(runDirFor(projectDir, runId), state);
  }

  // Waiting without an answer: print the checkpoint and its commands, touch no
  // session, take no lock and create no worktree.
  if (
    pipelineName === "conduct" &&
    state?.conductor?.phase === "waiting" &&
    options.answer === undefined
  ) {
    printHumanResult({ runDir: runDirFor(projectDir, runId), state });
    process.exitCode = 2;
    return;
  }

  // Mission resolution/loading happens before service discovery: an invalid
  // contract costs no session. The binding's safe-id is validated before any
  // path is built from it.
  let missionOption:
    | {
        contract: MissionContract;
        hash: string;
        filePath: string;
        approvalPath: string;
        approve: boolean;
      }
    | undefined;
  let missionPath: string | undefined;
  if (
    pipelineName === "auto" &&
    (options.mission !== undefined || config.mission !== undefined || state?.mission !== undefined)
  ) {
    const binding =
      state?.mission !== undefined
        ? parseMissionBinding(state.mission, path.join(runDirFor(projectDir, runId), "run.json"))
        : undefined;
    missionPath = resolveMissionPath(projectDir, {
      cliPath: options.mission,
      configMission: config.mission,
      bindingId: binding?.id,
    });
    const loaded = loadMissionContract(missionPath);
    if (binding && loaded.contract.id !== binding.id) {
      throw new Error(
        `mission id mismatch: binding "${binding.id}" does not match contract "${loaded.contract.id}" at ${missionPath}`,
      );
    }
    missionOption = {
      contract: loaded.contract,
      hash: loaded.hash,
      filePath: missionPath,
      approvalPath: approvalPathFor(missionPath),
      approve: options.approveMission,
    };
  }
  if (pipelineName === "stack" && options.agent !== undefined) {
    throw new CliInputError("--pipeline stack cannot be combined with --agent");
  }

  const model = options.modelExplicit
    ? options.model
    : (state?.model ??
      config.model ??
      (pipelineName === "conduct" ? CONDUCT_DEFAULT_MODEL : DEFAULT_MODEL));
  const modelExplicit = options.modelExplicit || state?.modelExplicit === true;
  assertModelRef(model, options.modelExplicit ? "--model" : "run model");
  const timeoutSeconds = options.timeoutExplicit
    ? options.timeoutSeconds
    : (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS);
  const maxCost = configuredMaxCost(options, config);
  const modelProfile = config.modelProfile ?? DEFAULT_MODEL_PROFILE;

  // Static step ids are known before service discovery. Validate stepModels and
  // their prices here so a typo cannot create a session or worktree first.
  let staticSteps: PipelineStepDef[] | undefined;
  if (
    state?.plan?.length ||
    pipelineName === "auto" ||
    pipelineName === "plan" ||
    pipelineName === "stack" ||
    pipelineName === "conduct"
  ) {
    staticSteps = undefined;
  } else if (pipelineName === "direct") {
    staticSteps = [
      {
        id: "direct",
        agent: options.agent ?? state?.steps[0]?.agent ?? "build",
        task: "{task}",
        gate: true,
      },
    ];
  } else {
    staticSteps = getPipeline(pipelineName);
  }

  if (config.stepModels !== undefined) {
    if (staticSteps === undefined) {
      throw new Error(`stepModels is not supported for pipeline "${pipelineName}"`);
    }
    validateStepModels(config.stepModels, staticSteps, pipelineName);
  }

  if (config.pipelineAgents !== undefined) {
    if (staticSteps === undefined) {
      throw new Error(`pipelineAgents is not supported for pipeline "${pipelineName}"`);
    }
    if (pipelineName === "direct") {
      throw new CliInputError('pipelineAgents is not supported for pipeline "direct"; use --agent');
    }
    validatePipelineAgents(config.pipelineAgents, staticSteps, pipelineName);
    // Bind roles before the model resolver sees the steps, so a mapped agent
    // brings its own frontmatter/profile model instead of the original one.
    staticSteps = applyPipelineAgents(staticSteps, config.pipelineAgents);
  }

  if (staticSteps !== undefined) {
    const profiled = applyModelProfile(staticSteps, modelProfile);
    preflightCostCap(
      maxCost,
      modelExplicit
        ? [model]
        : profiled.map((step) =>
            resolveStepModel({
              step,
              stepModels: config.stepModels,
              profile: modelProfile,
              fallback: model,
            }),
          ),
      "pipeline steps",
    );
  } else {
    // On a conduct resume the checkpoint's conductor model is the one the
    // session actually runs, so the cap preflights that model, not the CLI one.
    const conductorModel =
      pipelineName === "conduct" ? (state?.conductor?.model ?? model) : model;
    preflightCostCap(
      maxCost,
      [conductorModel],
      pipelineName === "conduct" ? "conductor" : "pipeline",
    );
  }

  if (state && maxCost !== undefined && !isRunCostKnown(state)) {
    throw new Error("pipeline: checkpoint cost is unknown; --max-cost cannot be enforced safely");
  }
  const useWorktree = options.worktreeExplicit
    ? options.worktree
    : (config.worktree ?? true);
  const merge = options.mergeExplicit ? options.merge : (config.merge ?? true);
  const baseline = options.baselineExplicit
    ? options.baseline
    : (config.baseline ?? true);
  const checks = options.gate ? resolveChecks(config, projectDir) : [];

  if (options.gate && checks.length === 0) {
    log(
      "warning: no checks configured; the gate is disabled. Add checks to deus.json to verify runs.",
    );
  }

  // Structural DAG preflight (SPEC A8): a plan document is validated before the
  // service is touched, so an invalid graph, a steps+nodes mix, a document with
  // neither shape or a --dag-parallel on a linear plan costs no session. A linear
  // plan file passes through untouched and is validated later against the live
  // agent list.
  if (options.fromPlan !== undefined) {
    const raw = readPlanFile(options.fromPlan);
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const doc = raw as { steps?: unknown; nodes?: unknown };
      if (doc.nodes !== undefined && doc.steps !== undefined) {
        throw new CliInputError("plan must contain either steps or nodes, not both");
      }
      if (doc.nodes !== undefined) {
        validateDagPlan(raw);
      } else if (doc.steps === undefined) {
        throw new CliInputError("plan must contain either steps or nodes");
      } else if (options.dagParallel !== undefined) {
        throw new CliInputError("--dag-parallel requires a DAG plan (--from-plan with nodes)");
      }
    }
  }

  // Service discovery/ensure is bounded and happens before the project lock,
  // so a silent local service cannot leave a live runner holding that lock.
  const openCodeRuntime = await createOpenCodeRuntime(controller.signal);
  const client = openCodeRuntime.client;

  // Opt-in step bindings are checked against the live agent list before the
  // lock, the worktree and the first session, so a typo costs nothing.
  if (config.pipelineAgents !== undefined) {
    const liveAgents = await loadAgents(client, projectDir, { signal: controller.signal });
    assertPipelineAgentsAvailable(
      config.pipelineAgents,
      liveAgents.map((agent) => agent.name),
    );
  }

  // The conductor is an agent like any other: a missing role fails before the
  // lock and the worktree, with the same clear message as missing stack roles.
  // The same live list is the membership check of every `spawn` handler.
  let conductAgents: AgentRef[] | undefined;
  if (pipelineName === "conduct") {
    const conductorAgent = state?.conductor?.agent ?? CONDUCT_AGENT;
    const liveAgents = await loadAgents(client, projectDir, { signal: controller.signal });
    conductAgents = liveAgents.map((agent) => ({ id: agent.name, model: agent.model }));
    if (
      !liveAgents.some((agent) => agent.name.toLowerCase() === conductorAgent.toLowerCase())
    ) {
      throw new Error(
        `conductor agent "${conductorAgent}" is not available: add .opencode/agents/deus-conductor.md to the project`,
      );
    }
  }

  // A pipeline writes the same project worktree, `.deus/worktrees` and git
  // index as a team run, so it takes the same project lock. An exception here
  // leaves the file behind; the next run steals it by a dead pid.
  const runLock = acquireProjectLock(
    projectDir,
    runId,
    pipelineName === "conduct" ? "conduct" : "pipeline",
  );
  // Exceptions and normal exits both release; SIGKILL leaves the file and the
  // next run takes it over by a dead pid.
  process.once("exit", () => runLock.release());

  let workDir: string;
  let worktreeUsed: boolean;
  let baseCommit: string | undefined;
  let baseBranch: string | undefined;

  if (state) {
    workDir = state.workDir;
    worktreeUsed = state.worktree;
    baseCommit = state.baseCommit;
    baseBranch = state.baseBranch;
    log(`resuming ${runId} from ${state.steps.length} recorded step(s)`);
  } else {
    if (useWorktree) warnAboutDirtyTree(projectDir);
    const prepared = prepareWorkdir(projectDir, runId, useWorktree, log);
    workDir = prepared.workDir;
    worktreeUsed = prepared.worktree;
    baseCommit = prepared.baseCommit;
    baseBranch = prepared.baseBranch;
    ensureDeusDir(workDir);
  }

  // The conductor writes notes to <workDir>/.context. The runner creates the
  // directory before the first session and keeps it out of the worktree's git
  // view; in-place notes stay untracked because the runner never commits there.
  // Other pipelines do not use it.
  if (pipelineName === "conduct") {
    prepareConductContext(workDir, { inPlace: !worktreeUsed, onLog: log });
  }

  let steps: PipelineStepDef[];
  let initialPlan: PlanStep[] | undefined;
  let dag: DagPlan | undefined;
  if (staticSteps !== undefined) {
    steps = staticSteps;
  } else if (state?.dag === undefined && state?.plan?.length) {
    // A DAG checkpoint carries its plan under `dag`; runPipeline derives the
    // steps from `state.dag` itself, so no steps are rebuilt here.
    steps = planToSteps(state.plan);
  } else {
    steps = [];
  }

  // A resumed run keeps using role/agent models: `state.model` is the fallback,
  // not a new explicit choice. Profile and frontmatter are resolved per step.
  const registry = loadRegistry(workDir);
  if (staticSteps !== undefined) {
    steps = applyModelProfile(steps, modelProfile, registry);
  }
  const stackAgents =
    pipelineName === "stack"
      ? resolveStackAgents(await loadAgents(client, workDir, { signal: controller.signal }), registry)
      : undefined;
  const policies = agentPolicies(registry);
  for (const agent of policies.missing([
    ...(stackAgents ? STACK_ROLES.map((role) => stackAgents[role]) : []),
    ...(stackAgents?.implementerLocal ? [stackAgents.implementerLocal] : []),
    ...steps.map((step) => step.agent),
  ])) {
    log(`agent "${agent}" has no entry in .opencode/agents; workspace and budget are not applied`);
  }
  const activeStepModels = staticSteps === undefined ? undefined : config.stepModels;
  const activeProfile =
    staticSteps === undefined && pipelineName !== "stack" ? undefined : modelProfile;
  const modelFor = (step: PipelineStepDef): string =>
    resolveStepModel({
      step,
      explicitModel: modelExplicit ? model : undefined,
      stepModels: activeStepModels,
      profile: activeProfile,
      registry,
      fallback: model,
    });
  if (pipelineName !== "conduct") {
    preflightCostCap(
      maxCost,
      modelExplicit
        ? [model]
        : [
            model,
            ...registry.list().flatMap((agent) => (agent.model ? [agent.model] : [])),
            ...steps.map(modelFor),
            ...(stackAgents
              ? STACK_ROLES.map((role) =>
                  modelFor({ id: role, agent: stackAgents[role], task: "" }),
                )
              : []),
          ],
      "pipeline agents",
    );
  }
  const policy = loadPolicy(resolvePolicyPath(options, config, projectDir));
  const executor = new SessionExecutor(client, {
    model,
    modelFor,
    policy,
    keepSessions: true,
    onLog: log,
    workspaceFor: policies.workspaceFor,
  });

  if (options.fromPlan) {
    const agents = await loadAgents(client, workDir, { signal: controller.signal });
    const document = parsePlanDocument(readPlanFile(options.fromPlan), agents);
    if (document.kind === "steps") {
      if (options.dagParallel !== undefined) {
        throw new CliInputError("--dag-parallel requires a DAG plan (--from-plan with nodes)");
      }
      const plan = document.plan;
      steps = planToSteps(plan.steps);
      initialPlan = plan.steps;
      if (!task) task = plan.goal;
      preflightCostCap(
        maxCost,
        modelExplicit ? [model] : steps.map(modelFor),
        "from-plan steps",
      );
    } else {
      dag = document.plan;
      steps = [];
      if (!task) task = dag.goal;
      preflightCostCap(
        maxCost,
        modelExplicit
          ? [model]
          : dag.nodes
              .filter((node) => node.agent !== undefined)
              .map((node) => modelFor({ id: node.id, agent: node.agent ?? "", task: "" })),
        "from-plan nodes",
      );
    }
  }

  const planner =
    pipelineName === "auto" && !state?.plan
      ? { agents: await loadAgents(client, workDir, { signal: controller.signal }) }
      : undefined;

  if (
    !state &&
    steps.length === 0 &&
    !dag &&
    !planner &&
    pipelineName !== "stack" &&
    pipelineName !== "conduct"
  ) {
    throw new Error(`pipeline "${pipelineName}" has no steps`);
  }

  const conductRuntime: ConductorRuntime = {
    createSession: (input) => createRunnerSession(client, input),
    followUp: (input) => followUp(client, input),
    // Errors are propagated: a failed cancel must say so, not look cancelled.
    interruptSession: (sessionID) => interruptSessionStrict(client, sessionID),
    sessionBaseline: (sessionID, input) => readSessionBaseline(client, sessionID, input),
    // Resume reads one session: its outcome is the only proof of what a turn
    // did, its busy stamps say whether a turn is running now, and the message
    // tail after the child's last prompt only feeds the summary. Undefined
    // means the session is gone (the child becomes lost, never a blind retry).
    sessionInfo: async (sessionID, input) => {
      const deadlineAt = input?.deadlineAt ?? Date.now() + DEFAULT_HTTP_TIMEOUT_MS;
      const context = {
        signal: input?.signal,
        deadlineAt,
        httpTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
      };
      try {
        const info = await withRequestDeadline(
          context.signal,
          deadlineAt,
          DEFAULT_HTTP_TIMEOUT_MS,
          "session.get(resume)",
          (signal) => client.session.get({ sessionID }, { signal }),
        );
        let lastText: string | undefined;
        try {
          const messages = await listSessionMessages(client, sessionID, context);
          const boundary =
            input?.afterPromptId === undefined
              ? -1
              : findBoundaryById(messages, input.afterPromptId);
          if (input?.afterPromptId === undefined || boundary >= 0) {
            const answers = boundary >= 0 ? answerAfter(messages, boundary) : messages;
            lastText = answers
              .map(assistantText)
              .filter((part) => part.trim().length > 0)
              .at(-1)
              ?.trim();
          }
        } catch {
          // The summary is optional evidence; its read failure does not fail resume.
          lastText = undefined;
        }
        return {
          outcome: info.outcome,
          busy:
            info.time.busy !== undefined &&
            (info.time.idle === undefined || info.time.busy > info.time.idle),
          cost: info.cost,
          tokens: info.tokens ? toTokens(info.tokens) : undefined,
          updated: info.time.updated,
          ...(lastText === undefined || lastText.length === 0 ? {} : { lastText }),
        };
      } catch (error) {
        // Only a proven "session not found" is gone (undefined); a timeout or
        // a 5xx must fail the resume loudly instead of marking children lost.
        if (isSessionGoneError(error)) return undefined;
        throw error;
      }
    },
    waitTurn: (input) => waitForSessionTurn(client, input),
    pendingPermissions: async (sessionID, input) => {
      const deadlineAt = input?.deadlineAt ?? Date.now() + DEFAULT_HTTP_TIMEOUT_MS;
      const requests = await withRequestDeadline(
        input?.signal,
        deadlineAt,
        DEFAULT_HTTP_TIMEOUT_MS,
        "permission.list",
        (signal) => client.permission.list({ sessionID }, { signal }),
      );
      return requests.map((request) => ({
        requestID: request.id,
        action: request.action,
        resources: request.resources,
      }));
    },
    replyPermission: async (input, replyOptions) => {
      const deadlineAt = replyOptions?.deadlineAt ?? Date.now() + DEFAULT_HTTP_TIMEOUT_MS;
      await withRequestDeadline(
        replyOptions?.signal,
        deadlineAt,
        DEFAULT_HTTP_TIMEOUT_MS,
        "permission.reply",
        (signal) =>
          client.permission.reply(
            {
              sessionID: input.sessionID,
              requestID: input.requestID,
              decision: input.decision,
              message: input.message,
            },
            { signal },
          ),
      );
    },
  };

  const conductBoard = pipelineName === "conduct" ? openBoard(projectDir) : undefined;
  const result =
    pipelineName === "conduct"
      ? await runConductor({
          runId,
          projectDir,
          workDir,
          worktree: worktreeUsed,
          baseCommit,
          baseBranch,
          task,
          model,
          modelExplicit,
          autonomy: options.autonomy,
          autonomyExplicit: options.autonomyExplicit,
          timeoutMs: timeoutSeconds * 1000,
          checks,
          baseline,
          agents: conductAgents ?? [],
          workspaceFor: policies.workspaceFor,
          maxCost,
          policy,
          board: conductBoard,
          answer: options.answer,
          resume: state,
          runtime: conductRuntime,
          mcp: { endpoint: openCodeRuntime.endpoint },
          signal: controller.signal,
          onLog: log,
        })
      : pipelineName === "stack" && stackAgents
      ? await runStack({
          agents: stackAgents,
          task,
          runId,
          projectDir,
          workDir,
          worktree: worktreeUsed,
          baseCommit,
          baseBranch,
          model,
          modelExplicit,
          timeoutMs: timeoutSeconds * 1000,
          maxCost,
          checks,
          baseline,
          executor,
          budgetFor: policies.budgetFor,
          onLog: log,
          resume: state,
          approveSpec: options.approveSpec,
          modelFor,
          fanout: config.fanout,
          signal: controller.signal,
          onProgress: printStackProgress,
        })
      : await runPipeline({
          steps,
          plan: initialPlan,
          dag: dag
            ? { goal: dag.goal, nodes: dag.nodes, parallel: options.dagParallel ?? 3 }
            : undefined,
          pipeline: pipelineName,
          task,
          runId,
          projectDir,
          workDir,
          worktree: worktreeUsed,
          baseCommit,
          baseBranch,
          model,
          modelExplicit,
          timeoutMs: timeoutSeconds * 1000,
          maxCost,
          checks,
          baseline,
          planner,
          executor,
          mission: missionOption,
          resume: state,
          signal: controller.signal,
          onProgress: printProgress,
        });

  // The contract may move between the closing pass and apply: re-check before
  // anything lands in the project, and stop for the human instead of merging.
  // The worktree must hold the accepted contract; the project tree may still
  // hold the version from baseCommit because the merge is pending.
  if (pipelineName === "conduct" && result.state.status === "succeeded") {
    try {
      assertContractsUnchanged(result.state.workDir, result.state);
      if (
        result.state.worktree &&
        path.resolve(projectDir) !== path.resolve(result.state.workDir)
      ) {
        assertProjectContractForApply(projectDir, result.state);
      }
    } catch (error) {
      if (!(error instanceof ContractChangedError)) throw error;
      suspendConductRun(result.state, result.runDir, error.change);
    }
  }

  if (pipelineName === "stack" && result.state.status === "succeeded") {
    try {
      assertStackDocumentsUnchanged(result.state);
    } catch (error) {
      result.state.status = "failed";
      result.state.error = `stack documents changed before apply: ${error instanceof Error ? error.message : String(error)}`;
      persistRunState(result.runDir, result.state);
    }
  }

  if (result.state.status === "succeeded" && worktreeUsed) {
    log("");
    log("applying changes...");
    const applied = await applyRun({
      projectDir,
      workDir,
      state: result.state,
      merge,
      resolve: {
        executor,
        timeoutMs: timeoutSeconds * 1000,
        checks,
        baseline: baseline ? result.state.baseline : undefined,
        maxCost,
        signal: controller.signal,
      },
      signal: controller.signal,
    });
    result.state.apply = applied;
    if (applied.aborted) {
      result.state.status = "interrupted";
      result.state.error = applied.reason ?? "run interrupted during apply";
    }
    persistRunState(result.runDir, result.state);

    if (applied.resolution) {
      const file = path.join(result.runDir, "conflict-resolution.md");
      const lines = [
        "# Conflict resolution",
        "",
        `- Session: \`${applied.resolution.sessionID || "none"}\``,
        `- Status: **${applied.resolution.status}**`,
        `- Cost: ${formatCost(
            applied.resolution.cost,
            applied.resolution.costEstimated,
            isCostKnown(applied.resolution),
          )}`,
        applied.resolution.error ? `- Error: ${applied.resolution.error}` : "",
        "",
        "## Output",
        "",
        applied.resolution.text || "(empty)",
      ];
      fs.writeFileSync(file, `${lines.filter((line) => line !== "").join("\n")}\n`, "utf-8");
    }
  }

  // The conduct finale: the post-merge final gate, the run card on the board
  // and the exit table. It runs after apply so the gate sees the merged tree,
  // and before the human summary so that summary prints the final gate.
  let conductExit: number | undefined;
  if (pipelineName === "conduct") {
    const finalized = await finalizeConductRun({
      runId,
      projectDir,
      runDir: result.runDir,
      state: result.state,
      checks,
      timeoutMs: timeoutSeconds * 1000,
      signal: controller.signal,
      board: conductBoard,
      mergeCommand: result.state.apply?.mergeCommand,
      log,
    });
    conductExit = finalized.exitCode;
  }

  printHumanResult(result, missionPath);

  const appliedStatus = result.state.apply?.status;
  const safeToCleanup =
    appliedStatus === "merged" ||
    appliedStatus === "no-changes" ||
    (!merge &&
      appliedStatus === "branch" &&
      result.state.apply?.commit !== undefined);

  if (options.cleanup && result.state.status === "succeeded" && worktreeUsed) {
    if (safeToCleanup) {
      removeWorkdir(projectDir, workDir);
      log(`worktree removed: ${workDir}`);
    } else {
      log("cleanup skipped: changes were not committed");
    }
  }

  if (options.json) {
    console.log(JSON.stringify(result.state, null, 2));
  }

  conductBoard?.close();

  const mergePending =
    merge &&
    worktreeUsed &&
    result.state.status === "succeeded" &&
    result.state.apply !== undefined &&
    result.state.apply.status !== "merged" &&
    result.state.apply.status !== "no-changes";

  runLock.release();
  process.exitCode =
    pipelineName === "conduct"
      ? (conductExit ?? conductExitCode(result.state))
      : pipelineName === "stack"
        ? stackExitCode(result.state, mergePending)
        : pipelineExitCode(result.state, mergePending);
}

/** True when this module is the program, not an import from a test. */
function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return fs.realpathSync(script) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    const code = (error as { code?: unknown }).code;
    const message = error instanceof Error ? error.message : String(error);
    console.error(typeof code === "string" ? `error: ${code}: ${message}` : `error: ${message}`);
    process.exitCode = 1;
  });
}
