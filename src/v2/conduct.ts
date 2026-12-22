import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  connectClientMcp,
  type ClientMcpConnection,
  type ClientMcpOptions,
} from "@opencode/client/mcp";
import { Service, type Endpoint } from "@opencode/client/service";

import type { AgentRef } from "./agents.ts";
import {
  buildConductTools,
  canTransitionChild,
  CHILD_MAX_ATTEMPTS,
  childAttempts,
  clipConductText,
  CONDUCT_CHILD_SUMMARY_MAX_CHARS,
  CONDUCT_MCP_NAME,
  CONDUCT_PLAN_MAX_BYTES,
  CONDUCT_TOOL_NAMES,
  checkConductCall,
  ConductRefusal,
  isTerminalChildStatus,
  resolvePlanTarget,
  type ConductCall,
  type ConductChildStatus,
  type ConductChildView,
  type ConductDeps,
  type ConductOutcome,
  type ConductToolName,
} from "./conduct-tools.ts";
import { SESSION_OVERLAY } from "./executor.ts";
import {
  buildFinalGateReport,
  finalGateDecision,
  headMovedDuringGate,
  nextFinalGate,
  verdictOf,
  writeFinalGateReport,
  type FinalGateReport,
  type FinalGateVerdict,
} from "./final-gate.ts";
import { applyBaseline, runGate, type RunGateOptions } from "./gate.ts";
import { isAncestor, listFiles, revParse } from "./gitflow.ts";
import { RequestAbortedError, RequestTimeoutError } from "./http.ts";
import {
  DEFAULT_POLICY,
  type PermissionPolicy,
  type PermissionRuleDecision,
} from "./permissions.ts";
import { READ_ONLY_RULES } from "./pipelines.ts";
import {
  formatGateFeedback,
  isRunCostKnown,
  persistRunState,
  runDirFor,
  totalCost,
} from "./pipeline.ts";
import { resolveCost } from "./pricing.ts";
import type { AgentWorkspace } from "./registry.ts";
import type {
  ConductorPermissionAnswer,
  ConductorPermissionGate,
  ConductorPermissionRequest,
  WaitTurnOptions,
  WaitTurnResult,
} from "./session-watch.ts";
import {
  turnCost,
  type FollowUpInput,
  type FollowUpResult,
  type SessionBaseline,
} from "./sessions.ts";
import { formatGateEvidence, stackGit } from "./stack-card.ts";
import type {
  CheckCommand,
  GateResult,
  PermissionEffect,
  PermissionRule,
  RunState,
  TokenUsage,
} from "./types.ts";
import { resolveSessionDirectory } from "./workspace.ts";

/**
 * Default conductor model. `subq/subq-savant-1.4` has no entry in
 * MODEL_PRICES, so `--max-cost` refuses it at preflight: the cap needs a known
 * price (add one) or the cap must be dropped. The price is never guessed.
 */
export const CONDUCT_DEFAULT_MODEL = "subq/subq-savant-1.4#max";
export const CONDUCT_AGENT = "deus-conductor";
export const CONDUCT_MAX_ACTIVE_CHILDREN = 8;
export const CONDUCT_MAX_CHILDREN_TOTAL = 32;
export const CONDUCT_MAX_TURNS = 60;
export const CONDUCT_MAX_CLOSE_ATTEMPTS = 3;
export const CONDUCT_MAX_EVENTS = 500;
/** Answered permission ids kept per child or conductor session; the state stays bounded. */
const HANDLED_PERMISSION_IDS_MAX = 50;

export const CONDUCT_CONTINUE_PROMPT =
  "Продолжай: следующий шаг маршрута или закончи ход без вызовов, если маршрут завершён";

/**
 * Defense-in-depth overlay of every session that can write the tree: the
 * contract files belong to the human. The real protection is the contract
 * hash guard (K13), because a shell write cannot be reliably denied.
 */
export const CONTRACT_DENY_RULES: PermissionRule[] = [
  { action: "edit", resource: "SPEC.md", effect: "deny" },
  { action: "edit", resource: "**/SPEC.md", effect: "deny" },
  { action: "edit", resource: "PLAN.md", effect: "deny" },
  { action: "edit", resource: "**/PLAN.md", effect: "deny" },
  { action: "edit", resource: "plan.json", effect: "deny" },
  { action: "edit", resource: "**/plan.json", effect: "deny" },
];

/**
 * The same contract paths for a `PermissionPolicy`: matched against the
 * `action resources` subject of a request, so a path is caught wherever it is
 * nested. Appended last to a child policy: last match wins, so a policy file
 * cannot re-allow a write to the contract.
 */
export const CONTRACT_DENY_MATCHERS: PermissionRuleDecision[] = [
  {
    match: /\bedit\b[^\n]*(?:^|[\s/])SPEC\.md(?:\s|$)/i,
    decision: "deny",
    reason: "SPEC.md belongs to the human; the conductor changes PLAN.md through plan_update",
  },
  {
    match: /\bedit\b[^\n]*(?:^|[\s/])PLAN\.md(?:\s|$)/i,
    decision: "deny",
    reason: "PLAN.md changes only through plan_update",
  },
  {
    match: /\bedit\b[^\n]*(?:^|[\s/])plan\.json(?:\s|$)/i,
    decision: "deny",
    reason: "plan.json is runner-owned; the conductor changes PLAN.md through plan_update",
  },
];

/** A read child may not write, run commands or spawn subagents through the policy loop either. */
export const READ_ONLY_MATCHERS: PermissionRuleDecision[] = [
  { match: /^(?:edit|write|patch|apply_patch)\b/i, decision: "deny", reason: "read child cannot edit" },
  { match: /^shell\b/i, decision: "deny", reason: "read child cannot run commands" },
  { match: /^subagent\b/i, decision: "deny", reason: "read child cannot spawn subagents" },
];

/** Policy of a conduct child: the run policy plus optional read-only and contract deny at the end. */
export function childPermissionPolicy(
  policy: PermissionPolicy,
  mode: "read" | "change" = "change",
): PermissionPolicy {
  return {
    ...policy,
    rules: [
      ...policy.rules,
      ...(mode === "read" ? READ_ONLY_MATCHERS : []),
      ...CONTRACT_DENY_MATCHERS,
    ],
  };
}

/**
 * The conductor session's overlay (SPEC §4.1): it reads the project except
 * secrets, writes only the contract and its own `.context` notes, runs
 * read-only git and asks a human for any other shell command. The server
 * applies rules last-match-wins, so broad rules come first and exceptions
 * after them (C0: `.context/conductor-contract-edit/permission-probe.md`).
 * This is defense-in-depth: `decideConductorPermission` is the second line.
 */
export const CONDUCTOR_SESSION_PERMISSIONS: PermissionRule[] = [
  // read: the project is readable, secrets are not.
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "read", resource: "*.envrc", effect: "deny" },
  { action: "read", resource: "*id_rsa", effect: "deny" },
  { action: "read", resource: "*id_ed25519", effect: "deny" },
  { action: "read", resource: "*.pem", effect: "deny" },
  { action: "read", resource: "*.key", effect: "deny" },
  { action: "read", resource: "*.p12", effect: "deny" },
  { action: "read", resource: "*.pfx", effect: "deny" },
  { action: "read", resource: ".ssh/*", effect: "deny" },
  { action: "read", resource: "*/.ssh/*", effect: "deny" },
  { action: "read", resource: ".aws/*", effect: "deny" },
  { action: "read", resource: "*/.aws/*", effect: "deny" },
  { action: "read", resource: ".gnupg/*", effect: "deny" },
  { action: "read", resource: "*/.gnupg/*", effect: "deny" },

  // edit: only the contract and the conductor's notes; everything else is denied.
  { action: "edit", resource: "*", effect: "deny" },
  { action: "edit", resource: "SPEC.md", effect: "allow" },
  { action: "edit", resource: "PLAN.md", effect: "allow" },
  { action: "edit", resource: ".context/*", effect: "allow" },
  { action: "edit", resource: "*..*", effect: "deny" },
  { action: "edit", resource: "/*", effect: "deny" },
  { action: "edit", resource: "*/.context/*", effect: "deny" },

  // shell: ask by default; read-only git is allowed; destructive commands and
  // non-read-only git options are denied after the allow rules (last wins).
  { action: "shell", resource: "*", effect: "ask" },
  { action: "shell", resource: "git status *", effect: "allow" },
  { action: "shell", resource: "git diff *", effect: "allow" },
  { action: "shell", resource: "git log *", effect: "allow" },
  { action: "shell", resource: "git show *", effect: "allow" },
  { action: "shell", resource: "rm *", effect: "deny" },
  { action: "shell", resource: "mv *", effect: "deny" },
  { action: "shell", resource: "sed -i*", effect: "deny" },
  { action: "shell", resource: "tee *", effect: "deny" },
  { action: "shell", resource: "git commit*", effect: "deny" },
  { action: "shell", resource: "git push*", effect: "deny" },
  { action: "shell", resource: "git reset*", effect: "deny" },
  { action: "shell", resource: "git checkout*", effect: "deny" },
  { action: "shell", resource: "*--output*", effect: "deny" },
  { action: "shell", resource: "* -O *", effect: "deny" },
  { action: "shell", resource: "*--open-files-in-pager*", effect: "deny" },
  { action: "shell", resource: "*--no-index*", effect: "deny" },
  { action: "shell", resource: "*--ext-diff*", effect: "deny" },
  { action: "shell", resource: "*--textconv*", effect: "deny" },
  { action: "shell", resource: "*--exec-path*", effect: "deny" },
  { action: "shell", resource: "*--upload-pack*", effect: "deny" },
  { action: "shell", resource: "* -c *", effect: "deny" },
  { action: "shell", resource: "*--config*", effect: "deny" },

  // the runner's own MCP tools arrive as `<server>_<tool>` actions, not execute/automation.
  ...CONDUCT_TOOL_NAMES.map(
    (tool): PermissionRule => ({
      action: `${CONDUCT_MCP_NAME}_${tool}`,
      resource: "*",
      effect: "allow",
    }),
  ),

  // everything else stays off.
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "deny" },
  { action: "skill", resource: "*", effect: "deny" },
  { action: "execute", resource: "*", effect: "deny" },
  { action: "automation", resource: "*", effect: "deny" },
];

export interface ConductorPermissionVerdict {
  decision: PermissionEffect;
  reason: string;
}

/** Paths that name secrets: env files, private keys, credential directories. */
const CONDUCTOR_SECRET_PATH =
  /(?:^|[\s/:=])(?:[\w.-]*\.env(?!\.example\b)(?:\.[\w-]+)?|\.envrc|id_rsa|id_ed25519|[\w.-]*\.pem|[\w.-]*\.key|[\w.-]*\.p12|[\w.-]*\.pfx|\.(?:ssh|aws|gnupg)(?:\/|$))/i;

/** Shell syntax that makes a line composite; only one plain command can be allowed. */
const CONDUCTOR_SHELL_METACHARS = /[;&|$`()<>\n]/;

/** The one allowed shell grammar: a single read-only git command. */
const CONDUCTOR_SHELL_ALLOW = /^git (status|diff|log|show)(\s+[^;&|<>$`\n]*)?$/;

/** git options that write files, read arbitrary paths or run external commands. */
const CONDUCTOR_GIT_UNSAFE_OPTIONS =
  /(?:^|\s)(?:--output|-O|--open-files-in-pager|--no-index|--ext-diff|--textconv|--exec-path|--upload-pack|-c|--config)/;

/** Commands that are never allowed, whatever the allow list says. */
const CONDUCTOR_SHELL_DENY: Array<{ match: RegExp; reason: string }> = [
  { match: CONDUCTOR_SECRET_PATH, reason: "shell commands must not read secrets" },
  {
    match: /\bprintenv\b|\benv\s*(?:-i\b|$|[|;&])/i,
    reason: "printing the environment leaks secrets",
  },
  { match: /\bset\s*(?:$|[|;&])/i, reason: "printing shell variables leaks secrets" },
  { match: /\brm\b/i, reason: "rm is destructive" },
  { match: /\bmv\b/i, reason: "mv is destructive" },
  { match: /\bsed\b[^\n]*\s-i/i, reason: "sed -i rewrites files in place" },
  { match: /\btee\b/i, reason: "tee writes files" },
  { match: /\bgit\b[^\n]*\bcommit\b/i, reason: "git commit is a human decision" },
  { match: /\bgit\b[^\n]*\bpush\b/i, reason: "git push is a human decision" },
  { match: /\bgit\b[^\n]*\breset\b/i, reason: "git reset is destructive" },
  { match: /\bgit\b[^\n]*\bcheckout\b/i, reason: "git checkout rewrites the tree" },
];

const PERMISSION_RANK: Record<PermissionEffect, number> = { allow: 0, ask: 1, deny: 2 };

function allowDecision(reason: string): ConductorPermissionVerdict {
  return { decision: "allow", reason };
}

function denyDecision(reason: string): ConductorPermissionVerdict {
  return { decision: "deny", reason };
}

function askDecision(reason: string): ConductorPermissionVerdict {
  return { decision: "ask", reason };
}

/** Several resources in one request: the strictest verdict wins. */
function strictest(verdicts: ConductorPermissionVerdict[]): ConductorPermissionVerdict {
  return verdicts.reduce((worst, verdict) =>
    PERMISSION_RANK[verdict.decision] > PERMISSION_RANK[worst.decision] ? verdict : worst,
  );
}

function hasTraversal(resource: string): boolean {
  return resource.split("/").includes("..");
}

function isSymlink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function isRealDirectory(target: string): boolean {
  try {
    const stat = fs.lstatSync(target);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** True when target or its nearest existing ancestor resolves inside root. */
function realPathInside(root: string, target: string): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return false;
  }
  let probe = target;
  for (;;) {
    try {
      const relative = path.relative(realRoot, fs.realpathSync(probe));
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
}

/** True when an existing component of target below root is a symlink. */
function hasSymlinkComponent(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return true;
  let current = root;
  for (const part of relative.split(path.sep)) {
    if (part === "" || part === ".") continue;
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false; // the rest does not exist yet; the normalized path is contained
    }
  }
  return false;
}

function decideConductorEdit(workDir: string, resource: string): ConductorPermissionVerdict {
  if (CONDUCTOR_SECRET_PATH.test(resource)) return denyDecision("secret path");
  if (hasTraversal(resource)) return denyDecision("path traversal");
  if (path.isAbsolute(resource)) return denyDecision("absolute path");

  const absolute = path.resolve(workDir, resource);
  const relative = path.relative(workDir, absolute);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return denyDecision("outside the working directory");
  }

  if (relative === "SPEC.md" || relative === "PLAN.md") {
    return isSymlink(absolute)
      ? denyDecision("contract file is a symlink")
      : allowDecision(`${relative} is the contract`);
  }

  if (relative.startsWith(`.context${path.sep}`)) {
    const contextDir = path.join(workDir, ".context");
    if (!isRealDirectory(contextDir)) return denyDecision(".context is not a real directory");
    if (hasSymlinkComponent(contextDir, absolute)) return denyDecision("path escapes .context");
    return allowDecision("conductor notes live in .context");
  }

  return denyDecision("only SPEC.md, PLAN.md and .context are writable");
}

function decideConductorRead(workDir: string, resource: string): ConductorPermissionVerdict {
  if (CONDUCTOR_SECRET_PATH.test(resource)) return denyDecision("secret path");
  if (hasTraversal(resource)) return denyDecision("path traversal");

  const absolute = path.resolve(workDir, resource);
  const relative = path.relative(workDir, absolute);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return denyDecision("outside the working directory");
  }
  if (!realPathInside(workDir, absolute)) return denyDecision("path escapes the working directory");
  return allowDecision("read is allowed except secrets");
}

function decideConductorShell(command: string): ConductorPermissionVerdict {
  if (CONDUCTOR_GIT_UNSAFE_OPTIONS.test(command)) {
    return denyDecision("git option is not read-only");
  }
  for (const rule of CONDUCTOR_SHELL_DENY) {
    if (rule.match.test(command)) return denyDecision(rule.reason);
  }
  if (/[<>]/.test(command)) return denyDecision("redirection reads or writes files");
  if (CONDUCTOR_SHELL_METACHARS.test(command)) {
    return askDecision("composite shell commands need a human");
  }
  if (CONDUCTOR_SHELL_ALLOW.test(command.trim())) return allowDecision("read-only git command");
  return askDecision("shell command needs a human");
}

/**
 * The conductor's own permission decision, the second line after
 * CONDUCTOR_SESSION_PERMISSIONS. Precedence is deny > allow > ask: hard denies
 * (secrets, path escapes, destructive commands, non-read-only git options) are
 * checked before any allow, and the overlay orders its deny rules last because
 * the server keeps the last match (C0).
 */
export function decideConductorPermission(
  request: { action: string; resources: string[] },
  workDir: string,
): ConductorPermissionVerdict {
  const resources = request.resources.length > 0 ? request.resources : [""];

  // The runner's own MCP server reaches the model as `<server>_<tool>` actions.
  if (request.action.startsWith(`${CONDUCT_MCP_NAME}_`)) {
    return allowDecision("runner MCP tool");
  }
  if (request.action === "shell") {
    return strictest(resources.map((resource) => decideConductorShell(resource)));
  }
  if (request.action === "edit" || request.action === "read") {
    return strictest(
      resources.map((resource) =>
        request.action === "edit"
          ? decideConductorEdit(workDir, resource)
          : decideConductorRead(workDir, resource),
      ),
    );
  }
  return denyDecision(`action ${request.action} is not available to the conductor`);
}

/**
 * Overlay of one conduct child. A read child can never write or run anything;
 * a change child keeps the normal session overlay plus the contract deny, and
 * the change-child slot is what actually serializes writes.
 */
export function childSessionPermissions(mode: "read" | "change"): PermissionRule[] {
  if (mode === "read") return [...READ_ONLY_RULES];
  return [...SESSION_OVERLAY, ...CONTRACT_DENY_RULES];
}

/** The dispatch contract the conductor hands to a child in its first prompt. */
export function childDispatchPrompt(
  input: { title: string; goal: string; doneWhen?: string },
  info: { runId: string; childId: string; mode: "read" | "change"; workDir: string },
): string {
  return [
    `# ${input.title}`,
    "",
    "## Goal",
    input.goal,
    ...(input.doneWhen === undefined || input.doneWhen.trim() === ""
      ? []
      : ["", "## Done when", input.doneWhen]),
    "",
    "## Context",
    `- run: ${info.runId}; child: ${info.childId}; mode: ${info.mode}`,
    `- working directory: ${info.workDir}`,
    "- ты работаешь под управлением дирижёра deus: он решает маршрут, ты исполняешь один кусок.",
    "",
    "## Constraints",
    info.mode === "read"
      ? "- только чтение: не изменяй файлы и не запускай команды."
      : "- меняй только то, что нужно задаче; минимальный дифф.",
    "- не выходи за пределы рабочего каталога и не трогай SPEC.md и PLAN.md: контракт ведёт дирижёр под правилами раннера, дети его не правят.",
    "- приёмку делает раннер: тула accept нет, не проси её.",
    "",
    "## Deliverable",
    "- короткий отчёт: что сделано, изменённые файлы, команды проверки и их результат.",
    "",
    "## Verification hints",
    "- запусти доступные проверки проекта; не заявляй «работает» без прогона.",
    "- закончи ответ, когда задача выполнена; ход без вызовов тулов = работа завершена.",
  ].join("\n");
}


// The conductor's agent surface is the eight MCP tools; file, shell and
// network permissions come from CONDUCTOR_SESSION_PERMISSIONS.
export type ConductAutonomy = "strict" | "balanced" | "auto";
export type ConductPhase = "active" | "waiting" | "closing" | "done" | "failed";

// The child vocabulary is shared with the tool boundary; re-exported here so
// existing consumers keep importing it from conduct.ts.
export type { ConductChildStatus } from "./conduct-tools.ts";
export { isTerminalChildStatus };

export interface ConductChild extends ConductChildView {
  boardTaskId: string;
  claimToken?: string;
  sessionID?: string;
  /** Monotonic; raised on every committed status change. Long results apply only to the same generation. */
  generation: number;
  lastPromptId?: string;
  /** Prompt id persisted before delivery so a crash can attribute the in-flight turn. */
  pendingPromptId?: string;
  /** Cost/token snapshot at prompt admission, consumed by the matching wait. */
  turnBaseline?: { cost: number; tokens?: TokenUsage };
  /** Permission request ids already answered, bounded; restored on resume. */
  handledPermissionIds?: string[];
  gate?: GateResult;
  gateFingerprint?: string;
  summary?: string;
}

export interface ConductWaiting {
  /** "wait-1", stable id of the answer. */
  id: string;
  question: string;
  klass: 1 | 2 | 3;
  options?: string[];
  origin: "conductor" | "runner";
  reason?: "contract-changed" | "shell-ask" | "spec-approval";
  /** shell-ask: the server permission request the human answers. */
  requestId?: string;
  /** shell-ask: the command (or resource) the request is about. */
  command?: string;
  /** spec-approval: the contract file whose edit waits for the human. */
  file?: "SPEC.md" | "PLAN.md";
  /** spec-approval: the accepted hash and the hash of the pending file. */
  hashBefore?: string;
  hashAfter?: string;
  requestedAt: string;
  answer?: string;
  /** sha256 of the answer text. */
  answerHash?: string;
  answerPromptId?: string;
  deliveredAt?: string;
}

export type ConductEventKind =
  | "phase"
  | "resume"
  | "start"
  | "end"
  | "refused"
  | "error"
  | "needs-person"
  | "contract-changed"
  | "contract-answer"
  | "contract-edited"
  | "contract-edit-rejected"
  | "spec-edit-pending"
  | "spec-approval-answer"
  | "stale-result"
  | "gate"
  | "shell-denied"
  | "shell-ask-denied"
  | "shell-answer"
  | "shell-ask-expired";

export interface ConductEvent {
  at: string;
  turn: number;
  kind: ConductEventKind;
  tool?: string;
  detail?: string;
  /** needs_person: the class the model declared (the runner journals it, it cannot verify it). */
  klass?: 1 | 2 | 3;
  /** needs_person: what the autonomy table decided; shell: the permission outcome. */
  decision?: "wait" | "continue" | "allow" | "reject";
  /** needs_person: the level the decision was made under. */
  autonomy?: ConductAutonomy;
  hashBefore?: string;
  hashAfter?: string;
}

/** A conductor turn suspended by a shell-ask waiting. */
export interface PendingConductorTurn {
  /** Boundary of the suspended turn (its admitted user message). */
  promptId: string;
  /** Cost/token snapshot at admission; the step is priced after the answer/resume. */
  baseline?: SessionBaseline;
}

export interface ConductorState {
  version: 1;
  phase: ConductPhase;
  sessionID?: string;
  agent: string;
  model: string;
  autonomy: ConductAutonomy;
  teamId?: string;
  runCardId?: string;
  /** sha256 of the contract files, or "absent". */
  contractHashes?: { spec?: string; plan?: string };
  children: ConductChild[];
  /** Last CONDUCT_MAX_EVENTS events; the full journal is conduct-events.jsonl. */
  events: ConductEvent[];
  eventsDropped?: number;
  waiting?: ConductWaiting;
  finalGate?: FinalGateVerdict;
  /** Baseline of a conductor turn in flight; cleared when its cost is recorded. */
  turnBaseline?: SessionBaseline;
  /** True while a conductor prompt is in flight (persists across a crash). */
  turnInFlight?: boolean;
  /** Answered permission ids of the conductor session, bounded; restored on resume. */
  handledConductorPermissionIds?: string[];
  /** The conductor turn suspended by a shell-ask waiting (answer/expired clears it). */
  pendingTurn?: PendingConductorTurn;
  waitingSeq: number;
  childrenSeq: number;
  turns: number;
  closeAttempt: number;
  error?: string;
}

export function activeChildren(conductor: ConductorState): ConductChild[] {
  return conductor.children.filter((child) => !isTerminalChildStatus(child.status));
}

export function hasNonTerminalChildren(conductor: ConductorState): boolean {
  return conductor.children.some((child) => !isTerminalChildStatus(child.status));
}

export function hasFailedOrLostChildren(conductor: ConductorState): boolean {
  return conductor.children.some(
    (child) => child.status === "failed" || child.status === "lost",
  );
}

export type ConductLock = <T>(run: () => Promise<T> | T) => Promise<T>;

/**
 * Promise-chain mutex (the same pattern as the team merge lock): concurrent
 * tool calls and finalization take turns, so every check-then-act sees the
 * state the previous one committed. A failed section does not break the chain.
 */
export function createConductLock(): ConductLock {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T> | T): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

/** The exact exit table of the conductor mode (PLAN Architecture, M2). */
export function conductExitCode(state: RunState): number {
  if (state.status === "waiting" || state.status === "blocked") return 2;
  if (state.status !== "succeeded") return 1; // failed/interrupted
  if (
    state.worktree &&
    state.apply?.status !== "merged" &&
    state.apply?.status !== "no-changes"
  ) {
    return 2; // branch/pending merge
  }
  if (state.conductor?.finalGate?.status === "failed") return 1;
  return 0; // merged + passed/skipped final gate, or in-place
}

/**
 * Budget check before a new paid operation (a turn or a spawn). With a cap,
 * unknown spend fails closed and known spend at the cap starts nothing.
 * Without a cap there is nothing to enforce.
 */
export function checkConductCap(
  state: RunState,
  maxCost: number | undefined,
): string | undefined {
  if (maxCost === undefined) return undefined;
  if (!isRunCostKnown(state)) {
    return "cost is unknown; --max-cost cannot be enforced safely";
  }
  const spent = totalCost(state);
  if (spent >= maxCost) {
    return `cost cap reached: ~$${spent.toFixed(4)} >= $${maxCost.toFixed(4)}`;
  }
  return undefined;
}

/** Budget check after a paid turn: unknown or spend over the cap fails it. */
export function checkConductCapAfterTurn(
  state: RunState,
  maxCost: number | undefined,
): string | undefined {
  if (maxCost === undefined) return undefined;
  if (!isRunCostKnown(state)) {
    return "cost is unknown after the turn; --max-cost cannot be enforced safely";
  }
  const spent = totalCost(state);
  if (spent > maxCost) {
    return `cost limit exceeded: ~$${spent.toFixed(4)} > $${maxCost.toFixed(4)}`;
  }
  return undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function defaultCliPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.ts");
}

export function conductorResumeCommand(state: RunState, cliPath = defaultCliPath()): string {
  const model = state.modelExplicit ? ` --model ${shellQuote(state.model)}` : "";
  return `${shellQuote(process.execPath)} --import tsx ${shellQuote(cliPath)} --cwd ${shellQuote(state.projectDir)} --conduct --resume ${shellQuote(state.runId)}${model}`;
}

export function conductorAnswerCommand(
  state: RunState,
  answer = "<your answer>",
  cliPath = defaultCliPath(),
): string {
  return `${shellQuote(process.execPath)} --import tsx ${shellQuote(cliPath)} --cwd ${shellQuote(state.projectDir)} --answer ${shellQuote(answer)} --run ${shellQuote(state.runId)}`;
}

/** SHA-256 of a contract file, or "absent" when it cannot be read. */
export function hashContractFile(file: string): string {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return "absent";
  }
}

export function hashContractBytes(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Contract hashes of one run directory: SPEC.md and PLAN.md, or "absent". */
export function hashContract(workDir: string): { spec: string; plan: string } {
  return {
    spec: hashContractFile(path.join(workDir, "SPEC.md")),
    plan: hashContractFile(path.join(workDir, "PLAN.md")),
  };
}

/** The contract files the runner owns; snapshot paths are fixed, never user input. */
export const CONTRACT_FILES = ["SPEC.md", "PLAN.md"] as const;
export type ContractFile = (typeof CONTRACT_FILES)[number];

function contractHashKey(file: ContractFile): "spec" | "plan" {
  return file === "SPEC.md" ? "spec" : "plan";
}

/** Last accepted version of one contract file, kept under the run directory. */
export function contractSnapshotPath(runDir: string, file: ContractFile): string {
  return path.join(runDir, "contract", file);
}

/** One read of a contract file; a missing or unreadable file is absent. */
function readContractFile(workDir: string, file: ContractFile): Buffer | undefined {
  try {
    return fs.readFileSync(path.join(workDir, file));
  } catch {
    return undefined;
  }
}

/** Atomic replacement: tmp + rename; a failed write leaves no temp file behind. */
function writeFileAtomic(target: string, bytes: Buffer): void {
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o644, flag: "wx" });
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best effort: the original error is the one worth reporting.
    }
    throw error;
  }
}

/** Writes one snapshot file from the given bytes and returns their hash. */
function writeContractSnapshotFile(
  runDir: string,
  file: ContractFile,
  bytes: Buffer,
): string {
  const target = contractSnapshotPath(runDir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeFileAtomic(target, bytes);
  return hashContractBytes(bytes);
}

/**
 * Stages one contract file and returns the hash of exactly the bytes written:
 * the accepted hash and the snapshot come from one read, never two.
 */
function stageContractFile(workDir: string, runDir: string, file: ContractFile): string {
  const bytes = readContractFile(workDir, file);
  if (bytes === undefined) {
    fs.rmSync(contractSnapshotPath(runDir, file), { force: true });
    return "absent";
  }
  return writeContractSnapshotFile(runDir, file, bytes);
}

/**
 * Stages the accepted contract snapshot `<runDir>/contract/{SPEC,PLAN}.md`.
 * Each file is read once: the returned hashes are computed from exactly the
 * bytes written to the snapshot, so the caller records them as
 * `contractHashes` without a second read. A missing file removes its snapshot:
 * absent is a state too.
 */
export function stageContractSnapshot(
  workDir: string,
  runDir: string,
): { spec: string; plan: string } {
  fs.mkdirSync(path.join(runDir, "contract"), { recursive: true });
  return {
    spec: stageContractFile(workDir, runDir, "SPEC.md"),
    plan: stageContractFile(workDir, runDir, "PLAN.md"),
  };
}

/**
 * Restores one accepted contract file from the snapshot, atomically. No
 * snapshot means absent: the working file is removed (best effort).
 */
export function restoreContractSnapshot(
  runDir: string,
  workDir: string,
  file: ContractFile,
): void {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(contractSnapshotPath(runDir, file));
  } catch {
    fs.rmSync(path.join(workDir, file), { force: true });
    return;
  }
  writeFileAtomic(path.join(workDir, file), bytes);
}

/**
 * Backfills a missing contract hash from one read of the file and re-stages the
 * snapshot from the same bytes. A file whose working copy no longer matches its
 * accepted hash is never snapshotted: an unapproved edit must not replace the
 * last accepted version (`contractStop` asks the human instead). Returns the
 * effective hashes.
 */
export function syncContractSnapshot(
  workDir: string,
  runDir: string,
  accepted: { spec?: string; plan?: string } | undefined,
): { spec: string; plan: string } {
  const effective: { spec: string; plan: string } = {
    spec: accepted?.spec ?? "absent",
    plan: accepted?.plan ?? "absent",
  };
  for (const file of CONTRACT_FILES) {
    const key = contractHashKey(file);
    const bytes = readContractFile(workDir, file);
    const current = bytes === undefined ? "absent" : hashContractBytes(bytes);
    if (accepted?.[key] === undefined) effective[key] = current;
    if (hashContractFile(contractSnapshotPath(runDir, file)) === effective[key]) continue;
    if (current !== effective[key]) continue;
    if (bytes === undefined) {
      fs.rmSync(contractSnapshotPath(runDir, file), { force: true });
    } else {
      writeContractSnapshotFile(runDir, file, bytes);
    }
  }
  return effective;
}

/** One contract file that no longer matches the hash the run recorded. */
export interface ContractChange {
  path: "SPEC.md" | "PLAN.md";
  expected: string;
  actual: string;
}

/** The contract moved under the run: the caller stops and asks the human. */
export class ContractChangedError extends Error {
  readonly change: ContractChange;

  constructor(change: ContractChange) {
    super(
      `contract changed: ${change.path} expected ${change.expected}, actual ${change.actual}`,
    );
    this.name = "ContractChangedError";
    this.change = change;
  }
}

/** Every contract file that no longer matches `conductor.contractHashes`. */
export function contractChanges(workDir: string, state: RunState): ContractChange[] {
  const expected = state.conductor?.contractHashes;
  if (expected === undefined) return [];
  const current = hashContract(workDir);
  const changes: ContractChange[] = [];
  if (expected.spec !== undefined && expected.spec !== current.spec) {
    changes.push({ path: "SPEC.md", expected: expected.spec, actual: current.spec });
  }
  if (expected.plan !== undefined && expected.plan !== current.plan) {
    changes.push({ path: "PLAN.md", expected: expected.plan, actual: current.plan });
  }
  return changes;
}

/**
 * Hash guard of the contract: a mismatch is a refusal, never a silent accept.
 * Called before result-accept, closing -> done, apply and the final gate.
 */
export function assertContractsUnchanged(workDir: string, state: RunState): void {
  const change = contractChanges(workDir, state)[0];
  if (change !== undefined) throw new ContractChangedError(change);
}

/**
 * Contract hashes at a commit. A worktree run merges later, so the project tree
 * may legitimately still hold the contract from `baseCommit`; absent is a state
 * too. A file the commit does not have is "absent", any other read error is
 * rethrown so the caller fails closed instead of accepting what it cannot read.
 */
export function hashContractAtCommit(
  cwd: string,
  commit: string,
): { spec: string; plan: string } {
  const read = (file: ContractFile): string => {
    try {
      const bytes = execFileSync("git", ["-C", cwd, "show", `${commit}:${file}`], {
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      });
      return hashContractBytes(bytes);
    } catch (error) {
      const stderr =
        error instanceof Error && "stderr" in error
          ? String((error as { stderr?: unknown }).stderr ?? "")
          : "";
      const message = `${stderr}${error instanceof Error ? error.message : String(error)}`;
      if (/path '[^']*' does not exist in|exists on disk, but not in/i.test(message)) {
        return "absent";
      }
      throw error;
    }
  };
  return { spec: read("SPEC.md"), plan: read("PLAN.md") };
}

/**
 * Pre-apply check of a worktree run against the project tree: the project may
 * still hold the contract from `baseCommit` because the merge is pending (the
 * accepted version lives in the worktree). Anything else is a changed
 * contract. An unreadable base commit is never accepted silently.
 */
export function assertProjectContractForApply(projectDir: string, state: RunState): void {
  const pending = contractChanges(projectDir, state);
  if (pending.length === 0) return;
  const baseCommit = state.baseCommit;
  let base: { spec: string; plan: string } | undefined;
  if (baseCommit !== undefined) {
    try {
      base = hashContractAtCommit(projectDir, baseCommit);
    } catch {
      base = undefined; // fail closed: the base contract cannot be read
    }
  }
  for (const change of pending) {
    const key = change.path === "SPEC.md" ? "spec" : "plan";
    if (base === undefined || base[key] !== change.actual) {
      throw new ContractChangedError(change);
    }
  }
}

/**
 * Stops the run on a contract mismatch: a runner waiting snapshot is the only
 * way to continue and the CLI answers it. The human's answer re-bases the
 * hashes (they own the contract); the text is never delivered to the conductor.
 * The state is persisted here, under whatever lock the caller holds.
 */
export function suspendConductRun(
  state: RunState,
  runDir: string,
  change: ContractChange,
): ConductEvent {
  const conductor = state.conductor;
  if (conductor === undefined) {
    throw new Error("suspendConductRun: the run has no conductor state");
  }
  conductor.waitingSeq += 1;
  conductor.waiting = {
    id: `wait-${conductor.waitingSeq}`,
    question:
      `Контракт изменился: ${change.path} (ожидался ${change.expected}, сейчас ${change.actual}). ` +
      "Верни файл или ответь --answer, что новая версия и есть контракт.",
    klass: 1,
    origin: "runner",
    reason: "contract-changed",
    requestedAt: new Date().toISOString(),
  };
  state.status = "waiting";
  state.error = undefined;
  const event = recordConductEvent(conductor, {
    turn: conductor.turns,
    kind: "contract-changed",
    detail: `${change.path}: expected ${change.expected}, actual ${change.actual}`,
    hashBefore: change.expected,
    hashAfter: change.actual,
  });
  appendConductJournal(runDir, event);
  setPhase(conductor, "waiting", `contract changed: ${change.path}`, runDir);
  persistRunState(runDir, state);
  return event;
}

/**
 * True only for a proven "session does not exist" answer. Timeouts, aborts,
 * 5xx and transport errors are not proof of absence and must not be treated
 * as a gone session by resume.
 */
export function isSessionGoneError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const value = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    data?: { status?: unknown } | null;
    message?: unknown;
    cause?: unknown;
  };
  const status = value.status ?? value.statusCode ?? value.data?.status;
  if (status === 404) return true;
  const code = typeof value.code === "string" ? value.code.toLowerCase() : "";
  if (code === "not_found" || code === "session_not_found") return true;
  const message =
    typeof value.message === "string" ? value.message : error instanceof Error ? error.message : "";
  if (/timed out|timeout|aborted|ECONN|socket|network/i.test(message)) return false;
  if (/\bsession\s+(?:was\s+)?not\s+found\b|\bsession\s+not\s+found\b/i.test(message)) return true;
  const cause = value.cause;
  if (cause !== undefined && cause !== error) {
    return isSessionGoneError(cause);
  }
  return false;
}

export function hashAnswer(text: string): string {
  return crypto.createHash("sha256").update(text, "utf-8").digest("hex");
}

/**
 * The human's answer to a shell-ask: only an explicit yes allows the command;
 * everything else (including a typo) rejects it conservatively.
 */
function shellAskDecision(answer: string): "once" | "reject" {
  const normalized = answer.trim().toLowerCase();
  return normalized === "разрешить" || normalized === "allow" || normalized === "да"
    ? "once"
    : "reject";
}

/**
 * The human's answer to a spec-approval: only the two printed options, trimmed
 * and case-insensitive. No synonyms: anything else is refused, never guessed.
 */
function specApprovalDecision(answer: string): "accept" | "reject" | undefined {
  const normalized = answer.trim().toLowerCase();
  if (normalized === "принять") return "accept";
  if (normalized === "отклонить") return "reject";
  return undefined;
}

/**
 * A permission error that proves the request no longer exists: it was answered
 * elsewhere (PermissionNotFoundError / 404) or its session is gone. A timeout,
 * an abort, a 5xx or a transport error is NOT proof: the request may still be
 * pending, so the caller keeps waiting instead of declaring it expired.
 */
function isPermissionGoneError(error: unknown): boolean {
  if (error instanceof RequestTimeoutError || error instanceof RequestAbortedError) return false;
  if (typeof error === "object" && error !== null) {
    const value = error as {
      _tag?: unknown;
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      data?: { status?: unknown } | null;
      message?: unknown;
      cause?: unknown;
    };
    if (value._tag === "PermissionNotFoundError") return true;
    const status = value.status ?? value.statusCode ?? value.data?.status;
    if (typeof status === "number") {
      if (status >= 500) return false;
      if (status === 404) return true;
    }
    const code = typeof value.code === "string" ? value.code.toLowerCase() : "";
    if (code === "not_found" || code === "permission_not_found") return true;
    const message =
      typeof value.message === "string"
        ? value.message
        : error instanceof Error
          ? error.message
          : "";
    if (/timed out|timeout|aborted|ECONN|socket|network|fetch failed/i.test(message)) return false;
    if (
      /\b(?:permission|request)\b[^\n]*\b(?:not found|already|no longer|gone|expired|resolved)\b/i.test(
        message,
      )
    ) {
      return true;
    }
    if (value.cause !== undefined && value.cause !== error) {
      return isPermissionGoneError(value.cause);
    }
  }
  return false;
}

/**
 * Stable prompt ids are service message ids: the server rejects any user
 * message id that does not start with "msg_" and refuses to reuse one across
 * durable records. The run id keeps them unique per run, the stable suffix
 * keeps admission idempotent.
 */
function serviceMessageId(stable: string): string {
  return `msg_${stable}`;
}

/**
 * Marks the answer as delivered on the waiting snapshot. Recording is the
 * idempotency key: a later `--answer` with another text is refused instead of
 * being sent under the same stable prompt id. Clearing the snapshot is the
 * caller's step: it happens only when the answer turn can continue the loop.
 */
function recordAnswerDelivery(
  waiting: ConductWaiting,
  answer: string,
  promptId: string | undefined,
): void {
  waiting.answer = answer;
  waiting.answerHash = hashAnswer(answer);
  if (promptId !== undefined) waiting.answerPromptId = promptId;
  waiting.deliveredAt = new Date().toISOString();
}

/** What a legal PLAN.md write did: both hashes and the resulting size. */
export interface PlanUpdateResult {
  beforeHash: string;
  afterHash: string;
  bytes: number;
  /** Exactly the bytes written: the contract snapshot is staged from them, never re-read. */
  content: Buffer;
}

/**
 * The only legal contract write: PLAN.md inside the run directory. The target
 * is fixed (the tool has no path argument), the run directory is resolved with
 * realpath, the content must be UTF-8 and bounded, and the replacement is
 * atomic: a failed write leaves the old file and no temp file behind.
 */
export function writePlanUpdate(
  workDir: string,
  input: { markdown: string; mode: "append" | "replace" },
): PlanUpdateResult {
  const target = resolvePlanTarget(workDir);

  const markdownBytes = Buffer.from(input.markdown, "utf-8");
  if (markdownBytes.toString("utf-8") !== input.markdown) {
    throw new ConductRefusal("plan_update: markdown is not valid UTF-8");
  }
  const existing = target.exists ? fs.readFileSync(target.file) : Buffer.alloc(0);
  if (existing.length > 0 && !Buffer.from(existing.toString("utf-8"), "utf-8").equals(existing)) {
    throw new ConductRefusal("plan_update: PLAN.md is not valid UTF-8; refusing to rewrite it");
  }
  const content =
    input.mode === "append" ? Buffer.concat([existing, markdownBytes]) : markdownBytes;
  if (content.length > CONDUCT_PLAN_MAX_BYTES) {
    throw new ConductRefusal(
      `plan_update: PLAN.md would exceed ${CONDUCT_PLAN_MAX_BYTES} bytes (${content.length})`,
    );
  }

  const beforeHash = target.exists ? hashContractBytes(existing) : "absent";
  writeFileAtomic(target.file, content);
  return { beforeHash, afterHash: hashContractBytes(content), bytes: content.length, content };
}

/** run.json keeps events bounded; the append-only journal keeps the full line. */
export const CONDUCT_EVENT_FIELD_MAX = 300;

function clipConductField(value: string, limit = CONDUCT_EVENT_FIELD_MAX): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

export function conductJournalPath(runDir: string): string {
  return path.join(runDir, "conduct-events.jsonl");
}

/** Appends one full event line to the audit journal of the run. */
export function appendConductJournal(runDir: string, event: ConductEvent): void {
  fs.appendFileSync(conductJournalPath(runDir), `${JSON.stringify(event)}\n`, "utf-8");
}

/** Bounded read of a text file for `observe`: never loads a whole huge contract. */
function readTextPreview(
  file: string,
  maxBytes: number,
): { text: string; truncated: boolean } | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const read = buffer.length === 0 ? 0 : fs.readSync(fd, buffer, 0, buffer.length, 0);
    return {
      text: buffer.subarray(0, read).toString("utf-8"),
      truncated: size > read,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The tree state a gate is cached by: HEAD plus the porcelain status, the same
 * shape as the pipeline's worktree fingerprint. Undefined outside git, which
 * disables the cache instead of pretending the tree is unchanged.
 */
function conductWorktreeFingerprint(workDir: string): string | undefined {
  try {
    const head = stackGit(workDir, ["rev-parse", "HEAD"]).trim();
    const status = stackGit(workDir, ["status", "--porcelain"]).trim();
    return `${head}\n${status}`;
  } catch {
    return undefined;
  }
}

/**
 * The durable evidence of one `result`: the answer tail plus the gate verdict
 * as markdown, and the gate result as JSON. Files live next to the run
 * checkpoint, never in the worktree.
 */
function writeConductResultArtifacts(input: {
  runDir: string;
  childId: string;
  gate: GateResult;
  fingerprint?: string;
  summary?: string;
}): string[] {
  const dir = path.join(input.runDir, "conduct");
  fs.mkdirSync(dir, { recursive: true });
  const markdown = path.join(dir, `${input.childId}-result.md`);
  const json = path.join(dir, `${input.childId}-gate.json`);
  fs.writeFileSync(
    markdown,
    [
      `# ${input.childId}: gate ${input.gate.status}`,
      "",
      `- fingerprint: ${input.fingerprint ?? "(not a git tree)"}`,
      "",
      "## Answer tail",
      "",
      input.summary?.trim() ? input.summary : "(no answer text)",
      "",
      "## Gate",
      "",
      formatGateEvidence(input.gate),
      "",
    ].join("\n"),
    "utf-8",
  );
  fs.writeFileSync(json, `${JSON.stringify(input.gate, null, 2)}\n`, "utf-8");
  return [markdown, json];
}

/** One line per check for the model-facing evidence text. */
function gateCheckLines(gate: GateResult): string {
  if (gate.checks.length === 0) return "- (no checks configured)";
  return gate.checks
    .map(
      (check) =>
        `- ${check.name}: ${check.status}${check.exitCode === null ? "" : ` (exit ${check.exitCode})`}`,
    )
    .join("\n");
}

export function createConductorState(input: {
  agent?: string;
  model: string;
  autonomy?: ConductAutonomy;
  contractHashes?: { spec?: string; plan?: string };
}): ConductorState {
  return {
    version: 1,
    phase: "active",
    agent: input.agent ?? CONDUCT_AGENT,
    model: input.model,
    autonomy: input.autonomy ?? "auto",
    contractHashes: input.contractHashes,
    children: [],
    events: [],
    waitingSeq: 0,
    childrenSeq: 0,
    turns: 0,
    closeAttempt: 0,
  };
}

export function recordConductEvent(
  conductor: ConductorState,
  event: Omit<ConductEvent, "at"> & { at?: string },
): ConductEvent {
  const { at, ...rest } = event;
  const full: ConductEvent = { at: at ?? new Date().toISOString(), ...rest };
  conductor.events.push({
    ...full,
    ...(full.detail === undefined ? {} : { detail: clipConductField(full.detail) }),
  });
  const overflow = conductor.events.length - CONDUCT_MAX_EVENTS;
  if (overflow > 0) {
    conductor.events.splice(0, overflow);
    conductor.eventsDropped = (conductor.eventsDropped ?? 0) + overflow;
  }
  return full;
}

function setPhase(
  conductor: ConductorState,
  phase: ConductPhase,
  detail?: string,
  runDir?: string,
): void {
  if (conductor.phase === phase) return;
  conductor.phase = phase;
  const event = recordConductEvent(conductor, {
    turn: conductor.turns,
    kind: "phase",
    detail: detail === undefined ? phase : `${phase}: ${detail}`,
  });
  if (runDir !== undefined) appendConductJournal(runDir, event);
}

export type ClosingDecision = "done" | "rework" | "retry" | "failed";

/**
 * Failed/lost children with no attempts left and no cancel: a real failure a
 * close must report, never mask as done.
 */
export function exhaustedChildren(conductor: ConductorState): ConductChild[] {
  return conductor.children.filter(
    (child) =>
      (child.status === "failed" || child.status === "lost") &&
      childAttempts(child) >= CHILD_MAX_ATTEMPTS,
  );
}

/**
 * Pure decision after the closing gate. A pass finishes the route only when
 * every child is closed (done or cancelled) and no failed/lost child is left.
 *
 * A failed/lost child is terminal for its turn but not a dead end: it holds
 * the route in rework while it can still be revived (`failed`, attempts left)
 * or cancelled, and it fails the route once its attempts are exhausted and it
 * was not cancelled. A cancelled child never blocks, and a real failure is
 * never reported as done. A failed gate is retried until the close attempts
 * are exhausted.
 */
export function decideClosing(conductor: ConductorState, gate: GateResult): ClosingDecision {
  if (gate.status === "passed" || gate.status === "skipped") {
    if (hasNonTerminalChildren(conductor)) return "rework";
    if (hasFailedOrLostChildren(conductor)) {
      return exhaustedChildren(conductor).length > 0 ? "failed" : "rework";
    }
    return "done";
  }
  return conductor.closeAttempt < CONDUCT_MAX_CLOSE_ATTEMPTS ? "retry" : "failed";
}

/**
 * The waiting × autonomy table of the plan: class 1 (contract, irreversible,
 * budget, scope) always goes to the human; classes 2 (route/rework) and 3
 * (routine) follow the configured level. A record keeps all nine cells in one
 * place, so a missing cell is a compile error, not a silent default.
 */
const NEEDS_PERSON_TABLE: Record<
  ConductAutonomy,
  Record<1 | 2 | 3, "wait" | "continue">
> = {
  strict: { 1: "wait", 2: "wait", 3: "wait" },
  balanced: { 1: "wait", 2: "wait", 3: "continue" },
  auto: { 1: "wait", 2: "continue", 3: "continue" },
};

export function decideNeedsPerson(
  autonomy: ConductAutonomy,
  klass: 1 | 2 | 3,
): "wait" | "continue" {
  const row: Record<1 | 2 | 3, "wait" | "continue"> | undefined =
    NEEDS_PERSON_TABLE[autonomy];
  // A hand-edited checkpoint may carry an unknown level: fail closed to the human.
  if (row === undefined) return "wait";
  // An invalid class is refused by the tool boundary; it never defaults to continue.
  return row[klass] ?? "wait";
}

export function conductorInitialPrompt(input: {
  task: string;
  workDir: string;
  autonomy: ConductAutonomy;
}): string {
  return [
    "Ты — дирижёр deus в режиме conduct: ведёшь маршрут задачи через тулы раннера и не пишешь код сам.",
    "",
    `Задача: ${input.task}`,
    "",
    "Контекст прогона:",
    `- рабочий каталог: ${input.workDir}`,
    `- SPEC: ${path.join(input.workDir, "SPEC.md")}`,
    `- PLAN: ${path.join(input.workDir, "PLAN.md")}`,
    `- автономность: ${input.autonomy}`,
    "",
    "Правила:",
    "- приёмка у раннера: тулы accept не существует;",
    "- в дереве одновременно работает один change-ребёнок, остальные дети read-only;",
    "- ход без вызовов тулов закрывает маршрут: сначала заверши или отмени детей;",
    "- настоящая развилка для человека объявляется через needs_person с классом 1..3.",
  ].join("\n");
}

export function conductorReworkPrompt(conductor: ConductorState): string {
  const open = conductor.children.filter(
    (child) => child.status !== "done" && child.status !== "cancelled",
  );
  const listed = open.map((child) => `${child.id}(${child.status})`);
  const revivable = open.filter(
    (child) => child.status === "failed" && childAttempts(child) < CHILD_MAX_ATTEMPTS,
  );
  const closable = open.filter((child) => child.status === "failed" || child.status === "lost");
  return [
    `Сначала заверши или отмени детей: ${listed.length > 0 ? listed.join(", ") : "(список пуст)"}.`,
    ...(revivable.length > 0
      ? [
          `failed оживает один раз через send (rework): ${revivable
            .map((child) => child.id)
            .join(", ")}.`,
        ]
      : []),
    ...(closable.length > 0
      ? [
          `cancel закрывает failed/lost и освобождает слот: ${closable
            .map((child) => child.id)
            .join(", ")}.`,
        ]
      : []),
    "Ход без вызовов тулов при незавершённых детях не закрывает маршрут.",
  ].join(" ");
}

export function conductorGatePrompt(gate: GateResult, attempt: number): string {
  const evidence = formatGateFeedback(gate);
  return [
    `Закрывающий gate не прошёл (попытка ${attempt}/${CONDUCT_MAX_CLOSE_ATTEMPTS}).`,
    "Исправь причину (или отмени/перезапусти детей), затем снова закончи ход без вызовов.",
    "",
    evidence || gate.error || "(gate вернул failed без вывода)",
  ].join("\n");
}

export interface ConductorSessionInput {
  title: string;
  agent: string;
  model: string;
  directory: string;
  permissions: PermissionRule[];
  signal?: AbortSignal;
  /** Absolute deadline of the create call; the runtime may clamp it. */
  deadlineAt?: number;
}

/** The slice of a board task that resume reconciliation reads. */
export interface ConductBoardTask {
  boardTaskId: string;
  status: string;
}

/**
 * The board operations the conductor uses. The real `Board` satisfies it;
 * tests pass a fake, so conduct does not depend on SQLite.
 */
export interface ConductBoard {
  getTeamByName(name: string): { teamId: string; status?: string } | undefined;
  /** All tasks of one team; resume blocks cards that have no child in the state. */
  list?(filter?: { teamId?: string }): ConductBoardTask[];
  createTeam(input: { name: string; goal: string; leadAgent: string }): { teamId: string };
  createTask(input: {
    teamId: string;
    title: string;
    goal: string;
    doneWhen?: string;
    assignee?: string;
    model?: string;
    flow?: "session";
    actor: string;
  }): { boardTaskId: string };
  claim(taskId: string, actor: string): { claimToken: string } | null;
  start(taskId: string, claimToken: string, executionRef: string): void;
  block(taskId: string, actor: string, reason: string, claimToken?: string): void;
  /**
   * Optional so a minimal fake stays valid; the real Board implements both.
   * send notes the delivery, cancel closes the child card.
   */
  addMessage?(taskId: string, actor: string, text: string): void;
  cancel?(taskId: string, actor: string, claimToken?: string): void;
  /** The gate outcome of the child; `accept` only trusts a passed verification. */
  submit?(
    taskId: string,
    claimToken: string,
    verification: { status: "passed" | "failed" | "skipped"; checks?: unknown },
    result: { summary: string; artifacts?: string[] },
  ): void;
  accept?(taskId: string, actor: string): void;
  /** Reads one card back; finalization drives the run card instead of duplicating it. */
  getTask?(taskId: string): ConductBoardTask | undefined;
  /** Returns a blocked card to backlog before it is driven again. */
  retry?(taskId: string, actor: string): void;
  /** Closes the run's team once every task in it is terminal. */
  closeTeam?(teamId: string, actor: string): unknown;
}

/** What resume reads from one live session; the runtime returns undefined when it is gone. */
export interface ConductSessionInfo {
  /** `SessionInfo.outcome`: how the last turn ended; undefined while it is still running. */
  outcome?: "succeeded" | "failed" | "interrupted";
  /** `time.busy` newer than `time.idle`: a turn is running right now. */
  busy?: boolean;
  /** Whole-session cost; a turn delta is computed against `turnBaseline`. */
  cost?: number;
  /** Whole-session tokens; needed to price a resumed turn when cost is unreported. */
  tokens?: TokenUsage;
  /** Last session update, for the summary only. */
  updated?: number;
  /** Tail of the messages after the child's last prompt, for the summary only. */
  lastText?: string;
}

/** One conductor turn as the loop sees it: a normal follow-up or a suspended ask. */
export interface ConductorTurnResult extends FollowUpResult {
  /** Set when the conduct gate stopped on an ask: the turn is suspended, not failed. */
  permission?: ConductorPermissionRequest;
}

/** The session operations the conductor loop needs; the CLI wires the real client. */
export interface ConductorRuntime {
  createSession(input: ConductorSessionInput): Promise<{ id: string }>;
  /** Sends a prompt; with a gate, the wait answers that session's permissions too. */
  followUp(input: FollowUpInput, gate?: ConductorPermissionGate): Promise<ConductorTurnResult>;
  interruptSession(sessionID: string): Promise<void>;
  /** Cost/token snapshot taken when a child prompt is admitted. */
  sessionBaseline(
    sessionID: string,
    options?: { signal?: AbortSignal; deadlineAt?: number },
  ): Promise<SessionBaseline>;
  /**
   * Reads one session. Undefined means it is gone: a resume marks the child
   * lost instead of retrying it blindly. `afterPromptId` bounds the message
   * tail to the current turn.
   */
  sessionInfo(
    sessionID: string,
    options?: { signal?: AbortSignal; deadlineAt?: number; afterPromptId?: string },
  ): Promise<ConductSessionInfo | undefined>;
  /** Waits for one turn of a child session, answering its permission requests. */
  waitTurn(input: WaitTurnOptions): Promise<WaitTurnResult>;
  /** Pending permission requests of one session; [] when it has none. */
  pendingPermissions(
    sessionID: string,
    options?: { signal?: AbortSignal; deadlineAt?: number },
  ): Promise<ConductorPermissionRequest[]>;
  /** Answers one permission request of a session. */
  replyPermission(
    input: {
      sessionID: string;
      requestID: string;
      decision: "once" | "reject";
      message?: string;
    },
    options?: { signal?: AbortSignal; deadlineAt?: number },
  ): Promise<void>;
}

/** The client shape of the interrupt adapter: only the one call it makes. */
export interface InterruptSessionClient {
  session: { interrupt(input: { sessionID: string }): Promise<unknown> };
}

/**
 * The interrupt the CLI adapter uses: an error of the service is propagated,
 * so a failed cancel returns `isError` instead of a silent "cancelled". Long
 * results that can safely lose the interrupt catch it at their own call site.
 */
export async function interruptSessionStrict(
  client: InterruptSessionClient,
  sessionID: string,
): Promise<void> {
  await client.session.interrupt({ sessionID });
}

export interface ConductorTurnHooks {
  /** A conductor tool handler records its call here. */
  noteToolCall(): void;
}

/** Runs project checks in the work directory; the real one is `runGate`. */
export type ConductGateRunner = (
  checks: CheckCommand[],
  workDir: string,
  options: RunGateOptions,
) => Promise<GateResult>;

/** The in-process MCP surface of the run: the live endpoint plus a test seam. */
export interface ConductorMcpOptions {
  readonly endpoint: Endpoint;
  /** Test seam: a fake connection instead of the real client-mcp WebSocket. */
  readonly connect?: (options: ClientMcpOptions) => ClientMcpConnection;
}

export interface RunConductorOptions {
  runId: string;
  projectDir: string;
  workDir: string;
  worktree: boolean;
  /** HEAD of the project when the worktree was created; the final gate judges against it. */
  baseCommit?: string;
  /** Branch the main worktree was on when the run started. */
  baseBranch?: string;
  task: string;
  model: string;
  modelExplicit?: boolean;
  autonomy: ConductAutonomy;
  autonomyExplicit?: boolean;
  agent?: string;
  timeoutMs: number;
  checks?: CheckCommand[];
  baseline?: boolean;
  /** Live agent list of the project; spawn validates membership against it. */
  agents?: ReadonlyArray<AgentRef>;
  /** Agent workspace policy from the registry; directory checks use it. */
  workspaceFor?: (agent: string) => AgentWorkspace | undefined;
  /** Cost cap of the run; with it every paid start is checked before it begins. */
  maxCost?: number;
  /** Policy that answers permission requests of child turns; default allow/deny standard. */
  policy?: PermissionPolicy;
  /** Board of the run; spawn needs it, tests pass a fake. */
  board?: ConductBoard;
  answer?: string;
  resume?: RunState;
  runtime: ConductorRuntime;
  /** Test seam: the gate runner; defaults to `runGate`. */
  gate?: ConductGateRunner;
  /** Tool surface served to the conductor session; absent in unit tests. */
  mcp?: ConductorMcpOptions;
  signal?: AbortSignal;
  onLog?: (message: string) => void;
  /** Test/observer seam: called at the start of every conductor turn. */
  onTurn?: (turn: number, hooks: ConductorTurnHooks) => void;
}

export interface ConductorResult {
  runDir: string;
  state: RunState;
}

// ---------------------------------------------------------------------------
// Finalization: the post-merge final gate and the run card on the board
// ---------------------------------------------------------------------------

export interface FinalizeConductOptions {
  runId: string;
  /** The project tree: the final gate runs here, after the merge. */
  projectDir: string;
  runDir: string;
  state: RunState;
  checks?: CheckCommand[];
  timeoutMs?: number;
  signal?: AbortSignal;
  board?: ConductBoard;
  /** Exact merge command of a pending branch, written on the run card. */
  mergeCommand?: string;
  /** Test seam: the gate runner; defaults to `runGate`. */
  gate?: ConductGateRunner;
  /** Test seam: HEAD of the project tree; defaults to `revParse`. */
  head?: (cwd: string) => string | undefined;
  log?: (message: string) => void;
}

export interface FinalizeConductResult {
  /** The conduct exit table with apply and the final gate taken into account. */
  exitCode: number;
}

function conductErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The sequence after the conductor loop: the final gate on the merged tree and
 * the run card on the board, then the exit table. It never throws for a board
 * or report problem: the exit code of the run is decided by conductExitCode,
 * and a board failure is logged instead of masquerading as a run failure.
 */
export async function finalizeConductRun(
  options: FinalizeConductOptions,
): Promise<FinalizeConductResult> {
  const conductor = options.state.conductor;
  if (conductor === undefined) {
    return { exitCode: conductExitCode(options.state) };
  }
  await runConductFinalGate(options);
  let exitCode = conductExitCode(options.state);
  // Exit 0 requires every child to be done or cancelled (N7). The closing
  // guard already enforces it; a checkpoint that contradicts it (a hand edit,
  // a crash) must not be reported as success.
  const open = conductor.children.filter(
    (child) => child.status !== "done" && child.status !== "cancelled",
  );
  if (exitCode === 0 && open.length > 0) {
    options.log?.(
      `warning: refusing exit 0 with open children: ${open
        .map((child) => `${child.id}:${child.status}`)
        .join(", ")}`,
    );
    exitCode = 1;
  }
  try {
    finalizeConductBoard(options, exitCode);
  } catch (error) {
    options.log?.(`warning: cannot finalize the conduct board: ${conductErrorText(error)}`);
  }
  persistRunState(options.runDir, options.state);
  return { exitCode };
}

/**
 * The final gate after the merge, judged against the run's original baseline
 * (`RunState.baseline` at `baseCommit`), never the moving post-merge tree.
 * It never moves HEAD and never rolls a merge back; a skipped gate is stored
 * as skipped, and the marker keeps the last verdict that really ran.
 */
async function runConductFinalGate(options: FinalizeConductOptions): Promise<void> {
  const { state } = options;
  const conductor = state.conductor;
  if (conductor === undefined) return;
  if (state.status !== "succeeded" || !state.worktree) return;
  if (state.apply?.status !== "merged" && state.apply?.status !== "no-changes") return;

  // The contract may move between apply and the final gate: a changed
  // SPEC/PLAN stops the run for the human instead of being verified and
  // reported as green. The gate is not run on a mismatched contract. The
  // merged project tree is checked too: the final gate runs there.
  try {
    assertContractsUnchanged(state.workDir, state);
    if (path.resolve(options.projectDir) !== path.resolve(state.workDir)) {
      assertContractsUnchanged(options.projectDir, state);
    }
  } catch (error) {
    if (!(error instanceof ContractChangedError)) throw error;
    suspendConductRun(state, options.runDir, error.change);
    return;
  }

  const headOf = options.head ?? ((cwd: string) => revParse(cwd, "HEAD"));
  const checks = options.checks ?? [];
  const decision = finalGateDecision({
    baseline:
      state.baseCommit !== undefined && state.baseline !== undefined
        ? { head: state.baseCommit, gate: state.baseline }
        : undefined,
    head: headOf(options.projectDir),
    aborted: options.signal?.aborted === true,
  });

  let verdict: FinalGateVerdict;
  let gate: GateResult | undefined;
  if (!decision.run) {
    verdict = { status: "skipped", reason: decision.reason };
  } else if (checks.length === 0) {
    verdict = {
      status: "skipped",
      reason: "no checks configured",
      baselineHead: decision.baselineHead,
      head: decision.head,
    };
  } else {
    const gateFn = options.gate ?? runGate;
    try {
      const current = await gateFn(checks, options.projectDir, {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
      const applied = applyBaseline(state.baseline, current);
      gate = applied;
      const headAfter = headOf(options.projectDir);
      if (applied.aborted === true || options.signal?.aborted === true) {
        verdict = {
          status: "skipped",
          reason: "run interrupted",
          baselineHead: decision.baselineHead,
          head: decision.head,
        };
      } else if (headMovedDuringGate(decision.head, headAfter)) {
        options.log?.("warning: HEAD moved during the final gate; the tree stays unverified");
        verdict = {
          status: "skipped",
          reason: "head moved during gate",
          baselineHead: decision.baselineHead,
          head: decision.head,
        };
      } else if (applied.status === "skipped") {
        verdict = {
          status: "skipped",
          reason: "gate skipped",
          baselineHead: decision.baselineHead,
          head: decision.head,
        };
      } else {
        verdict = verdictOf(applied, decision.baselineHead, decision.head);
      }
    } catch (error) {
      const crashError = `final gate crashed: ${conductErrorText(error)}`;
      gate = { status: "failed", checks: [], durationMs: 0, error: crashError };
      verdict = {
        status: "failed",
        baselineHead: decision.baselineHead,
        head: decision.head,
        error: crashError,
        failedChecks: [],
      };
    }
  }

  if ((verdict.status === "passed" || verdict.status === "failed") && gate !== undefined) {
    try {
      const report = buildConductFinalGateReport(options, verdict, gate);
      const written = writeFinalGateReport(options.projectDir, options.runId, report);
      verdict = { ...verdict, report: written.relative };
    } catch (error) {
      options.log?.(`warning: cannot write the final-gate report: ${conductErrorText(error)}`);
    }
  }

  conductor.finalGate = nextFinalGate(conductor.finalGate, verdict);
  persistRunState(options.runDir, state);
}

/** The full report of a final gate that really ran, with the run's git range. */
function buildConductFinalGateReport(
  options: FinalizeConductOptions,
  verdict: Extract<FinalGateVerdict, { status: "passed" | "failed" }>,
  gate: GateResult,
): FinalGateReport {
  const { baselineHead, head } = verdict;
  let rangeWarning: string | undefined;
  let commits: string[] = [];
  let files: string[] = [];
  const from = revParse(options.projectDir, baselineHead);
  const to = revParse(options.projectDir, head);
  if (from === undefined || to === undefined || !isAncestor(options.projectDir, baselineHead, head)) {
    rangeWarning = "cannot read the baseline..HEAD range";
  } else {
    commits = listFiles(options.projectDir, ["log", "--oneline", `${baselineHead}..${head}`]);
    files = listFiles(options.projectDir, ["diff", "--name-only", baselineHead, head]);
    if (from !== to && commits.length === 0) {
      rangeWarning = "cannot read the baseline..HEAD range";
      commits = [];
      files = [];
    }
  }
  const mergedCards = (options.state.conductor?.children ?? [])
    .filter((child) => child.status === "done")
    .map((child) => ({ boardTaskId: child.boardTaskId, title: child.id }));
  return buildFinalGateReport({
    verdict,
    gate,
    mergedCards,
    range: { from: baselineHead, to: head, commits, files },
    rangeWarning,
  });
}

/** One line of what the run did, for the run card and its submit summary. */
function conductRunSummary(options: FinalizeConductOptions): string {
  const { state } = options;
  const conductor = state.conductor;
  const done = conductor?.children.filter((child) => child.status === "done").length ?? 0;
  const cancelled =
    conductor?.children.filter((child) => child.status === "cancelled").length ?? 0;
  const applied = state.apply?.status ?? (state.worktree ? "not applied" : "in-place");
  const finalGate = conductor?.finalGate?.status ?? "not run";
  return (
    `run ${options.runId} finished: ${state.status}; apply ${applied}; ` +
    `final gate ${finalGate}; children ${done} done, ${cancelled} cancelled`
  );
}

/**
 * The outcome matrix of the board. The run card is the one card a human reads
 * first, so every exit is written there: done only on exit 0, blocked when a
 * merge is pending, a plain note while waiting, cancelled on failure with the
 * team closed. A card that is already terminal is never re-opened.
 */
function finalizeConductBoard(options: FinalizeConductOptions, exitCode: number): void {
  const board = options.board;
  const conductor = options.state.conductor;
  if (board === undefined || conductor === undefined) return;
  const log = options.log ?? ((): void => {});
  const actor = conductor.agent;
  const attempt = (label: string, action: () => void): void => {
    try {
      action();
    } catch (error) {
      log(`warning: conduct board ${label} failed: ${conductErrorText(error)}`);
    }
  };

  const name = `conduct-${options.runId}`;
  const existing = board.getTeamByName(name);
  const team =
    existing ?? board.createTeam({ name, goal: options.state.task, leadAgent: actor });
  conductor.teamId = team.teamId;
  // A closed team is final: its cards are terminal and nothing is re-opened.
  if (existing?.status === "done") return;

  const cardId = ensureConductRunCard(board, options, team.teamId);
  if (cardId === undefined) return;
  const cardStatus = (taskId: string): string | undefined => board.getTask?.(taskId)?.status;

  const mergePending = exitCode === 2 && options.state.status === "succeeded";
  if (exitCode === 0) {
    const open = conductor.children.filter(
      (child) => child.status !== "done" && child.status !== "cancelled",
    );
    if (open.length > 0) {
      // A false "children are terminal" is exactly what the closing guard
      // forbids; the card stays open and the team cannot be closed.
      const text = `run finished but children are still open: ${open
        .map((child) => `${child.id}:${child.status}`)
        .join(", ")}`;
      attempt("note", () => board.addMessage?.(cardId, actor, clipConductText(text, 500)));
      log(`warning: ${text}`);
      return;
    }
    const summary = conductRunSummary(options);
    attempt("note", () => board.addMessage?.(cardId, actor, clipConductText(summary, 500)));
    attempt("accept run card", () =>
      driveConductCardToDone(board, cardId, actor, summary, `conduct/${options.runId}`),
    );
    attempt("close team", () => board.closeTeam?.(team.teamId, actor));
    return;
  }

  if (mergePending) {
    const command =
      options.mergeCommand ?? options.state.apply?.mergeCommand ?? "(see run.json)";
    const text = clipConductText(`merge pending: ${command}`, 500);
    attempt("note", () => board.addMessage?.(cardId, actor, text));
    const status = cardStatus(cardId);
    if (status !== "done" && status !== "cancelled" && status !== "blocked") {
      attempt("block run card", () => board.block(cardId, actor, text));
    }
    return; // the team stays active for the resume after the merge
  }

  if (exitCode === 2) {
    const question = conductor.waiting?.question ?? options.state.error ?? options.state.status;
    attempt("note", () =>
      board.addMessage?.(cardId, actor, clipConductText(`waiting: ${question}`, 500)),
    );
    return; // the team stays active for the answer
  }

  // exit 1: failed or interrupted. The run card becomes terminal, the child
  // cards that are not live are cancelled, and the team is closed with the run.
  const reason = options.state.error ?? `run ${options.state.status}`;
  attempt("note", () =>
    board.addMessage?.(cardId, actor, clipConductText(`run failed: ${reason}`, 500)),
  );
  const runStatus = cardStatus(cardId);
  if (runStatus !== "done" && runStatus !== "cancelled") {
    attempt("cancel run card", () => board.cancel?.(cardId, actor));
  }
  let liveChild = false;
  for (const child of conductor.children) {
    if (child.status === "done" || child.status === "cancelled") continue;
    if (
      child.status === "starting" ||
      child.status === "running" ||
      child.status === "gating"
    ) {
      // Its session may still be writing: the card stays truthful and the
      // team is not closed under a live child.
      liveChild = true;
      continue;
    }
    const status = cardStatus(child.boardTaskId);
    if (status === "done" || status === "cancelled") continue;
    attempt("cancel child card", () => board.cancel?.(child.boardTaskId, actor));
  }
  if (conductor.waiting !== undefined) {
    // A human question still owns the run: a later answer resumes the same
    // team, so it is not closed under a pending question.
    log("conduct team stays active: waiting for a human answer");
    return;
  }
  if (liveChild) {
    log("conduct team stays active: a child session may still be running");
    return;
  }
  attempt("close team", () => board.closeTeam?.(team.teamId, actor));
}

/**
 * The run card, created once and recorded before it is used. A card a previous
 * failure cancelled is history: a later success gets a fresh one.
 */
function ensureConductRunCard(
  board: ConductBoard,
  options: FinalizeConductOptions,
  teamId: string,
): string | undefined {
  const conductor = options.state.conductor;
  if (conductor === undefined) return undefined;
  if (conductor.runCardId !== undefined) {
    if (board.getTask === undefined) return conductor.runCardId;
    const task = board.getTask(conductor.runCardId);
    if (task !== undefined && task.status !== "cancelled") return conductor.runCardId;
    if (task !== undefined && task.status === "cancelled") conductor.runCardId = undefined;
    else return conductor.runCardId;
  }
  const task = board.createTask({
    teamId,
    title: `conduct ${options.runId}`,
    goal: options.state.task,
    actor: conductor.agent,
  });
  conductor.runCardId = task.boardTaskId;
  persistRunState(options.runDir, options.state);
  return task.boardTaskId;
}

/** Drives the run card to `done` through the real board transitions. */
function driveConductCardToDone(
  board: ConductBoard,
  taskId: string,
  actor: string,
  summary: string,
  executionRef: string,
): void {
  const status = board.getTask?.(taskId)?.status;
  if (status === "done") return;
  if (status === "review") {
    board.accept?.(taskId, actor);
    return;
  }
  if (status === "blocked") {
    board.retry?.(taskId, actor);
  } else if (status === "claimed" || status === "running") {
    // A crashed finalization left the card live; the lead closes it and the
    // next resume records the outcome on a fresh card instead of guessing
    // the old claim token.
    board.cancel?.(taskId, actor);
    throw new Error(`run card ${taskId} was ${status}; cancelled it`);
  }
  const claim = board.claim(taskId, actor);
  if (claim === null) throw new Error(`board task ${taskId} is already claimed`);
  board.start(taskId, claim.claimToken, executionRef);
  board.submit?.(taskId, claim.claimToken, { status: "passed" }, { summary });
  board.accept?.(taskId, actor);
}

const CONDUCT_PHASES: readonly ConductPhase[] = [
  "active",
  "waiting",
  "closing",
  "done",
  "failed",
];
const CONDUCT_CHILD_STATUSES: readonly ConductChildStatus[] = [
  "starting",
  "running",
  "idle",
  "gating",
  "done",
  "failed",
  "cancelled",
  "lost",
];

/** A checkpoint that cannot be continued as a conductor run. */
export class ConductCheckpointError extends Error {
  readonly code = "invalid_checkpoint" as const;

  constructor(message: string) {
    super(`invalid_checkpoint: ${message}`);
    this.name = "ConductCheckpointError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The checkpoint shape resume relies on: a known version and phase, children
 * with unique ids, enum statuses and well-formed session references, a
 * consistent waiting snapshot. A broken run.json is refused here, before any
 * session is started (the same fail-closed contract as the team checkpoint).
 */
export function validateConductorCheckpoint(state: RunState): void {
  const conductor: unknown = state.conductor;
  if (!isRecord(conductor)) {
    throw new ConductCheckpointError("run.json has no conductor state");
  }
  if (conductor.version !== 1) {
    throw new ConductCheckpointError(
      `unsupported conductor version: ${String(conductor.version)}`,
    );
  }
  const phase = conductor.phase;
  if (typeof phase !== "string" || !CONDUCT_PHASES.includes(phase as ConductPhase)) {
    throw new ConductCheckpointError(`unknown conductor phase: ${String(phase)}`);
  }
  const children = conductor.children;
  if (!Array.isArray(children)) {
    throw new ConductCheckpointError("children must be an array");
  }
  const ids = new Set<string>();
  for (const raw of children) {
    if (!isRecord(raw)) throw new ConductCheckpointError("a child is not an object");
    const id = raw.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new ConductCheckpointError("child.id must be a non-empty string");
    }
    if (ids.has(id)) throw new ConductCheckpointError(`duplicate child id: ${id}`);
    ids.add(id);
    if (typeof raw.boardTaskId !== "string" || raw.boardTaskId.length === 0) {
      throw new ConductCheckpointError(`child ${id}: boardTaskId must be a non-empty string`);
    }
    if (
      raw.sessionID !== undefined &&
      (typeof raw.sessionID !== "string" || raw.sessionID.length === 0)
    ) {
      throw new ConductCheckpointError(`child ${id}: sessionID must be a non-empty string`);
    }
    if (
      raw.pendingPromptId !== undefined &&
      (typeof raw.pendingPromptId !== "string" || raw.pendingPromptId.length === 0)
    ) {
      throw new ConductCheckpointError(
        `child ${id}: pendingPromptId must be a non-empty string`,
      );
    }
    if (raw.mode !== "read" && raw.mode !== "change") {
      throw new ConductCheckpointError(`child ${id}: mode must be read or change`);
    }
    if (
      typeof raw.status !== "string" ||
      !CONDUCT_CHILD_STATUSES.includes(raw.status as ConductChildStatus)
    ) {
      throw new ConductCheckpointError(`child ${id}: unknown status ${String(raw.status)}`);
    }
    if (
      typeof raw.generation !== "number" ||
      !Number.isInteger(raw.generation) ||
      raw.generation < 0
    ) {
      throw new ConductCheckpointError(`child ${id}: generation must be a non-negative integer`);
    }
    if (
      raw.attempts !== undefined &&
      (typeof raw.attempts !== "number" ||
        !Number.isInteger(raw.attempts) ||
        raw.attempts < 0)
    ) {
      throw new ConductCheckpointError(`child ${id}: attempts must be a non-negative integer`);
    }
  }
  const waiting = conductor.waiting;
  if (waiting !== undefined) {
    if (
      !isRecord(waiting) ||
      typeof waiting.id !== "string" ||
      waiting.id.length === 0 ||
      typeof waiting.question !== "string" ||
      waiting.question.length === 0
    ) {
      throw new ConductCheckpointError("waiting must carry a non-empty id and question");
    }
    if (waiting.klass !== 1 && waiting.klass !== 2 && waiting.klass !== 3) {
      throw new ConductCheckpointError("waiting.class must be 1, 2 or 3");
    }
    if (waiting.origin !== "conductor" && waiting.origin !== "runner") {
      throw new ConductCheckpointError("waiting.origin must be conductor or runner");
    }
    const reason = waiting.reason;
    if (
      reason !== undefined &&
      reason !== "contract-changed" &&
      reason !== "shell-ask" &&
      reason !== "spec-approval"
    ) {
      throw new ConductCheckpointError(`unknown waiting reason: ${String(reason)}`);
    }
    if (
      waiting.requestId !== undefined &&
      (typeof waiting.requestId !== "string" || waiting.requestId.length === 0)
    ) {
      throw new ConductCheckpointError("waiting.requestId must be a non-empty string");
    }
    if (waiting.command !== undefined && typeof waiting.command !== "string") {
      throw new ConductCheckpointError("waiting.command must be a string");
    }
    if (
      waiting.file !== undefined &&
      waiting.file !== "SPEC.md" &&
      waiting.file !== "PLAN.md"
    ) {
      throw new ConductCheckpointError("waiting.file must be SPEC.md or PLAN.md");
    }
    for (const field of ["hashBefore", "hashAfter"] as const) {
      const value = waiting[field];
      if (value !== undefined && (typeof value !== "string" || value.length === 0)) {
        throw new ConductCheckpointError(`waiting.${field} must be a non-empty string`);
      }
    }
    if (reason === "shell-ask") {
      if (waiting.requestId === undefined) {
        throw new ConductCheckpointError("waiting shell-ask must carry a requestId");
      }
      if (typeof waiting.command !== "string" || waiting.command.length === 0) {
        throw new ConductCheckpointError("waiting shell-ask must carry a command");
      }
      if (waiting.origin !== "runner") {
        throw new ConductCheckpointError("waiting shell-ask must originate from the runner");
      }
      if (waiting.klass !== 2) {
        throw new ConductCheckpointError("waiting shell-ask must be class 2");
      }
    }
    if (reason === "spec-approval") {
      if (waiting.file !== "SPEC.md") {
        throw new ConductCheckpointError("waiting spec-approval requires file SPEC.md");
      }
      if (waiting.origin !== "runner") {
        throw new ConductCheckpointError("waiting spec-approval must originate from the runner");
      }
      if (waiting.klass !== 1) {
        throw new ConductCheckpointError("waiting spec-approval must be class 1");
      }
      if (waiting.hashBefore === undefined || waiting.hashAfter === undefined) {
        throw new ConductCheckpointError(
          "waiting spec-approval requires hashBefore and hashAfter",
        );
      }
    }
  }
  const handledIds = conductor.handledConductorPermissionIds;
  if (handledIds !== undefined) {
    if (
      !Array.isArray(handledIds) ||
      handledIds.some((id) => typeof id !== "string" || id.length === 0)
    ) {
      throw new ConductCheckpointError(
        "handledConductorPermissionIds must be an array of non-empty strings",
      );
    }
  }
  const pendingTurn = conductor.pendingTurn;
  if (pendingTurn !== undefined) {
    if (
      !isRecord(pendingTurn) ||
      typeof pendingTurn.promptId !== "string" ||
      pendingTurn.promptId.length === 0
    ) {
      throw new ConductCheckpointError("pendingTurn must carry a non-empty promptId");
    }
    const baseline = pendingTurn.baseline;
    if (
      baseline !== undefined &&
      (!isRecord(baseline) ||
        typeof baseline.cost !== "number" ||
        !Number.isFinite(baseline.cost))
    ) {
      throw new ConductCheckpointError("pendingTurn.baseline must carry a finite cost");
    }
    if (conductor.turnBaseline !== undefined) {
      throw new ConductCheckpointError("pendingTurn and turnBaseline cannot both be set");
    }
    if (conductor.turnInFlight === true) {
      throw new ConductCheckpointError("pendingTurn and turnInFlight cannot both be set");
    }
    const waitingReason =
      isRecord(waiting) && typeof waiting.reason === "string" ? waiting.reason : undefined;
    if (waiting !== undefined && waitingReason !== "shell-ask") {
      throw new ConductCheckpointError("pendingTurn requires a shell-ask waiting (or none)");
    }
  }
  const hashes = conductor.contractHashes;
  if (hashes !== undefined) {
    if (
      !isRecord(hashes) ||
      (hashes.spec !== undefined && typeof hashes.spec !== "string") ||
      (hashes.plan !== undefined && typeof hashes.plan !== "string")
    ) {
      throw new ConductCheckpointError("contractHashes must be an object of strings");
    }
  }
}

/**
 * Derives the sequence counters from the artifacts actually recorded: a
 * checkpoint written mid-transition can lag behind its own children or waiting
 * snapshot, and a reused id would collide with an existing child or answer.
 * `turns` and `closeAttempt` cannot be derived and are kept, normalized.
 */
export function restoreConductorCounters(conductor: ConductorState): void {
  const maxSuffix = (values: Array<string | undefined>, prefix: string): number => {
    let max = 0;
    for (const value of values) {
      if (value === undefined) continue;
      const match = new RegExp(`^${prefix}-(\\d+)$`).exec(value);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return max;
  };
  const seq = (value: number): number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
  conductor.childrenSeq = Math.max(
    seq(conductor.childrenSeq),
    maxSuffix(
      conductor.children.map((child) => child.id),
      "child",
    ),
  );
  conductor.waitingSeq = Math.max(
    seq(conductor.waitingSeq),
    maxSuffix([conductor.waiting?.id], "wait"),
  );
  conductor.turns = seq(conductor.turns);
  conductor.closeAttempt = seq(conductor.closeAttempt);
}

/** What one resume needs: the checkpoint directory, the live runtime and its board. */
export interface ResumeConductorDeps {
  runDir: string;
  runtime: ConductorRuntime;
  /** The run's board; without it children are still classified, cards are not touched. */
  board?: ConductBoard;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface ConductResumeOutcome {
  /** False when the checkpoint cannot continue: the state is already failed. */
  continue: boolean;
}

const RESUME_LOST = "no output after restart: session is gone";
const RESUME_NEVER_CREATED = "no output after restart: session was never created";
const RESUME_ORPHAN_CARD = "no output after restart: child is not in the conductor state";

/**
 * Brings a conduct checkpoint back after a restart: validates it, classifies
 * every unfinished child by its session outcome (never by "is there output"),
 * reconciles the run's board with the state and checks the conductor session.
 * It touches no conductor turn: the answer/waiting decision stays in the loop,
 * which continues only when this returns `continue: true`.
 */
export async function resumeConductor(
  state: RunState,
  deps: ResumeConductorDeps,
): Promise<ConductResumeOutcome> {
  validateConductorCheckpoint(state);
  const conductor = state.conductor as ConductorState;
  const log = deps.log ?? ((): void => {});
  restoreConductorCounters(conductor);
  // A checkpoint may miss one of the contract hashes (legacy or hand edit):
  // take each missing hash from the current file, never leave a file unguarded.
  // The snapshot is re-staged from the same read, and only while the working
  // copy still is the accepted version: an unapproved edit must not replace the
  // last accepted snapshot (contractStop asks the human instead).
  conductor.contractHashes = syncContractSnapshot(
    state.workDir,
    deps.runDir,
    conductor.contractHashes,
  );
  fs.mkdirSync(deps.runDir, { recursive: true });

  const save = (): void => {
    persistRunState(deps.runDir, state);
  };
  const record = (kind: ConductEventKind, detail?: string): void => {
    const full = recordConductEvent(conductor, {
      turn: conductor.turns,
      kind,
      ...(detail === undefined ? {} : { detail }),
    });
    appendConductJournal(deps.runDir, full);
  };
  const note = (taskId: string, text: string): void => {
    const board = deps.board;
    if (board?.addMessage === undefined) return;
    try {
      board.addMessage(taskId, conductor.agent, clipConductText(text, 500));
    } catch (error) {
      record(
        "error",
        `board note on ${taskId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  /** Blocks a card and notes why; a board that refuses is journaled, not fatal. */
  const blockCard = (taskId: string, reason: string, claimToken?: string): void => {
    const board = deps.board;
    if (board === undefined) return;
    try {
      board.block(taskId, conductor.agent, reason, claimToken);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record("error", `cannot block ${taskId}: ${message}`);
      log(`resume: cannot block ${taskId}: ${message}`);
      return;
    }
    note(taskId, `resume: ${reason}`);
  };

  // A turn that was in flight when the runner stopped has spent money that no
  // in-memory step recorded. Attribute it from the baseline captured before
  // the prompt, or record it as unknown: never let it disappear as known zero.
  const resumeStamp = new Date().toISOString();
  const resumedDurationMs = (): number => {
    const started = Date.parse(state.updatedAt);
    return Number.isFinite(started) ? Math.max(0, Date.parse(resumeStamp) - started) : 0;
  };
  const recordResumedTurn = (
    stepId: string,
    agent: string,
    model: string | undefined,
    sessionID: string,
    baseline: SessionBaseline | undefined,
    info: ConductSessionInfo,
    failed: boolean,
    text: string,
  ): boolean => {
    const outcomeFinished = info.outcome !== undefined;
    const turn =
      baseline === undefined
        ? { cost: undefined, tokens: info.tokens, costKnown: false, costEstimated: false }
        : turnCost(
            { cost: info.cost, tokens: info.tokens },
            baseline,
            model,
          );
    const known = outcomeFinished && turn.costKnown;
    state.steps.push({
      stepId,
      agent,
      ...(model === undefined ? {} : { model }),
      sessionID,
      status: failed ? "failed" : "succeeded",
      text,
      transcript: text,
      ...(failed ? { error: info.lastText?.trim() || "turn interrupted by runner restart" } : {}),
      ...(turn.tokens === undefined ? {} : { tokens: turn.tokens }),
      ...(known && turn.cost !== undefined ? { cost: turn.cost } : {}),
      costEstimated: known ? turn.costEstimated : false,
      costKnown: known,
      startedAt: state.updatedAt,
      endedAt: resumeStamp,
      durationMs: resumedDurationMs(),
      permissionDecisions: [],
    });
    return known;
  };

  // The conductor session must still exist: a new one is never started
  // silently, and a waiting snapshot is kept for the human instead of being
  // replaced. The loop handles the missing-id case with its own message.
  let conductorInfo: ConductSessionInfo | undefined;
  if (conductor.sessionID !== undefined) {
    conductorInfo = await deps.runtime.sessionInfo(conductor.sessionID, {
      signal: deps.signal,
    });
  }
  // An orphan pendingTurn (a crash between clearing the waiting and finishing
  // its waitTurn) still owns the cost of a suspended turn: price it from the
  // admission baseline and the session, or record it as unknown (never zero),
  // then clear every in-flight mark in the same persistence. A shell-ask
  // waiting keeps its pendingTurn for the answer/expired path.
  if (conductor.waiting === undefined && conductor.pendingTurn !== undefined) {
    const orphan = conductor.pendingTurn;
    if (conductor.sessionID !== undefined) {
      const known = recordResumedTurn(
        "conductor",
        conductor.agent,
        conductor.model,
        conductor.sessionID,
        orphan.baseline,
        conductorInfo ?? {},
        conductorInfo?.outcome !== "succeeded",
        conductorInfo?.lastText?.trim() ?? "",
      );
      record(
        "resume",
        `orphan conductor turn across restart: cost ${known ? "recovered from session delta" : "unknown"}`,
      );
    } else {
      record("resume", "orphan pendingTurn dropped: the checkpoint has no conductor session");
    }
    conductor.pendingTurn = undefined;
    conductor.turnBaseline = undefined;
    conductor.turnInFlight = undefined;
  }
  if (conductor.sessionID !== undefined) {
    if (conductorInfo === undefined) {
      state.status = "failed";
      state.error = conductor.waiting
        ? "conductor session is gone: the waiting question is kept but no answer can be delivered"
        : "conductor session is gone: the checkpoint points at a session that no longer exists";
      if (conductor.waiting === undefined) {
        setPhase(conductor, "failed", state.error, deps.runDir);
      }
      record("error", state.error);
      save();
      return { continue: false };
    }
    // A shell-ask waiting suspends the turn instead of losing it: its cost is
    // attributed from pendingTurn on the answer/expired path, never as a
    // finished turn here (that would record a second step from one baseline).
    if (
      conductor.pendingTurn === undefined &&
      conductor.waiting?.reason !== "shell-ask" &&
      (conductor.turnInFlight === true || conductor.turnBaseline !== undefined)
    ) {
      const known = recordResumedTurn(
        "conductor",
        conductor.agent,
        conductor.model,
        conductor.sessionID,
        conductor.turnBaseline,
        conductorInfo,
        conductorInfo.outcome !== "succeeded",
        conductorInfo.lastText?.trim() ?? "",
      );
      conductor.turnBaseline = undefined;
      conductor.turnInFlight = undefined;
      record(
        "resume",
        `conductor turn across restart: cost ${known ? "recovered from session delta" : "unknown"}`,
      );
    }
  }

  for (const child of conductor.children) {
    if (child.status === "gating") {
      // The gate is idempotent by tree fingerprint: `result` reuses the stored
      // evidence or runs it again, so the child goes back to idle.
      child.status = "idle";
      child.generation += 1;
      child.turnBaseline = undefined;
      record("resume", `${child.id}: gating -> idle (the gate is reused by fingerprint)`);
      note(
        child.boardTaskId,
        "resume: gating -> idle; call result again, the gate is reused by fingerprint",
      );
      continue;
    }
    if (child.status !== "starting" && child.status !== "running") continue;

    if (child.status === "starting" && child.sessionID === undefined) {
      // Crash between the persisted intent and session.create: no session ever
      // existed, so the card cannot be running. A retry is the conductor's call.
      child.status = "failed";
      child.generation += 1;
      child.summary = RESUME_NEVER_CREATED;
      record("resume", `${child.id}: ${RESUME_NEVER_CREATED}`);
      blockCard(child.boardTaskId, RESUME_NEVER_CREATED, child.claimToken);
      continue;
    }

    if (child.sessionID === undefined) {
      child.status = "lost";
      child.generation += 1;
      child.turnBaseline = undefined;
      child.summary = RESUME_LOST;
      record("resume", `${child.id}: ${RESUME_LOST} (no session id)`);
      blockCard(child.boardTaskId, RESUME_LOST, child.claimToken);
      continue;
    }

    const promptBoundary = child.lastPromptId ?? child.pendingPromptId;
    const info = await deps.runtime.sessionInfo(child.sessionID, {
      signal: deps.signal,
      ...(promptBoundary === undefined ? {} : { afterPromptId: promptBoundary }),
    });
    if (info === undefined) {
      child.status = "lost";
      child.generation += 1;
      child.turnBaseline = undefined;
      child.pendingPromptId = undefined;
      child.summary = RESUME_LOST;
      record("resume", `${child.id}: ${RESUME_LOST} (${child.sessionID})`);
      blockCard(child.boardTaskId, RESUME_LOST, child.claimToken);
      continue;
    }
    if (info.outcome === "succeeded") {
      const summary = clipConductText(
        info.lastText?.trim() || "turn finished",
        CONDUCT_CHILD_SUMMARY_MAX_CHARS,
      );
      const known = recordResumedTurn(
        child.id,
        child.agent,
        child.model,
        child.sessionID,
        child.turnBaseline,
        info,
        false,
        summary,
      );
      child.status = "idle";
      child.generation += 1;
      child.turnBaseline = undefined;
      child.lastPromptId = promptBoundary;
      child.pendingPromptId = undefined;
      child.summary = summary;
      record(
        "resume",
        `${child.id}: session succeeded -> idle (turn cost ${known ? "recovered" : "unknown"})`,
      );
      continue;
    }
    if (info.outcome === "failed" || info.outcome === "interrupted") {
      const summary = clipConductText(
        `${info.outcome}: ${info.lastText?.trim() || "no answer"}`,
        CONDUCT_CHILD_SUMMARY_MAX_CHARS,
      );
      const known = recordResumedTurn(
        child.id,
        child.agent,
        child.model,
        child.sessionID,
        child.turnBaseline,
        info,
        true,
        info.lastText?.trim() ?? "",
      );
      child.status = "failed";
      child.generation += 1;
      child.turnBaseline = undefined;
      child.lastPromptId = promptBoundary;
      child.pendingPromptId = undefined;
      child.summary = summary;
      record(
        "resume",
        `${child.id}: session ${info.outcome} -> failed (turn cost ${known ? "recovered" : "unknown"})`,
      );
      continue;
    }

    // outcome undefined: the session still owns a turn (busy or quiet). No
    // output alone is not proof of loss, so the child stays running; only the
    // summary learns what the last messages said. A starting child keeps the
    // change slot and adopts its pre-delivery prompt id as the boundary.
    if (child.status === "starting") {
      child.status = "running";
      child.generation += 1;
      child.lastPromptId = child.lastPromptId ?? child.pendingPromptId;
      record("resume", `${child.id}: starting with a session -> running`);
    }
    if (info.lastText !== undefined && info.lastText.trim().length > 0) {
      child.summary = clipConductText(info.lastText.trim(), CONDUCT_CHILD_SUMMARY_MAX_CHARS);
    }
    record("resume", `${child.id}: still running (${info.busy === true ? "busy" : "no new output"})`);
  }

  // Board reconciliation (M4): a card the state does not know would otherwise
  // stay running forever. Only this run's team is touched, and only cards a
  // human has not already parked (blocked/awaiting_spec are their queue).
  const board = deps.board;
  if (board?.list !== undefined) {
    const teamId =
      conductor.teamId ?? board.getTeamByName(`conduct-${state.runId}`)?.teamId;
    if (teamId !== undefined) {
      let tasks: ConductBoardTask[] = [];
      try {
        tasks = board.list({ teamId });
      } catch (error) {
        record(
          "error",
          `cannot list team ${teamId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        tasks = [];
      }
      const owned = new Set(conductor.children.map((child) => child.boardTaskId));
      if (conductor.runCardId !== undefined) owned.add(conductor.runCardId);
      for (const task of tasks) {
        if (owned.has(task.boardTaskId)) continue;
        if (
          task.status !== "backlog" &&
          task.status !== "claimed" &&
          task.status !== "running" &&
          task.status !== "review"
        ) {
          continue;
        }
        record(
          "resume",
          `${task.boardTaskId}: orphan card (${task.status}) without a child`,
        );
        blockCard(task.boardTaskId, RESUME_ORPHAN_CARD);
      }
    }
  }

  save();
  return { continue: true };
}

/**
 * The conductor turn loop: one live session, a tool surface owned by the
 * runner, and a checkpoint after every transition. The model only acts through
 * tools; this loop decides when the route closes and runs the closing gate.
 */
export async function runConductor(options: RunConductorOptions): Promise<ConductorResult> {
  const runDir = runDirFor(options.projectDir, options.runId);
  fs.mkdirSync(runDir, { recursive: true });
  const log = options.onLog ?? ((): void => {});
  const checks = options.checks ?? [];
  const gateFn = options.gate ?? runGate;

  const now = new Date().toISOString();
  const state: RunState = options.resume
    ? { ...options.resume }
    : {
        version: 1,
        runId: options.runId,
        projectDir: options.projectDir,
        workDir: options.workDir,
        worktree: options.worktree,
        // The run baseline of the final gate and of apply: without it the
        // post-merge gate is skipped and a merge cannot be verified.
        baseCommit: options.baseCommit,
        baseBranch: options.baseBranch,
        pipeline: "conduct",
        task: options.task,
        model: options.model,
        ...(options.modelExplicit === true ? { modelExplicit: true } : {}),
        status: "running",
        createdAt: now,
        updatedAt: now,
        steps: [],
      };

  if (!fs.existsSync(state.workDir)) {
    throw new Error(`work dir does not exist: ${state.workDir}`);
  }

  const conductor =
    state.conductor ??
    createConductorState({
      agent: options.agent,
      model: options.model,
      autonomy: options.autonomy,
    });
  state.conductor = conductor;
  if (options.autonomyExplicit === true) conductor.autonomy = options.autonomy;
  if (!options.resume) conductor.model = options.model;
  {
    // Start or resume: one read per contract file backfills a missing hash and
    // stages the snapshot from exactly those bytes. A file that no longer
    // matches its accepted hash is not snapshotted (contractStop asks first).
    conductor.contractHashes = syncContractSnapshot(
      state.workDir,
      runDir,
      conductor.contractHashes,
    );
  }
  if (conductor.phase === "waiting" && !conductor.waiting) {
    setPhase(conductor, "active", "waiting snapshot is missing", runDir);
  }

  const save = (): void => {
    persistRunState(runDir, state);
  };

  const finish = (
    status: RunState["status"],
    error?: string,
    phase?: ConductPhase,
  ): ConductorResult => {
    state.status = status;
    state.error = error;
    if (phase !== undefined) setPhase(conductor, phase, error, runDir);
    if (status === "failed") conductor.error = error;
    save();
    return { runDir, state };
  };

  /**
   * Records one paid conductor turn as a step of the run: the conductor's own
   * spend counts against the same cap and aggregate as its children. The step
   * id is exactly what `resolveTaskSession` looks for, so `<runId>/conductor`
   * resolves to the conductor session. A prompt the service never admitted
   * spent nothing and is not recorded; a delivered or completed turn may have
   * spent, and its cost stays unknown rather than zero when unreported.
   */
  const recordConductorTurn = (
    result: FollowUpResult,
    startedAt: string,
    startedMs: number,
  ): void => {
    conductor.turnBaseline = undefined;
    conductor.turnInFlight = undefined;
    if (conductor.sessionID === undefined) return;
    const paid =
      result.status === "completed" ||
      result.delivered === true ||
      result.cost !== undefined ||
      result.tokens !== undefined;
    if (!paid) {
      save();
      return;
    }
    const resolved =
      result.costKnown === true
        ? {
            cost: result.cost,
            costEstimated: result.costEstimated === true,
            costKnown: true,
          }
        : resolveCost(conductor.model, result.cost, result.tokens);
    state.steps.push({
      stepId: "conductor",
      agent: conductor.agent,
      model: conductor.model,
      sessionID: conductor.sessionID,
      status: result.status === "completed" ? "succeeded" : "failed",
      text: result.text ?? "",
      transcript: result.text ?? "",
      error: result.status === "completed" ? undefined : (result.error ?? "conductor turn failed"),
      tokens: result.tokens,
      cost: resolved.cost,
      costEstimated: resolved.costEstimated,
      costKnown: resolved.costKnown,
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      permissionDecisions: [],
    });
    save();
  };

  // A finished checkpoint is not re-run.
  if (
    options.resume &&
    (conductor.phase === "done" || conductor.phase === "failed") &&
    options.answer === undefined
  ) {
    return { runDir, state };
  }

  // Waiting without an answer: print the checkpoint, touch no session.
  if (options.resume && conductor.phase === "waiting" && options.answer === undefined) {
    state.status = "waiting";
    return { runDir, state };
  }

  // A resume first reconciles the checkpoint with the world: session outcomes,
  // board orphans and the conductor session itself. It may stop the run.
  if (options.resume) {
    const resumed = await resumeConductor(state, {
      runDir,
      runtime: options.runtime,
      board: options.board,
      signal: options.signal,
      log,
    });
    if (!resumed.continue) return { runDir, state };
  }

  if (!conductor.sessionID) {
    if (options.resume) {
      // A waiting checkpoint survives a lost session: the human still owns the
      // question, and a later resume can retry once the service is back. No new
      // session is created silently.
      return finish(
        "failed",
        conductor.waiting
          ? "conductor session is gone: the checkpoint has no session id; cannot deliver the answer"
          : "conductor session is missing from the checkpoint; cannot resume",
        conductor.waiting ? "waiting" : "failed",
      );
    }
    const session = await options.runtime.createSession({
      title: `[deus-v2] ${options.runId} · conductor`,
      agent: conductor.agent,
      model: conductor.model,
      directory: state.workDir,
      permissions: [...CONDUCTOR_SESSION_PERMISSIONS],
      signal: options.signal,
    });
    conductor.sessionID = session.id;
    log(`conductor session: ${session.id}`);
    save();
  }

  state.status = "running";
  state.error = undefined;

  // Baseline once on the untouched worktree, before the first child session.
  if (options.baseline !== false && checks.length > 0 && !state.baseline) {
    if (options.resume) {
      state.baseline = {
        status: "skipped",
        checks: [],
        durationMs: 0,
        warnings: ["baseline is unavailable for this checkpoint; checks are strict"],
      };
    } else {
      const baseline = await runGate(checks, state.workDir, {
        timeoutMs: options.timeoutMs,
        stopOnFirstFailure: false,
        signal: options.signal,
      });
      if (baseline.aborted || options.signal?.aborted) {
        return finish("interrupted", "run interrupted");
      }
      state.baseline = baseline;
    }
    save();
  }

  let pending: { text: string; id?: string } | undefined;
  let answerWaitingId: string | undefined;
  // A shell-ask answer is handled after the lock and the turn context exist:
  // it replies to the server once and then settles the suspended turn.
  let shellAsk:
    | { waiting: ConductWaiting; hash: string; decision: "once" | "reject"; repeat: boolean }
    | undefined;
  if (options.resume) {
    if (conductor.waiting && options.answer !== undefined) {
      const waiting = conductor.waiting;
      if (waiting.reason === "shell-ask") {
        const hash = hashAnswer(options.answer);
        if (waiting.answerHash !== undefined && waiting.answerHash !== hash) {
          return finish(
            "failed",
            `another answer was already delivered for ${waiting.id}`,
            "waiting",
          );
        }
        shellAsk = {
          waiting,
          hash,
          decision: shellAskDecision(options.answer),
          repeat: waiting.answerHash !== undefined,
        };
      } else if (waiting.reason === "spec-approval") {
        const hash = hashAnswer(options.answer);
        if (waiting.answerHash !== undefined && waiting.answerHash !== hash) {
          return finish(
            "failed",
            `another answer was already delivered for ${waiting.id}`,
            "waiting",
          );
        }
        const decision = specApprovalDecision(options.answer);
        if (decision === undefined) {
          // Nothing changes: the waiting stays answerable with the two options.
          return finish(
            "failed",
            `unknown answer for ${waiting.id}: options принять | отклонить`,
            "waiting",
          );
        }
        // A repeat of the same answer re-applies the same idempotent persistence
        // (snapshot write or restore); its audit events were already written.
        const repeat = waiting.answerHash !== undefined;
        const hashBefore = conductor.contractHashes?.spec ?? waiting.hashBefore ?? "absent";
        if (decision === "accept") {
          // The human accepts the file as it is now, even if they edited it by
          // hand while waiting: one read gives both the hash and the snapshot.
          const hashAfter = stageContractFile(state.workDir, runDir, "SPEC.md");
          conductor.contractHashes ??= {};
          conductor.contractHashes.spec = hashAfter;
          if (!repeat) {
            const answered = recordConductEvent(conductor, {
              turn: conductor.turns,
              kind: "spec-approval-answer",
              detail: `SPEC.md: принять (${hashBefore} → ${hashAfter})`,
              decision: "allow",
              hashBefore,
              hashAfter,
              autonomy: conductor.autonomy,
            });
            appendConductJournal(runDir, answered);
            const accepted = recordConductEvent(conductor, {
              turn: conductor.turns,
              kind: "contract-edited",
              detail: "SPEC.md (approval: human)",
              hashBefore,
              hashAfter,
              autonomy: conductor.autonomy,
            });
            appendConductJournal(runDir, accepted);
          }
        } else {
          // The snapshot is the only source of the rollback. Without one, deleting
          // the file is right only when the accepted version was absent: anything
          // else would destroy the contract, so it is refused (fail-closed).
          if (
            hashBefore !== "absent" &&
            !fs.existsSync(contractSnapshotPath(runDir, "SPEC.md")) &&
            fs.existsSync(path.join(state.workDir, "SPEC.md"))
          ) {
            return finish(
              "failed",
              `cannot roll back ${waiting.id}: no contract snapshot for SPEC.md`,
              "waiting",
            );
          }
          restoreContractSnapshot(runDir, state.workDir, "SPEC.md");
          if (!repeat) {
            const answered = recordConductEvent(conductor, {
              turn: conductor.turns,
              kind: "spec-approval-answer",
              detail: "SPEC.md: отклонить; файл восстановлен из снимка",
              decision: "reject",
              hashBefore: waiting.hashBefore,
              hashAfter: waiting.hashAfter,
              autonomy: conductor.autonomy,
            });
            appendConductJournal(runDir, answered);
            const rejected = recordConductEvent(conductor, {
              turn: conductor.turns,
              kind: "contract-edit-rejected",
              detail: "SPEC.md (approval: rejected)",
              hashBefore: waiting.hashBefore,
              hashAfter: waiting.hashAfter,
              autonomy: conductor.autonomy,
            });
            appendConductJournal(runDir, rejected);
          }
        }
        waiting.answer = options.answer;
        waiting.answerHash = hash;
        waiting.deliveredAt = new Date().toISOString();
        conductor.waiting = undefined;
        setPhase(conductor, "active", `spec-approval answered: ${waiting.id}`, runDir);
        pending = { text: CONDUCT_CONTINUE_PROMPT };
        save();
      } else {
        const hash = hashAnswer(options.answer);
        if (waiting.answerHash !== undefined) {
          if (waiting.answerHash !== hash) {
            return finish(
              "failed",
              `another answer was already delivered for ${waiting.id}`,
              "waiting",
            );
          }
          // Idempotent repeat: the answer is already delivered, do not send it again.
          if (waiting.origin === "runner") {
            conductor.contractHashes = stageContractSnapshot(state.workDir, runDir);
          }
          conductor.waiting = undefined;
          setPhase(conductor, "active", "answer already delivered", runDir);
          pending = { text: CONDUCT_CONTINUE_PROMPT };
        } else if (waiting.origin === "runner") {
          // A runner waiting is a contract question: the human owns the
          // contract. The answer is journaled and the hashes are re-based to the
          // current files; the text is never delivered to the conductor.
          waiting.answer = options.answer;
          waiting.answerHash = hash;
          waiting.deliveredAt = new Date().toISOString();
          conductor.contractHashes = stageContractSnapshot(state.workDir, runDir);
          conductor.waiting = undefined;
          const event = recordConductEvent(conductor, {
            turn: conductor.turns,
            kind: "contract-answer",
            detail: `human answer: ${options.answer}`,
          });
          appendConductJournal(runDir, event);
          setPhase(conductor, "active", `contract re-based after ${waiting.id}`, runDir);
          save();
          pending = { text: CONDUCT_CONTINUE_PROMPT };
        } else {
          answerWaitingId = waiting.id;
          pending = {
            text: options.answer,
            id: serviceMessageId(`conduct-answer-${state.runId}-${waiting.id}`),
          };
        }
      }
    } else {
      pending = { text: CONDUCT_CONTINUE_PROMPT };
    }
  } else {
    pending = {
      text: conductorInitialPrompt({
        task: state.task,
        workDir: state.workDir,
        autonomy: conductor.autonomy,
      }),
    };
  }

  let toolCalls = 0;
  // Runtime-only observation of the current turn (never checkpointed): was a
  // change child non-terminal (starting|running|idle|gating) at any moment of
  // this turn or at its end? Reset at the start of every turn. A non-terminal
  // change child, including an idle one left after a finished turn, blocks the
  // boundary attribution until it is accepted or cancelled (fail-closed).
  let changeChildDuringTurn = false;
  const noteChangeChildInTurn = (): void => {
    if (changeChildDuringTurn) return;
    if (
      conductor.children.some(
        (child) => child.mode === "change" && !isTerminalChildStatus(child.status),
      )
    ) {
      changeChildDuringTurn = true;
    }
  };
  const hooks: ConductorTurnHooks = {
    noteToolCall: () => {
      toolCalls++;
    },
  };

  const lock = createConductLock();
  let currentTurn:
    | { number: number; hooks: ConductorTurnHooks; signal: AbortSignal; deadlineAt: number }
    | undefined;

  /**
   * Stops on the first contract mismatch; undefined means the contract holds.
   * The waiting snapshot is answered by the CLI, never by the conductor.
   */
  const contractStop = async (): Promise<ConductorResult | undefined> => {
    let change: ContractChange | undefined;
    try {
      assertContractsUnchanged(state.workDir, state);
    } catch (error) {
      if (!(error instanceof ContractChangedError)) throw error;
      change = error.change;
    }
    if (change === undefined) return undefined;
    await lock(() => suspendConductRun(state, runDir, change));
    return { runDir, state };
  };

  /**
   * Boundary attribution of a completed conductor turn: a direct edit of the
   * contract by the conductor is not an external change any more. PLAN.md is
   * accepted at every autonomy; SPEC.md is accepted at balanced/auto and goes
   * to a human approval at strict (its hash is not moved). A change child that
   * was non-terminal at any moment of the turn (or still is) blocks the
   * attribution: the existing contract guard asks the human instead. An open
   * waiting is never overwritten: the next loop boundary re-checks the hashes.
   */
  const attributeContractEdits = async (): Promise<ConductorResult | undefined> =>
    lock((): ConductorResult | undefined => {
      noteChangeChildInTurn();
      if (conductor.waiting !== undefined) return undefined;
      const acceptedSpec = conductor.contractHashes?.spec;
      const acceptedPlan = conductor.contractHashes?.plan;
      const current = hashContract(state.workDir);
      const specChanged = acceptedSpec !== undefined && acceptedSpec !== current.spec;
      const planChanged = acceptedPlan !== undefined && acceptedPlan !== current.plan;
      if (!specChanged && !planChanged) return undefined;
      if (changeChildDuringTurn) return undefined;

      let dirty = false;
      if (planChanged && acceptedPlan !== undefined) {
        // The hash is exactly the hash of the staged bytes: one read.
        const hashAfter = stageContractFile(state.workDir, runDir, "PLAN.md");
        conductor.contractHashes ??= {};
        conductor.contractHashes.plan = hashAfter;
        const event = recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "contract-edited",
          detail: "PLAN.md (approval: direct)",
          hashBefore: acceptedPlan,
          hashAfter,
          autonomy: conductor.autonomy,
        });
        appendConductJournal(runDir, event);
        dirty = true;
      }
      if (specChanged && acceptedSpec !== undefined) {
        if (conductor.autonomy === "strict") {
          // The hash stays: the human owns this SPEC until they answer.
          conductor.waitingSeq += 1;
          conductor.waiting = {
            id: `wait-${conductor.waitingSeq}`,
            question:
              `SPEC.md изменён дирижёром: принять? (${acceptedSpec} → ${current.spec}). ` +
              "Внимание: «отклонить» откатит файл к последней принятой версии.",
            klass: 1,
            options: ["принять", "отклонить"],
            origin: "runner",
            reason: "spec-approval",
            file: "SPEC.md",
            hashBefore: acceptedSpec,
            hashAfter: current.spec,
            requestedAt: new Date().toISOString(),
          };
          const event = recordConductEvent(conductor, {
            turn: conductor.turns,
            kind: "spec-edit-pending",
            detail: "SPEC.md (approval: pending)",
            hashBefore: acceptedSpec,
            hashAfter: current.spec,
            autonomy: conductor.autonomy,
          });
          appendConductJournal(runDir, event);
          setPhase(conductor, "waiting", "spec-approval: SPEC.md", runDir);
          state.status = "waiting";
          state.error = undefined;
          save();
          return { runDir, state };
        }
        const hashAfter = stageContractFile(state.workDir, runDir, "SPEC.md");
        conductor.contractHashes ??= {};
        conductor.contractHashes.spec = hashAfter;
        const event = recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "contract-edited",
          detail: "SPEC.md (approval: direct)",
          hashBefore: acceptedSpec,
          hashAfter,
          autonomy: conductor.autonomy,
        });
        appendConductJournal(runDir, event);
        dirty = true;
      }
      if (dirty) save();
      return undefined;
    });

  /**
   * Persists one answered conductor permission: the bounded id list (restored
   * on resume so a request is never answered twice) and its audit event. An
   * allow is persisted silently; a deny and an auto-rejected ask are journaled.
   */
  const persistConductorPermission = async (
    answer: ConductorPermissionAnswer,
    turn: number,
  ): Promise<void> => {
    await lock(() => {
      const ids = conductor.handledConductorPermissionIds ?? [];
      if (!ids.includes(answer.requestID)) ids.push(answer.requestID);
      conductor.handledConductorPermissionIds = ids.slice(-HANDLED_PERMISSION_IDS_MAX);
      const subject = `${answer.action} ${answer.resources.join(" ")}`.trim();
      if (answer.decision === "deny") {
        const event = recordConductEvent(conductor, {
          turn,
          kind: "shell-denied",
          detail: `${subject}: ${answer.reason}`,
          decision: "reject",
          autonomy: conductor.autonomy,
        });
        appendConductJournal(runDir, event);
      } else if (answer.decision === "ask") {
        const event = recordConductEvent(conductor, {
          turn,
          kind: "shell-ask-denied",
          detail:
            `${subject}: ${answer.reason}; ` +
            "используй allow-лист read-only git или делегируй работу ребёнку",
          decision: "reject",
          autonomy: conductor.autonomy,
        });
        appendConductJournal(runDir, event);
      }
      save();
    });
  };

  /**
   * The conductor turn's permission gate: the local three-way decision plus
   * the run's autonomy. An ask stops the turn for a human in strict/balanced
   * and is rejected at once in auto; it is never auto-allowed.
   */
  const conductorGate = (turn: number): ConductorPermissionGate => ({
    decide: (request) => decideConductorPermission(request, state.workDir),
    handled: new Set(conductor.handledConductorPermissionIds ?? []),
    askPolicy: conductor.autonomy === "auto" ? "reject" : "stop",
    onAnswered: (answer) => persistConductorPermission(answer, turn),
  });

  /**
   * Records the step of a suspended conductor turn that will not be observed to
   * its end (answered, expired, timed out): its cost comes from the admission
   * baseline and the session, and stays unknown instead of a silent zero.
   * Called under the lock, in the same persistence that clears pendingTurn.
   */
  const pushSuspendedTurnStep = (
    turn: { cost?: number; tokens?: TokenUsage; costKnown: boolean; costEstimated: boolean },
    outcome: { status: "succeeded" | "failed"; text: string; error?: string },
  ): void => {
    if (conductor.sessionID === undefined) return;
    const endedAt = new Date().toISOString();
    const startedMs = Date.parse(state.updatedAt);
    state.steps.push({
      stepId: "conductor",
      agent: conductor.agent,
      model: conductor.model,
      sessionID: conductor.sessionID,
      status: outcome.status,
      text: outcome.text,
      transcript: outcome.text,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      ...(turn.tokens === undefined ? {} : { tokens: turn.tokens }),
      ...(turn.costKnown && turn.cost !== undefined ? { cost: turn.cost } : {}),
      costEstimated: turn.costKnown ? turn.costEstimated : false,
      costKnown: turn.costKnown,
      startedAt: state.updatedAt,
      endedAt,
      durationMs: Number.isFinite(startedMs) ? Math.max(0, Date.parse(endedAt) - startedMs) : 0,
      permissionDecisions: [],
    });
  };

  /**
   * The permission request no longer exists (answered elsewhere or its session
   * is gone): never reply again. The suspended turn is priced from its baseline
   * or recorded as unknown, and waiting + pendingTurn are cleared together with
   * the step in ONE persistence, so a crash cannot double-account it.
   */
  const expireShellAsk = async (waiting: ConductWaiting): Promise<ConductorResult | undefined> => {
    const pendingTurn = conductor.pendingTurn;
    let priced: {
      cost?: number;
      tokens?: TokenUsage;
      costKnown: boolean;
      costEstimated: boolean;
    } = { costKnown: false, costEstimated: false };
    if (pendingTurn?.baseline !== undefined && conductor.sessionID !== undefined) {
      try {
        const info = await options.runtime.sessionInfo(conductor.sessionID, {
          signal: options.signal,
          deadlineAt: Date.now() + options.timeoutMs,
        });
        if (info !== undefined) {
          priced = turnCost(
            { cost: info.cost, tokens: info.tokens },
            pendingTurn.baseline,
            conductor.model,
          );
        }
      } catch {
        // The step is still recorded: unknown cost, never zero.
      }
    }
    const requestID = waiting.requestId ?? "unknown";
    await lock(() => {
      if (pendingTurn !== undefined) {
        pushSuspendedTurnStep(priced, {
          status: "failed",
          text: `shell-ask expired: команда не выполнена (request ${requestID})`,
          error: `permission request ${requestID} is gone: the command was not run`,
        });
      }
      const event = recordConductEvent(conductor, {
        turn: conductor.turns,
        kind: "shell-ask-expired",
        detail: `${waiting.command ?? ""} (request ${requestID}): the request is gone`,
        autonomy: conductor.autonomy,
      });
      appendConductJournal(runDir, event);
      conductor.waiting = undefined;
      conductor.pendingTurn = undefined;
      setPhase(conductor, "active", "shell-ask expired; команда не выполнена", runDir);
      state.status = "running";
      state.error = undefined;
      save();
    });
    pending = {
      text: `${CONDUCT_CONTINUE_PROMPT}. Пометка: shell-команда не выполнена (permission-запрос ${requestID} исчез).`,
    };
    return undefined;
  };

  /**
   * Waits for the turn suspended by a shell-ask under a FRESH turn context: a
   * new signal from the run signal, the same turn number and a new deadline.
   * A new ask opens a new waiting with the SAME pendingTurn (the turn is not
   * counted twice); a finished turn records its step and clears pendingTurn in
   * one persistence.
   */
  const settlePendingTurn = async (
    pendingTurn: PendingConductorTurn,
  ): Promise<ConductorResult | undefined> => {
    const sessionID = conductor.sessionID;
    if (sessionID === undefined) {
      return finish("failed", "conductor session is missing from the checkpoint", "waiting");
    }
    const turnController = new AbortController();
    const abortTurn = (): void => turnController.abort();
    if (options.signal?.aborted) abortTurn();
    else options.signal?.addEventListener("abort", abortTurn, { once: true });
    const deadlineAt = Date.now() + options.timeoutMs;
    currentTurn = {
      number: conductor.turns,
      hooks,
      signal: turnController.signal,
      deadlineAt,
    };
    let waited: WaitTurnResult;
    try {
      waited = await options.runtime.waitTurn({
        sessionID,
        promptId: pendingTurn.promptId,
        ...(pendingTurn.baseline === undefined ? {} : { baseline: pendingTurn.baseline }),
        model: conductor.model,
        deadlineAt,
        signal: turnController.signal,
        gate: conductorGate(conductor.turns),
      });
    } finally {
      turnController.abort();
      options.signal?.removeEventListener("abort", abortTurn);
      currentTurn = undefined;
    }

    if (waited.status === "permission-ask" && waited.permission !== undefined) {
      const request = waited.permission;
      const command = request.resources.join(" ") || request.action;
      await lock(() => {
        conductor.waitingSeq += 1;
        conductor.waiting = {
          id: `wait-${conductor.waitingSeq}`,
          question:
            `Shell-команда ждёт разрешения: ${command} (request ${request.requestID}). ` +
            'Ответь --answer "разрешить" или "отклонить".',
          klass: 2,
          options: ["разрешить", "отклонить"],
          origin: "runner",
          reason: "shell-ask",
          requestId: request.requestID,
          command,
          requestedAt: new Date().toISOString(),
        };
        // pendingTurn stays: this is the same suspended turn, already counted.
        setPhase(conductor, "waiting", `shell-ask: ${command}`, runDir);
        state.status = "waiting";
        state.error = undefined;
        save();
      });
      return { runDir, state };
    }

    if (waited.status === "timeout") {
      // The old turn must not stay alive and pour its late cost into the next
      // baseline: interrupt it first, then record the step as unknown, never zero.
      await options.runtime.interruptSession(sessionID).catch(() => undefined);
    }

    const priced = {
      cost: waited.cost,
      tokens: waited.tokens,
      costKnown: waited.costKnown,
      costEstimated: waited.costEstimated,
    };
    const succeeded = waited.status === "idle";
    await lock(() => {
      pushSuspendedTurnStep(priced, {
        status: succeeded ? "succeeded" : "failed",
        text: waited.text ?? "",
        ...(succeeded
          ? {}
          : {
              error:
                waited.error ??
                (waited.status === "timeout"
                  ? "the deadline passed; the turn was interrupted"
                  : "conductor turn failed"),
            }),
      });
      conductor.pendingTurn = undefined;
      save();
    });

    if (waited.status === "timeout") {
      pending = { text: CONDUCT_CONTINUE_PROMPT };
      return undefined;
    }
    if (waited.status === "aborted") {
      if (options.signal?.aborted) return finish("interrupted", "run interrupted");
      pending = { text: CONDUCT_CONTINUE_PROMPT };
      return undefined;
    }
    if (!succeeded) {
      const stopped = await contractStop();
      if (stopped !== undefined) return stopped;
      return finish("failed", waited.error ?? "conductor turn failed", "failed");
    }
    pending = { text: CONDUCT_CONTINUE_PROMPT };
    return undefined;
  };

  /**
   * The human's answer to a shell-ask. The runner replies once (once/reject),
   * persists the answer, and then settles the suspended turn. A request that
   * disappeared is expired; a timeout or 5xx keeps the waiting for a safe retry.
   */
  const answerShellAsk = async (input: {
    waiting: ConductWaiting;
    hash: string;
    decision: "once" | "reject";
    repeat: boolean;
  }): Promise<ConductorResult | undefined> => {
    const { waiting } = input;
    const sessionID = conductor.sessionID;
    if (sessionID === undefined) {
      return finish("failed", "conductor session is missing from the checkpoint", "waiting");
    }
    const requestID = waiting.requestId;
    if (requestID === undefined) {
      return finish("failed", `waiting ${waiting.id} has no permission request id`, "waiting");
    }
    const handled = conductor.handledConductorPermissionIds ?? [];
    const alreadyAnswered = input.repeat || handled.includes(requestID);
    if (!alreadyAnswered) {
      const deadlineAt = Date.now() + options.timeoutMs;
      let pendingRequests: ConductorPermissionRequest[];
      try {
        pendingRequests = await options.runtime.pendingPermissions(sessionID, {
          signal: options.signal,
          deadlineAt,
        });
      } catch (error) {
        if (options.signal?.aborted) return finish("interrupted", "run interrupted");
        if (isPermissionGoneError(error)) {
          return expireShellAsk(waiting);
        }
        // Not proof that the request is gone: keep the waiting, retry safely.
        return finish(
          "failed",
          `cannot read pending permissions: ${conductErrorText(error)}`,
          "waiting",
        );
      }
      if (!pendingRequests.some((request) => request.requestID === requestID)) {
        return expireShellAsk(waiting);
      }
      try {
        await options.runtime.replyPermission(
          {
            sessionID,
            requestID,
            decision: input.decision,
            ...(input.decision === "reject"
              ? {
                  message:
                    "человек отклонил shell-команду; используй allow-лист read-only git или делегируй работу ребёнку",
                }
              : {}),
          },
          { signal: options.signal, deadlineAt },
        );
      } catch (error) {
        if (options.signal?.aborted) return finish("interrupted", "run interrupted");
        if (isPermissionGoneError(error)) {
          // Answered in another UI: do not reply a second time.
          return expireShellAsk(waiting);
        }
        return finish(
          "failed",
          `cannot answer permission ${requestID}: ${conductErrorText(error)}`,
          "waiting",
        );
      }
    }

    await lock(() => {
      const ids = conductor.handledConductorPermissionIds ?? [];
      if (!ids.includes(requestID)) ids.push(requestID);
      conductor.handledConductorPermissionIds = ids.slice(-HANDLED_PERMISSION_IDS_MAX);
      waiting.answer = options.answer;
      waiting.answerHash = input.hash;
      waiting.deliveredAt = new Date().toISOString();
      if (!alreadyAnswered) {
        const event = recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "shell-answer",
          detail: `${waiting.command ?? ""} (request ${requestID}): ${
            input.decision === "once" ? "allow" : "reject"
          }`,
          decision: input.decision === "once" ? "allow" : "reject",
          autonomy: conductor.autonomy,
        });
        appendConductJournal(runDir, event);
      }
      conductor.waiting = undefined;
      setPhase(conductor, "active", `shell-ask answered: ${requestID}`, runDir);
      state.status = "running";
      state.error = undefined;
      save();
    });

    const pendingTurn = conductor.pendingTurn;
    if (pendingTurn === undefined) {
      pending = { text: CONDUCT_CONTINUE_PROMPT };
      return undefined;
    }
    return settlePendingTurn(pendingTurn);
  };

  const deps: ConductDeps = {
    conductorSessionID: () => conductor.sessionID,
    withLock: lock,
    turnSignal: () => currentTurn?.signal,
    turnDeadlineAt: () => currentTurn?.deadlineAt,
    noteToolCall: () => currentTurn?.hooks.noteToolCall(),
    recordEvent: (event) => {
      const full = recordConductEvent(conductor, {
        turn: currentTurn?.number ?? conductor.turns,
        ...event,
      });
      appendConductJournal(runDir, full);
    },
    checkpoint: save,
    toolState: () => ({
      waiting: conductor.phase === "waiting",
      children: conductor.children,
      agents: options.agents ?? [],
      workspaceFor: (agent) => options.workspaceFor?.(agent),
      workDir: state.workDir,
      turns: conductor.turns,
      maxTurns: CONDUCT_MAX_TURNS,
      maxActiveChildren: CONDUCT_MAX_ACTIVE_CHILDREN,
      maxChildrenTotal: CONDUCT_MAX_CHILDREN_TOTAL,
      maxCost: options.maxCost,
      spentCost: totalCost(state),
      costKnown: isRunCostKnown(state),
    }),
    execute: (call) => conductOperation(call),
  };

  const actor = conductor.agent;

  /** The run's team on the board, created once and then read from the state. */
  const ensureConductTeam = (): string => {
    if (conductor.teamId !== undefined) return conductor.teamId;
    const board = options.board;
    if (board === undefined) {
      throw new ConductRefusal("spawn: the board is not available in this run");
    }
    const name = `conduct-${options.runId}`;
    const existing = board.getTeamByName(name);
    const teamId =
      existing?.teamId ??
      board.createTeam({ name, goal: state.task, leadAgent: actor }).teamId;
    conductor.teamId = teamId;
    return teamId;
  };

  const findAgentRef = (id: string): AgentRef | undefined =>
    (options.agents ?? []).find((agent) => agent.id.toLowerCase() === id.toLowerCase());

  /**
   * `spawn`: one child card and one child session. The intent is persisted
   * under the lock before any side effect; the long part runs outside it; the
   * result is committed only when the child's generation did not move.
   */
  const spawnChild = async (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "spawn") throw new Error("spawnChild expects a spawn call");
    const input = call.input;
    const board = options.board;
    if (board === undefined) {
      return {
        text: "spawn: the board is not available in this run",
        isError: true,
        status: "refused",
      };
    }

    // Phase 1: check-then-act under the lock. The wrapper validated already,
    // but between that check and this one another call may have taken the
    // change-child slot, so the guard is repeated here, atomically with the
    // intent.
    let intent: {
      childId: string;
      taskId: string;
      agent: string;
      model: string;
      generation: number;
    };
    try {
      intent = await lock(() => {
        checkConductCall(input, deps.toolState());
        const agent = findAgentRef(input.agent);
        if (agent === undefined) throw new ConductRefusal(`unknown agent "${input.agent}"`);
        const model = input.model ?? agent.model;
        if (model === undefined) {
          throw new ConductRefusal(
            `agent "${agent.id}" has no model; pass "model" explicitly`,
          );
        }
        const teamId = ensureConductTeam();
        const task = board.createTask({
          teamId,
          title: input.title,
          goal: input.goal,
          ...(input.doneWhen === undefined ? {} : { doneWhen: input.doneWhen }),
          assignee: agent.id,
          model,
          flow: "session",
          actor,
        });
        const child: ConductChild = {
          id: `child-${conductor.childrenSeq + 1}`,
          boardTaskId: task.boardTaskId,
          agent: agent.id,
          model,
          mode: input.mode,
          status: "starting",
          generation: 0,
          attempts: 1,
        };
        conductor.childrenSeq += 1;
        conductor.children.push(child);
        save(); // the intent exists before the board moves
        return {
          childId: child.id,
          taskId: task.boardTaskId,
          agent: agent.id,
          model,
          generation: child.generation,
        };
      });
    } catch (error) {
      if (error instanceof ConductRefusal) {
        return { text: error.message, isError: true, status: "refused" };
      }
      throw error;
    }

    const childOf = (): ConductChild | undefined =>
      conductor.children.find((child) => child.id === intent.childId);

    // Phase 2: the board and the session, outside the lock.
    let claim: { claimToken: string } | undefined;
    let sessionID: string | undefined;
    try {
      const claimed = board.claim(intent.taskId, actor);
      if (claimed === null) {
        throw new Error(`board task ${intent.taskId} is already claimed`);
      }
      claim = claimed;
      const claimToken = claimed.claimToken;
      board.start(intent.taskId, claimToken, `${options.runId}/${intent.childId}`);

      const directory = resolveSessionDirectory(
        state.workDir,
        options.workspaceFor?.(intent.agent),
        intent.agent,
      );
      const session = await options.runtime.createSession({
        title: `[deus-v2] ${options.runId} · ${intent.childId}`,
        agent: intent.agent,
        model: intent.model,
        directory,
        permissions: childSessionPermissions(input.mode),
        signal: call.signal,
        deadlineAt: call.deadlineAt,
      });
      sessionID = session.id;

      const firstPromptId = serviceMessageId(
        `conduct-${options.runId}-${intent.childId}-1`,
      );
      let baseline: SessionBaseline | undefined;
      try {
        baseline = await options.runtime.sessionBaseline(sessionID, {
          signal: call.signal,
          deadlineAt: call.deadlineAt,
        });
      } catch {
        // Unreadable metadata stays unknown; it is never a zero baseline.
        baseline = undefined;
      }

      // Persist the session and its turn boundary before the prompt is sent:
      // a crash after delivery must not forget a live child (slot + cost).
      const prepared = await lock(() => {
        const child = childOf();
        if (child === undefined || child.generation !== intent.generation) return false;
        child.sessionID = sessionID;
        child.pendingPromptId = firstPromptId;
        child.turnBaseline = baseline;
        save();
        return true;
      });
      if (!prepared) {
        await options.runtime.interruptSession(sessionID).catch(() => undefined);
        return {
          text: `spawn: ${intent.childId} changed concurrently; the late session result was discarded`,
          isError: true,
          status: "error",
        };
      }

      const delivered = await options.runtime.followUp({
        sessionID,
        text: childDispatchPrompt(input, {
          runId: options.runId,
          childId: intent.childId,
          mode: input.mode,
          workDir: state.workDir,
        }),
        id: firstPromptId,
        wait: false,
        model: intent.model,
        signal: call.signal,
        deadlineAt: call.deadlineAt,
      });
      const deliveryUnknown = delivered.deliveryUnknown === true;
      if (delivered.status === "failed" && !deliveryUnknown) {
        throw new Error(delivered.error ?? "the first prompt was not delivered");
      }

      // Phase 3: commit only if the child did not change while starting.
      const committed = await lock(() => {
        const child = childOf();
        if (child === undefined || child.generation !== intent.generation) {
          recordConductEvent(conductor, {
            turn: conductor.turns,
            kind: "stale-result",
            tool: "spawn",
            detail: `${intent.childId} changed while it was starting`,
          });
          save();
          return false;
        }
        child.sessionID = sessionID;
        child.lastPromptId = delivered.promptId ?? firstPromptId;
        child.turnBaseline = baseline;
        child.pendingPromptId = undefined;
        // The card is claimed by this run: `result` needs the token to submit
        // and accept it later (Board.submit is strictly token-owned).
        child.claimToken = claimToken;
        child.status = "running";
        child.generation += 1;
        if (deliveryUnknown) {
          child.summary = "first prompt delivery unknown; do not resend blindly";
        }
        save();
        return true;
      });

      if (!committed) {
        await options.runtime.interruptSession(sessionID).catch(() => undefined);
        return {
          text: `spawn: ${intent.childId} changed concurrently; the late session result was discarded`,
          isError: true,
          status: "error",
        };
      }
      if (deliveryUnknown) {
        return {
          text:
            `spawned ${intent.childId} (${intent.agent}) but the first prompt delivery is unknown; ` +
            "check it with wait/observe instead of resending",
          isError: true,
          status: "error",
        };
      }
      return {
        text: `spawned ${intent.childId} (${intent.agent}, ${input.mode}) on task ${intent.taskId}; session ${sessionID}`,
        status: "ok",
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await lock(() => {
        const child = childOf();
        if (child !== undefined && child.generation === intent.generation) {
          child.status = "failed";
          child.generation += 1;
          if (sessionID !== undefined) child.sessionID = sessionID;
          child.pendingPromptId = undefined;
          child.turnBaseline = undefined;
          child.summary = clipConductText(reason, CONDUCT_CHILD_SUMMARY_MAX_CHARS);
        }
        const note = clipConductText(`spawn failed: ${reason}`, 500);
        try {
          board.block(intent.taskId, actor, note, claim?.claimToken);
        } catch {
          try {
            board.block(intent.taskId, actor, note);
          } catch {
            recordConductEvent(conductor, {
              turn: conductor.turns,
              kind: "error",
              tool: "spawn",
              detail: `cannot block ${intent.taskId}: ${reason}`,
            });
          }
        }
        save();
      });
      if (sessionID !== undefined) {
        await options.runtime.interruptSession(sessionID).catch(() => undefined);
      }
      return { text: `spawn failed: ${reason}`, isError: true, status: "error" };
    }
  };

  const findChildOf = (id: string): ConductChild | undefined =>
    conductor.children.find((child) => child.id === id);

  /** Board note of an operation; a board problem is journaled, never masks the result. */
  const noteOnBoard = (tool: ConductToolName, taskId: string, text: string): void => {
    const board = options.board;
    if (board?.addMessage === undefined) return;
    try {
      board.addMessage(taskId, actor, clipConductText(text, 500));
    } catch (error) {
      recordConductEvent(conductor, {
        turn: conductor.turns,
        kind: "error",
        tool,
        detail: `board note failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  /**
   * `send`: queue a message into the live session of an idle child, or revive
   * a failed child once as a rework (second attempt). The slot guard and the
   * transition to running are committed under the lock; delivery runs outside
   * it, and its result is committed only for the same generation. An explicit
   * delivery error returns the child to where it was and does not spend a
   * revive; an unknown delivery stays running with a warning, never a blind
   * resend.
   */
  const sendChild = async (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "send") throw new Error("sendChild expects a send call");
    const input = call.input;
    const board = options.board;
    if (board === undefined) {
      return {
        text: "send: the board is not available in this run",
        isError: true,
        status: "refused",
      };
    }

    let intent: {
      childId: string;
      boardTaskId: string;
      sessionID: string;
      model?: string;
      generation: number;
      /** The send revived a failed child: it is the second and last attempt. */
      revived: boolean;
      priorStatus: ConductChildStatus;
      priorAttempts: number;
    };
    try {
      intent = await lock(() => {
        // Repeated atomically with the transition: the wrapper's check may be
        // stale by the time this call gets the lock.
        checkConductCall(input, deps.toolState());
        const child = findChildOf(input.child);
        if (child === undefined) throw new ConductRefusal(`unknown child "${input.child}"`);
        if (child.sessionID === undefined) {
          throw new ConductRefusal(`send: child ${child.id} has no session`);
        }
        const revived = child.status === "failed";
        const priorAttempts = childAttempts(child);
        if (revived) child.attempts = priorAttempts + 1;
        child.status = "running";
        child.generation += 1;
        save();
        return {
          childId: child.id,
          boardTaskId: child.boardTaskId,
          sessionID: child.sessionID,
          model: child.model,
          generation: child.generation,
          revived,
          priorStatus: revived ? "failed" : "idle",
          priorAttempts,
        };
      });
    } catch (error) {
      if (error instanceof ConductRefusal) {
        return { text: error.message, isError: true, status: "refused" };
      }
      throw error;
    }

    // Snapshot at prompt admission: the matching wait returns the delta from
    // it. A failed read stays unknown, never a zero baseline.
    let baseline: SessionBaseline | undefined;
    try {
      baseline = await options.runtime.sessionBaseline(intent.sessionID, {
        signal: call.signal,
        deadlineAt: call.deadlineAt,
      });
    } catch {
      baseline = undefined;
    }

    const sendPromptId = serviceMessageId(
      `conduct-${options.runId}-${intent.childId}-send-${intent.generation}`,
    );
    const prepared = await lock(() => {
      const child = findChildOf(intent.childId);
      if (
        child === undefined ||
        child.generation !== intent.generation ||
        child.status !== "running"
      ) {
        return false;
      }
      child.pendingPromptId = sendPromptId;
      child.turnBaseline = baseline;
      save();
      return true;
    });
    if (!prepared) {
      return {
        text: `send: ${intent.childId} changed before its message was sent; nothing was queued`,
        isError: true,
        status: "refused",
      };
    }

    const delivered = await options.runtime.followUp({
      sessionID: intent.sessionID,
      text: input.text,
      id: sendPromptId,
      wait: false,
      model: intent.model,
      signal: call.signal,
      deadlineAt: call.deadlineAt,
    });
    const deliveryUnknown = delivered.deliveryUnknown === true;

    if (delivered.status === "failed" && !deliveryUnknown) {
      const reason = delivered.error ?? "the message was not delivered";
      await lock(() => {
        const child = findChildOf(intent.childId);
        if (child !== undefined && child.generation === intent.generation) {
          // An explicit non-delivery started no turn: the child returns to
          // where it was and a revive does not spend its last attempt.
          child.status = intent.priorStatus;
          if (intent.revived) child.attempts = intent.priorAttempts;
          child.generation += 1;
          child.pendingPromptId = undefined;
          child.turnBaseline = undefined;
          child.summary = clipConductText(
            `send failed: ${reason}`,
            CONDUCT_CHILD_SUMMARY_MAX_CHARS,
          );
        }
        save();
      });
      noteOnBoard("send", intent.boardTaskId, `send failed: ${reason}`);
      return { text: `send failed: ${reason}`, isError: true, status: "error" };
    }

    await lock(() => {
      const child = findChildOf(intent.childId);
      if (child === undefined || child.generation !== intent.generation) {
        recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "stale-result",
          tool: "send",
          detail: `${intent.childId} changed while its message was being delivered`,
        });
        save();
        return;
      }
      child.pendingPromptId = undefined;
      if (deliveryUnknown) {
        // The message may or may not be queued. Without a boundary a wait
        // cannot attribute an answer, so the old boundary is dropped too.
        child.lastPromptId = undefined;
        child.turnBaseline = undefined;
        child.summary = "message delivery unknown; do not resend blindly";
      } else {
        child.lastPromptId = delivered.promptId ?? sendPromptId;
        child.turnBaseline = baseline;
        child.summary = undefined;
        if (intent.revived) {
          const event = recordConductEvent(conductor, {
            turn: conductor.turns,
            kind: "start",
            tool: "send",
            detail:
              `${intent.childId}: failed -> running (rework, attempt ` +
              `${childAttempts(child)}/${CHILD_MAX_ATTEMPTS})`,
          });
          appendConductJournal(runDir, event);
        }
      }
      save();
    });
    if (deliveryUnknown) {
      noteOnBoard(
        "send",
        intent.boardTaskId,
        "send: delivery unknown; do not resend blindly",
      );
      return {
        text:
          `sent to ${intent.childId} but the delivery is unknown; ` +
          "check it with wait/observe instead of resending",
        isError: true,
        status: "error",
      };
    }
    if (intent.revived) {
      noteOnBoard(
        "send",
        intent.boardTaskId,
        `rework: failed -> running (attempt ${intent.priorAttempts + 1}/${CHILD_MAX_ATTEMPTS})`,
      );
    }
    noteOnBoard("send", intent.boardTaskId, `send: ${input.text}`);
    return {
      text: `queued for ${intent.childId}${delivered.promptId === undefined ? "" : ` (${delivered.promptId})`}`,
      status: "ok",
    };
  };

  /** PLAN.md share of the observe snapshot; the wrapper caps the whole answer. */
  const OBSERVE_PLAN_TEXT_MAX = 10_000;

  /** `observe`: a read-only JSON slice; it never mutates the run or the board. */
  const observeRun = (call: ConductCall): ConductOutcome => {
    if (call.input.tool !== "observe") throw new Error("observeRun expects an observe call");
    const filter = call.input.child;
    if (filter !== undefined && findChildOf(filter) === undefined) {
      return { text: `observe: unknown child "${filter}"`, isError: true, status: "refused" };
    }
    const facts = deps.toolState();
    let plan: { text: string; truncated: boolean } | undefined;
    let planRefused = false;
    try {
      const target = resolvePlanTarget(state.workDir);
      if (target.exists) {
        plan = readTextPreview(target.file, OBSERVE_PLAN_TEXT_MAX * 4);
      }
    } catch {
      planRefused = true;
    }
    const snapshot = {
      run: options.runId,
      phase: conductor.phase,
      autonomy: conductor.autonomy,
      waiting:
        conductor.waiting === undefined
          ? undefined
          : {
              id: conductor.waiting.id,
              question: conductor.waiting.question,
              klass: conductor.waiting.klass,
              origin: conductor.waiting.origin,
              ...(conductor.waiting.reason === undefined
                ? {}
                : { reason: conductor.waiting.reason }),
            },
      children: conductor.children
        .filter((child) => filter === undefined || child.id === filter)
        .map((child) => ({
          id: child.id,
          status: child.status,
          agent: child.agent,
          mode: child.mode,
          board: child.boardTaskId,
          gate: child.gate?.status,
          ...(child.summary === undefined ? {} : { summary: child.summary }),
        })),
      budget: {
        maxCost: facts.maxCost,
        spent: facts.spentCost,
        costKnown: facts.costKnown,
      },
      plan: planRefused
        ? "(PLAN.md недоступен: путь вне рабочего каталога)"
        : plan === undefined
          ? "(PLAN.md отсутствует)"
          : clipConductText(
              plan.truncated ? `${plan.text}…` : plan.text,
              OBSERVE_PLAN_TEXT_MAX,
            ),
      spec: path.join(state.workDir, "SPEC.md"),
    };
    return { text: JSON.stringify(snapshot, null, 2), status: "ok" };
  };

  /**
   * `cancel`: interrupt the child session, then close its card. The mark takes
   * a generation so an in-flight gate result is stale; a failed interrupt
   * leaves the child as it was and says so instead of claiming a cancel.
   *
   * The transition table allows cancel from every live status and from the
   * terminal failed/lost: closing them frees the slot for a new spawn. A lost
   * session is already gone, so there is nothing to interrupt there.
   */
  const cancelChild = async (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "cancel") throw new Error("cancelChild expects a cancel call");
    const input = call.input;
    const board = options.board;
    if (board === undefined) {
      return {
        text: "cancel: the board is not available in this run",
        isError: true,
        status: "refused",
      };
    }
    if (call.signal?.aborted) {
      return {
        text: "cancel aborted; the child was not interrupted",
        isError: true,
        status: "error",
      };
    }

    let intent: {
      childId: string;
      boardTaskId: string;
      sessionID?: string;
      claimToken?: string;
      model?: string;
      turnBaseline?: { cost: number; tokens?: TokenUsage };
      wasRunning: boolean;
      status: ConductChildStatus;
      generation: number;
    };
    try {
      intent = await lock(() => {
        checkConductCall(input, deps.toolState());
        const child = findChildOf(input.child);
        if (child === undefined) throw new ConductRefusal(`unknown child "${input.child}"`);
        // A committed mark: any long result that captured the old generation
        // is discarded instead of landing after the cancel.
        child.summary = clipConductText(
          `cancelling: ${input.reason}`,
          CONDUCT_CHILD_SUMMARY_MAX_CHARS,
        );
        child.generation += 1;
        save();
        return {
          childId: child.id,
          boardTaskId: child.boardTaskId,
          sessionID: child.sessionID,
          claimToken: child.claimToken,
          model: child.model,
          turnBaseline: child.turnBaseline,
          wasRunning: child.status === "running",
          status: child.status,
          generation: child.generation,
        };
      });
    } catch (error) {
      if (error instanceof ConductRefusal) {
        return { text: error.message, isError: true, status: "refused" };
      }
      throw error;
    }

    // A cancelled turn still spent money. The session snapshot is taken before
    // the interrupt and folded into the run aggregate on commit, so --max-cost
    // sees a turn no `wait` will ever record (otherwise only wait accounted it).
    const turnStarted = Date.now();
    const turnStartedAt = new Date(turnStarted).toISOString();
    let cancelledTurn: {
      cost?: number;
      tokens?: TokenUsage;
      costKnown: boolean;
      costEstimated: boolean;
    } = { costKnown: false, costEstimated: false };
    if (intent.wasRunning && intent.sessionID !== undefined) {
      let after: SessionBaseline | undefined;
      try {
        after = await options.runtime.sessionBaseline(intent.sessionID, {
          signal: call.signal,
          deadlineAt: call.deadlineAt,
        });
      } catch {
        after = undefined;
      }
      if (intent.turnBaseline !== undefined && after !== undefined) {
        cancelledTurn = turnCost(after, intent.turnBaseline, intent.model);
      }
    }

    if (intent.sessionID !== undefined && intent.status !== "lost") {
      try {
        await options.runtime.interruptSession(intent.sessionID);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await lock(() => {
          const child = findChildOf(intent.childId);
          if (child !== undefined) {
            child.summary = clipConductText(
              `cancel failed: ${reason}`,
              CONDUCT_CHILD_SUMMARY_MAX_CHARS,
            );
            save();
          }
        });
        return {
          text: `cancel failed: ${reason}; the child was not cancelled`,
          isError: true,
          status: "error",
        };
      }
    }

    return lock(() => {
      const child = findChildOf(intent.childId);
      if (child === undefined) {
        return {
          text: `cancel: child ${intent.childId} disappeared`,
          isError: true,
          status: "error",
        };
      }
      if (!canTransitionChild(child.status, "cancelled")) {
        child.summary = clipConductText(
          `cancel skipped: child finished as ${child.status}`,
          CONDUCT_CHILD_SUMMARY_MAX_CHARS,
        );
        save();
        return {
          text: `cancel: ${child.id} already finished as ${child.status}`,
          isError: true,
          status: "refused",
        };
      }
      // The cancelled turn is recorded once, like a matching wait would: only
      // while the turn is still the child's own (a wait may have just consumed
      // it and cleared the baseline). A turn started/attributed concurrently
      // after the cancel began (generation moved, e.g. send revived/started the
      // child) is recorded fail-closed as unknown instead of dropped.
      const moved = child.generation !== intent.generation;
      if (child.status === "running" && child.sessionID !== undefined) {
        const turn =
          !moved && intent.wasRunning && intent.turnBaseline !== undefined
            ? cancelledTurn
            : { cost: undefined, tokens: undefined, costKnown: false, costEstimated: false };
        state.steps.push({
          stepId: child.id,
          agent: child.agent,
          model: child.model,
          sessionID: child.sessionID,
          status: "failed",
          text: "",
          transcript: "",
          error: `cancelled: ${input.reason}`,
          ...(turn.tokens === undefined ? {} : { tokens: turn.tokens }),
          ...(turn.cost === undefined ? {} : { cost: turn.cost }),
          costEstimated: turn.costEstimated,
          costKnown: turn.costKnown,
          startedAt: turnStartedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - turnStarted,
          permissionDecisions: [],
        });
        child.turnBaseline = undefined;
        child.pendingPromptId = undefined;
      }
      child.status = "cancelled";
      child.generation += 1;
      save(); // the session is interrupted: the child status is committed first

      let boardError: string | undefined;
      if (board.cancel === undefined) {
        boardError = "the board has no cancel operation";
      } else {
        try {
          board.cancel(intent.boardTaskId, actor, intent.claimToken);
        } catch (error) {
          boardError = error instanceof Error ? error.message : String(error);
        }
      }
      noteOnBoard("cancel", intent.boardTaskId, `cancelled: ${input.reason}`);
      save();
      if (boardError !== undefined) {
        return {
          text: `interrupted ${child.id} but the card was not cancelled: ${boardError}`,
          isError: true,
          status: "error",
        };
      }
      return { text: `cancelled ${child.id}: ${input.reason}`, status: "ok" };
    });
  };

  /**
   * `wait`: follow the current turn of a child to its end, answering its
   * permissions by policy. Waits are serialized per child: a second call
   * shares the first result instead of answering the same permission twice.
   */
  const childWaits = new Map<string, Promise<ConductOutcome>>();

  const waitChild = (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "wait") throw new Error("waitChild expects a wait call");
    const childId = call.input.child;
    const existing = childWaits.get(childId);
    if (existing !== undefined) return existing;
    const pending = waitOnce(call).finally(() => childWaits.delete(childId));
    childWaits.set(childId, pending);
    return pending;
  };

  const waitOnce = async (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "wait") throw new Error("waitOnce expects a wait call");
    const input = call.input;
    const started = Date.now();
    const startedAt = new Date(started).toISOString();

    const child = findChildOf(input.child);
    if (child === undefined) {
      return { text: `wait: unknown child "${input.child}"`, isError: true, status: "refused" };
    }
    if (conductor.phase === "waiting") {
      return {
        text: "wait: the run is waiting for a human answer",
        isError: true,
        status: "refused",
      };
    }
    const capBefore = checkConductCap(state, options.maxCost);
    if (capBefore !== undefined) {
      return { text: `wait: ${capBefore}`, isError: true, status: "refused" };
    }
    if (child.status !== "running") {
      return {
        text: `wait: child ${child.id} is ${child.status}; only a running child has a turn to wait for`,
        isError: true,
        status: "refused",
      };
    }
    const sessionID = child.sessionID;
    const promptId = child.lastPromptId ?? child.pendingPromptId;
    if (sessionID === undefined || promptId === undefined) {
      return {
        text: `wait: child ${child.id} has no turn boundary (lastPromptId); the answer cannot be attributed to a turn`,
        isError: true,
        status: "refused",
      };
    }

    const generation = child.generation;
    const baseline = child.turnBaseline;
    const deadlineAt = Math.min(
      call.deadlineAt ?? Number.POSITIVE_INFINITY,
      started + input.timeoutMs,
    );
    const handled = new Set(child.handledPermissionIds ?? []);

    // Persisted under the lock: a resume must not answer an already answered
    // request again (two waits of one child are serialized by childWaits).
    const persistAnswered = async (requestID: string): Promise<void> => {
      await lock(() => {
        const current = findChildOf(input.child);
        if (current === undefined) return;
        const ids = current.handledPermissionIds ?? [];
        if (!ids.includes(requestID)) ids.push(requestID);
        current.handledPermissionIds = ids.slice(-HANDLED_PERMISSION_IDS_MAX);
        save();
      });
    };

    const watched = await options.runtime.waitTurn({
      sessionID,
      promptId,
      baseline,
      model: child.model,
      deadlineAt,
      signal: call.signal,
      // Children inherit the run policy plus the contract deny at the end:
      // last match wins, so no policy file can re-allow a contract write.
      policy: childPermissionPolicy(options.policy ?? DEFAULT_POLICY, child.mode),
      handled,
      onAnswered: (decision) => persistAnswered(decision.requestID),
      log: (message) => log(`wait ${input.child}: ${message}`),
    });

    return lock((): ConductOutcome => {
      const current = findChildOf(input.child);
      if (current === undefined) {
        return {
          text: `wait: child ${input.child} disappeared`,
          isError: true,
          status: "error",
        };
      }
      if (current.generation !== generation) {
        recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "stale-result",
          tool: "wait",
          detail: `${input.child} changed while its turn was being waited for`,
        });
        save();
        return {
          text: `wait: ${input.child} changed while waiting (${current.status}); the turn result was discarded`,
          status: "ok",
        };
      }
      if (conductor.phase === "waiting") {
        return {
          text: "wait: the run is waiting for a human answer; the turn result stays for the next wait",
          isError: true,
          status: "refused",
        };
      }
      if (watched.status === "timeout" || watched.status === "aborted") {
        return {
          text:
            `wait: ${input.child} is still running after ${Date.now() - started}ms` +
            `${watched.progress ? " (output is growing)" : " (no new output)"}; ` +
            `permissions answered: ${watched.permissionsAnswered}`,
          status: "ok",
        };
      }

      // The turn is over: the child leaves running exactly once.
      const lost = watched.status === "failed" && watched.sessionLost === true;
      current.status = watched.status === "idle" ? "idle" : lost ? "lost" : "failed";
      current.generation += 1;
      current.turnBaseline = undefined;
      current.pendingPromptId = undefined;
      const tail = clipConductText(watched.text ?? "", CONDUCT_CHILD_SUMMARY_MAX_CHARS);
      current.summary = clipConductText(
        watched.status === "idle" ? tail || "turn finished" : (watched.error ?? "turn failed"),
        CONDUCT_CHILD_SUMMARY_MAX_CHARS,
      );

      state.steps.push({
        stepId: current.id,
        agent: current.agent,
        model: current.model,
        sessionID,
        status: watched.status === "idle" ? "succeeded" : "failed",
        text: tail,
        transcript: tail,
        error: watched.status === "idle" ? undefined : (watched.error ?? "the turn failed"),
        tokens: watched.tokens,
        cost: watched.cost,
        costEstimated: watched.costEstimated,
        costKnown: watched.costKnown,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        permissionDecisions: watched.permissions,
      });
      save();

      if (lost) {
        const reason = `no output: session is gone (${watched.error ?? "unknown"})`;
        try {
          options.board?.block(current.boardTaskId, actor, reason, current.claimToken);
        } catch (error) {
          recordConductEvent(conductor, {
            turn: conductor.turns,
            kind: "error",
            tool: "wait",
            detail: `cannot block ${current.boardTaskId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          });
          save();
        }
      }

      const costLabel = watched.costKnown
        ? `$${(watched.cost ?? 0).toFixed(4)}${watched.costEstimated ? " (estimated)" : ""}`
        : "unknown";
      const capAfter = checkConductCapAfterTurn(state, options.maxCost);
      if (watched.status === "idle") {
        return {
          text:
            `wait: ${current.id} finished its turn (idle); cost ${costLabel}; ` +
            `permissions answered: ${watched.permissionsAnswered}` +
            `${capAfter === undefined ? "" : `\nbudget stop: ${capAfter}`}` +
            `${tail.length > 0 ? `\n\n${tail}` : ""}`,
          ...(capAfter === undefined ? { status: "ok" as const } : { isError: true, status: "error" as const }),
        };
      }
      return {
        text:
          `wait: ${current.id} ${current.status}: ${watched.error ?? "the turn failed"}` +
          `${capAfter === undefined ? "" : `\nbudget stop: ${capAfter}`}` +
          `${tail.length > 0 ? `\n\n${tail}` : ""}`,
        isError: true,
        status: "error",
      };
    });
  };

  /**
   * `result`: the runner's acceptance of a finished child.
   *
   * The check-then-act of leaving idle runs under the lock: the child becomes
   * `gating` (the status itself keeps every other mutating call out), the gate
   * runs outside the mutex, and its outcome is committed only for the same
   * generation. A cancel during the gate therefore makes the evidence stale
   * instead of accepting a child that no longer exists. `accept` is called
   * here by code after a passed gate; the model has no tool for it.
   */
  const resultChild = async (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "result") throw new Error("resultChild expects a result call");
    const input = call.input;
    const board = options.board;
    if (board === undefined || board.submit === undefined || board.accept === undefined) {
      return {
        text: "result: the board is not available in this run",
        isError: true,
        status: "refused",
      };
    }
    const submit = board.submit.bind(board);
    const accept = board.accept.bind(board);

    let intent: {
      childId: string;
      claimToken: string;
      generation: number;
      gate?: GateResult;
      gateFingerprint?: string;
      summary?: string;
    };
    try {
      intent = await lock(() => {
        checkConductCall(input, deps.toolState());
        const child = findChildOf(input.child);
        if (child === undefined) throw new ConductRefusal(`unknown child "${input.child}"`);
        if (child.status !== "idle") {
          throw new ConductRefusal(
            `result: child ${child.id} is ${child.status}; only an idle child has work to accept`,
          );
        }
        // The change slot is held for every mode: a running change child moves
        // the tree under the gate.
        const otherChange = conductor.children.find(
          (entry) =>
            entry.mode === "change" &&
            !isTerminalChildStatus(entry.status) &&
            entry.id !== child.id,
        );
        if (otherChange !== undefined) {
          throw new ConductRefusal(
            `result: another change child is not terminal: ${otherChange.id} (${otherChange.status})`,
          );
        }
        if (child.claimToken === undefined) {
          throw new ConductRefusal(
            `result: child ${child.id} has no claim token; its card cannot be submitted`,
          );
        }
        child.status = "gating";
        child.generation += 1;
        save();
        return {
          childId: child.id,
          claimToken: child.claimToken,
          generation: child.generation,
          gate: child.gate,
          gateFingerprint: child.gateFingerprint,
          summary: child.summary,
        };
      });
    } catch (error) {
      if (error instanceof ConductRefusal) {
        return { text: error.message, isError: true, status: "refused" };
      }
      throw error;
    }

    // Outside the lock: the tree fingerprint and the gate. The child is
    // `gating`, so no other change work starts while the checks run.
    const fingerprint = conductWorktreeFingerprint(state.workDir);
    const cached =
      fingerprint !== undefined &&
      intent.gateFingerprint === fingerprint &&
      intent.gate !== undefined;
    let gate: GateResult;
    if (cached) {
      gate = intent.gate as GateResult;
    } else {
      const raw = await gateFn(checks, state.workDir, {
        timeoutMs: options.timeoutMs,
        signal: call.signal ?? options.signal,
      });
      gate = applyBaseline(options.baseline === false ? undefined : state.baseline, raw);
    }

    // An aborted gate is not a red gate: never cache it or submit it as the
    // child's verification. The child returns to idle and a retry runs again.
    if (gate.aborted === true) {
      return lock((): ConductOutcome => {
        const current = findChildOf(intent.childId);
        if (current === undefined) {
          return {
            text: `result: child ${intent.childId} disappeared`,
            isError: true,
            status: "error",
          };
        }
        if (current.generation !== intent.generation) {
          recordConductEvent(conductor, {
            turn: conductor.turns,
            kind: "stale-result",
            tool: "result",
            detail: `${intent.childId} changed while its gate was aborted`,
          });
          save();
          return {
            text: `result: ${intent.childId} changed while its gate was aborted; nothing was recorded`,
            status: "ok",
          };
        }
        current.status = "idle";
        current.generation += 1;
        current.summary = "gate aborted; call result again to rerun it";
        save();
        return {
          text: `result: ${intent.childId} gate aborted (run interrupted or timed out); nothing was cached; call result again`,
          isError: true,
          status: "error",
        };
      });
    }

    try {
      assertContractsUnchanged(state.workDir, state);
    } catch (error) {
      if (!(error instanceof ContractChangedError)) throw error;
      await lock(() => suspendConductRun(state, runDir, error.change));
      return {
        text:
          `result refused: ${error.message}; the run is waiting for a human answer. ` +
          `${intent.childId} stays gating: answer, then call result again`,
        isError: true,
        status: "refused",
      };
    }

    return lock((): ConductOutcome => {
      const current = findChildOf(intent.childId);
      if (current === undefined) {
        return {
          text: `result: child ${intent.childId} disappeared`,
          isError: true,
          status: "error",
        };
      }
      if (current.generation !== intent.generation) {
        recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "stale-result",
          tool: "result",
          detail: `${intent.childId} changed while its gate was running`,
        });
        save();
        return {
          text: `result: ${intent.childId} changed while gating (${current.status}); the gate evidence was discarded`,
          status: "ok",
        };
      }

      if (cached) {
        // This exact tree was already gated and submitted: a repeat reports
        // the stored evidence instead of running the gate or submitting twice.
        let acceptError: string | undefined;
        if (gate.status === "passed") {
          try {
            accept(current.boardTaskId, actor);
            current.status = "done";
          } catch (error) {
            acceptError = error instanceof Error ? error.message : String(error);
            current.status = "idle";
            current.summary = clipConductText(
              `accept failed: ${acceptError}`,
              CONDUCT_CHILD_SUMMARY_MAX_CHARS,
            );
          }
        } else {
          current.status = "idle";
        }
        current.generation += 1;
        save();
        if (acceptError !== undefined) {
          recordConductEvent(conductor, {
            turn: conductor.turns,
            kind: "error",
            tool: "result",
            detail: `board: ${acceptError}`,
          });
          save();
          return {
            text:
              `result: ${intent.childId} gate passed (cached) but accept failed: ${acceptError}; ` +
              "the child is idle and the card was not accepted",
            isError: true,
            status: "error",
          };
        }
        return {
          text:
            `result: ${intent.childId} gate ${gate.status} ` +
            "(cached: the tree did not change since the last gate); nothing was re-run",
          status: "ok",
        };
      }

      current.gate = gate;
      current.gateFingerprint = fingerprint;
      const artifacts = writeConductResultArtifacts({
        runDir,
        childId: current.id,
        gate,
        fingerprint,
        summary: current.summary,
      });
      const boardArtifacts = artifacts.map((file) => path.relative(state.projectDir, file));

      let boardError: string | undefined;
      try {
        submit(
          current.boardTaskId,
          intent.claimToken,
          { status: gate.status, checks: gate },
          {
            summary: clipConductText(
              `${gate.status}: ${intent.summary ?? "no answer text"}`,
              CONDUCT_CHILD_SUMMARY_MAX_CHARS,
            ),
            artifacts: boardArtifacts,
          },
        );
        if (gate.status === "passed") {
          accept(current.boardTaskId, actor);
          current.status = "done";
        } else {
          current.status = "idle";
          noteOnBoard(
            "result",
            current.boardTaskId,
            gate.status === "skipped"
              ? `gate skipped: no checks configured; evidence: ${boardArtifacts.join(", ")}`
              : `gate failed: ${gate.error ?? "checks failed"}; evidence: ${boardArtifacts.join(", ")}`,
          );
        }
      } catch (error) {
        boardError = error instanceof Error ? error.message : String(error);
        current.status = "idle";
        recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "error",
          tool: "result",
          detail: `board: ${boardError}`,
        });
      }
      current.generation += 1;
      save();

      if (boardError !== undefined) {
        return {
          text:
            `result: ${intent.childId} gate ${gate.status}, but the board failed: ${boardError}; ` +
            `the evidence is kept in run.json and ${boardArtifacts.join(", ")}`,
          isError: true,
          status: "error",
        };
      }
      if (gate.status === "passed") {
        return {
          text:
            `result: ${intent.childId} gate passed\n${gateCheckLines(gate)}\n` +
            `the card was submitted and accepted; evidence: ${boardArtifacts.join(", ")}`,
          status: "ok",
        };
      }
      return {
        text:
          `result: ${intent.childId} gate ${gate.status}` +
          `${gate.error === undefined ? "" : `: ${gate.error}`}\n${gateCheckLines(gate)}\n` +
          `the child is idle and the card is in review; evidence: ${boardArtifacts.join(", ")}`,
        status: "ok",
      };
    });
  };

  /**
   * `plan_update`: the only legal write of a contract file. The whole
   * read-modify-write runs under the conductor lock, so parallel updates are
   * serialized and the recorded hash always matches the file. An external edit
   * that moved PLAN.md since the recorded hash is not silently adopted: it
   * stops the run for the human. SPEC.md is not reachable: the tool has no
   * path argument and the target is fixed.
   */
  const planUpdate = async (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "plan_update") throw new Error("planUpdate expects a plan_update call");
    const input = call.input;
    try {
      const written = await lock(() => {
        checkConductCall(input, deps.toolState());
        const expected = conductor.contractHashes?.plan;
        const actual = hashContractFile(path.join(state.workDir, "PLAN.md"));
        if (expected !== undefined && expected !== actual) {
          throw new ContractChangedError({ path: "PLAN.md", expected, actual });
        }
        const result = writePlanUpdate(state.workDir, {
          markdown: input.markdown,
          mode: input.mode,
        });
        conductor.contractHashes ??= {};
        conductor.contractHashes.plan = result.afterHash;
        // The snapshot is staged from the bytes plan_update itself wrote: a
        // second read could see another edit and snapshot it as accepted.
        writeContractSnapshotFile(runDir, "PLAN.md", result.content);
        save();
        return result;
      });
      return {
        text:
          `PLAN.md ${input.mode === "append" ? "updated" : "replaced"}: ${written.bytes} bytes; ` +
          `plan hash ${written.beforeHash} -> ${written.afterHash}`,
        status: "ok",
        hashBefore: written.beforeHash,
        hashAfter: written.afterHash,
        detail: `plan_update (${input.mode}): ${input.reason}`,
      };
    } catch (error) {
      if (error instanceof ConductRefusal) {
        return { text: error.message, isError: true, status: "refused" };
      }
      if (error instanceof ContractChangedError) {
        await lock(() => suspendConductRun(state, runDir, error.change));
        return {
          text: `plan_update refused: ${error.message}; the run is waiting for a human answer`,
          isError: true,
          status: "refused",
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      recordConductEvent(conductor, {
        turn: conductor.turns,
        kind: "error",
        tool: "plan_update",
        detail: message,
      });
      save();
      return { text: `plan_update failed: ${message}`, isError: true, status: "error" };
    }
  };

  /**
   * `needs_person`: the one channel for a human decision. The autonomy table
   * decides between stopping the run with a waiting snapshot (the CLI answers
   * it) and telling the model to decide itself. The declared class is
   * journaled with the decision: the runner cannot verify the class, so the
   * audit keeps what the model claimed.
   */
  const needsPerson = async (call: ConductCall): Promise<ConductOutcome> => {
    if (call.input.tool !== "needs_person") {
      throw new Error("needsPerson expects a needs_person call");
    }
    const input = call.input;
    try {
      return await lock((): ConductOutcome => {
        checkConductCall(input, deps.toolState());
        const decision = decideNeedsPerson(conductor.autonomy, input.klass);
        const event = recordConductEvent(conductor, {
          turn: conductor.turns,
          kind: "needs-person",
          tool: "needs_person",
          detail: clipConductField(input.question),
          klass: input.klass,
          decision,
          autonomy: conductor.autonomy,
        });
        appendConductJournal(runDir, event);
        if (decision === "wait") {
          conductor.waitingSeq += 1;
          conductor.waiting = {
            id: `wait-${conductor.waitingSeq}`,
            question: input.question,
            klass: input.klass,
            ...(input.options === undefined ? {} : { options: input.options }),
            origin: "conductor",
            requestedAt: new Date().toISOString(),
          };
          setPhase(conductor, "waiting", input.question, runDir);
          save();
          return {
            text:
              `класс ${input.klass} при автономности ${conductor.autonomy}: вопрос человеку ` +
              `записан (${conductor.waiting.id}); прогон ждёт ответа`,
            status: "ok",
          };
        }
        save();
        return {
          text:
            `класс ${input.klass} не развилка при автономности ${conductor.autonomy}: ` +
            "реши сам и зафиксируй решение через plan_update/заметку на доске",
          status: "ok",
        };
      });
    } catch (error) {
      if (error instanceof ConductRefusal) {
        return { text: error.message, isError: true, status: "refused" };
      }
      throw error;
    }
  };

  const conductOperation = async (call: ConductCall): Promise<ConductOutcome> => {
    // Every tool call is a boundary at which a change child may be observed:
    // before it (the state the handler starts from) and after it (the state it
    // left). Both count for the turn's attribution, fail-closed.
    noteChangeChildInTurn();
    try {
      // A waiting run takes no new work until the human answers; observe is a read.
      if (conductor.phase === "waiting" && call.tool !== "observe") {
        return {
          text: `${call.tool}: the run is waiting for a human answer`,
          isError: true,
          status: "refused",
        };
      }
      switch (call.tool) {
        case "spawn":
          return await spawnChild(call);
        case "send":
          return await sendChild(call);
        case "wait":
          return await waitChild(call);
        case "observe":
          return observeRun(call);
        case "result":
          return await resultChild(call);
        case "cancel":
          return await cancelChild(call);
        case "needs_person":
          return await needsPerson(call);
        case "plan_update":
          return await planUpdate(call);
        default:
          return conductOperationPlaceholder(call);
      }
    } finally {
      noteChangeChildInTurn();
    }
  };

  save();

  let mcp: ClientMcpConnection | undefined;
  if (options.mcp !== undefined) {
    mcp = (options.mcp.connect ?? connectClientMcp)({
      url: options.mcp.endpoint.url,
      name: CONDUCT_MCP_NAME,
      directory: state.workDir,
      headers: Service.headers(options.mcp.endpoint),
      tools: buildConductTools(deps),
    });
  }

  try {
    // A shell-ask answer runs the suspended turn before the loop resumes: the
    // MCP surface is already connected, so the continued turn can call tools.
    if (shellAsk !== undefined) {
      const stopped = await answerShellAsk(shellAsk);
      if (stopped !== undefined) return stopped;
    }
    while (pending !== undefined) {
      if (options.signal?.aborted) {
        return finish("interrupted", "run interrupted");
      }
      if (conductor.turns >= CONDUCT_MAX_TURNS) {
        return finish(
          "failed",
          `conductor turn limit reached (${CONDUCT_MAX_TURNS})`,
          "failed",
        );
      }

      // A cap that is already reached, or that cannot be enforced because spend
      // is unknown, starts no paid turn. The spawn/send handlers check the same
      // budget before their own paid work.
      const budgetStop = checkConductCap(state, options.maxCost);
      if (budgetStop !== undefined) {
        return finish("failed", budgetStop, "failed");
      }

      // The contract may move under a running route (a shell write, a child,
      // the human). An unexpected hash stops the run instead of accepting work
      // against a contract nobody approved. A pending answer to the conductor
      // is delivered first, so this check never drops it.
      if (answerWaitingId === undefined) {
        const stopped = await contractStop();
        if (stopped !== undefined) return stopped;
      }

      const prompt = pending;
      pending = undefined;
      const turn = conductor.turns + 1;
      toolCalls = 0;
      options.onTurn?.(turn, hooks);

      const turnController = new AbortController();
      const abortTurn = (): void => turnController.abort();
      if (options.signal?.aborted) abortTurn();
      else options.signal?.addEventListener("abort", abortTurn, { once: true });
      const turnStarted = Date.now();
      const turnStartedAt = new Date(turnStarted).toISOString();
      const turnDeadlineAt = turnStarted + options.timeoutMs;
      currentTurn = {
        number: turn,
        hooks,
        signal: turnController.signal,
        deadlineAt: turnDeadlineAt,
      };

      // Persist the turn baseline before the prompt is admitted: a crash while
      // the turn runs then still allows cost attribution (or fail-closed unknown).
      let turnBaseline: SessionBaseline | undefined;
      try {
        turnBaseline = await options.runtime.sessionBaseline(conductor.sessionID, {
          signal: turnController.signal,
          deadlineAt: turnDeadlineAt,
        });
      } catch {
        turnBaseline = undefined;
      }
      await lock(() => {
        conductor.turnBaseline = turnBaseline;
        conductor.turnInFlight = true;
        // A new turn starts with a clean observation; a change child already
        // non-terminal (e.g. an idle one after a finished turn) marks it at once.
        changeChildDuringTurn = false;
        noteChangeChildInTurn();
        save();
      });

      const permissionGate = conductorGate(turn);
      let result: ConductorTurnResult;
      try {
        result = await options.runtime.followUp(
          {
            sessionID: conductor.sessionID,
            text: prompt.text,
            id: prompt.id,
            wait: true,
            model: conductor.model,
            signal: turnController.signal,
            timeoutMs: options.timeoutMs,
            deadlineAt: turnDeadlineAt,
          },
          permissionGate,
        );
      } finally {
        // The turn is over: stop whatever handler is still running.
        turnController.abort();
        options.signal?.removeEventListener("abort", abortTurn);
        currentTurn = undefined;
      }

      if (result.permission !== undefined) {
        // The gate stopped on an ask: nothing was replied, the request is still
        // pending on the server and the human owns it. One persistence moves
        // the turn baseline to pendingTurn, clears the in-flight marks (so a
        // resume does not record a second step from the same baseline) and
        // counts the turn once, because a suspended turn is still a turn.
        const request = result.permission;
        const command = request.resources.join(" ") || request.action;
        await lock(() => {
          conductor.turns = turn;
          conductor.waitingSeq += 1;
          conductor.waiting = {
            id: `wait-${conductor.waitingSeq}`,
            question:
              `Shell-команда ждёт разрешения: ${command} (request ${request.requestID}). ` +
              'Ответь --answer "разрешить" или "отклонить".',
            klass: 2,
            options: ["разрешить", "отклонить"],
            origin: "runner",
            reason: "shell-ask",
            requestId: request.requestID,
            command,
            requestedAt: new Date().toISOString(),
          };
          conductor.pendingTurn = {
            promptId:
              result.promptId ??
              prompt.id ??
              serviceMessageId(`conduct-turn-${state.runId}-${turn}`),
            ...(conductor.turnBaseline === undefined
              ? {}
              : { baseline: conductor.turnBaseline }),
          };
          conductor.turnBaseline = undefined;
          conductor.turnInFlight = undefined;
          setPhase(conductor, "waiting", `shell-ask: ${command}`, runDir);
          state.status = "waiting";
          state.error = undefined;
          save();
        });
        return { runDir, state };
      }

      conductor.turns = turn;

      // The turn is a paid operation: its cost and tokens are recorded under
      // the lock as a step of the run before anything else reads the budget.
      await lock(() => recordConductorTurn(result, turnStartedAt, turnStarted));

      if (result.status !== "completed") {
        const error = result.error ?? "conductor turn failed";
        // A delivered prompt is a fact even when its turn failed (crash,
        // timeout after admission): keep it on the waiting snapshot so a later
        // --answer with another text is refused instead of being sent under
        // the same stable prompt id.
        if (
          answerWaitingId !== undefined &&
          conductor.waiting?.id === answerWaitingId &&
          options.answer !== undefined &&
          result.delivered === true
        ) {
          recordAnswerDelivery(conductor.waiting, options.answer, result.promptId);
        }
        const timeout = /timed out|no model output/i.test(error);
        if (timeout || result.deliveryUnknown === true) {
          await options.runtime.interruptSession(conductor.sessionID).catch(() => undefined);
        }
        if (options.signal?.aborted) {
          return finish("interrupted", "run interrupted");
        }
        // A failed/timed-out turn never owns a contract edit: if the contract
        // moved, the human decides (A7) instead of finishing as failed.
        const stopped = await contractStop();
        if (stopped !== undefined) return stopped;
        // The session vanished under the answer: the waiting snapshot stays,
        // the human decides; a new session is never started silently.
        const gone = answerWaitingId !== undefined && /session not found/i.test(error);
        return finish(
          "failed",
          gone
            ? `conductor session is gone: ${error}`
            : timeout
              ? `no output/timeout: ${error}`
              : error,
          answerWaitingId === undefined ? "failed" : "waiting",
        );
      }

      if (
        answerWaitingId !== undefined &&
        conductor.waiting?.id === answerWaitingId &&
        options.answer !== undefined
      ) {
        const waiting = conductor.waiting;
        recordAnswerDelivery(waiting, options.answer, result.promptId);
        conductor.waiting = undefined;
        setPhase(conductor, "active", `answer delivered for ${waiting.id}`, runDir);
      }
      answerWaitingId = undefined;

      // A completed turn may have edited the contract itself: attribute it
      // before any guard reads the hashes again.
      const attributed = await attributeContractEdits();
      if (attributed !== undefined) return attributed;

      if (conductor.waiting) {
        state.status = "waiting";
        state.error = undefined;
        setPhase(conductor, "waiting", conductor.waiting.question, runDir);
        save();
        return { runDir, state };
      }

      // A completed turn over the cap (or with unknowable cost) fails the run
      // before any further work starts. A waiting turn stops spending anyway,
      // and its answer resumes through the check at the top of the loop.
      if (result.status === "completed") {
        const budgetExceeded = checkConductCapAfterTurn(state, options.maxCost);
        if (budgetExceeded !== undefined) {
          return finish("failed", budgetExceeded, "failed");
        }
      }

      if (toolCalls > 0) {
        pending = { text: CONDUCT_CONTINUE_PROMPT };
        save();
        continue;
      }

      if (hasNonTerminalChildren(conductor)) {
        pending = { text: conductorReworkPrompt(conductor) };
        save();
        continue;
      }

      // No tool calls and all children terminal: the route is closing.
      setPhase(conductor, "closing", `attempt ${conductor.closeAttempt + 1}`, runDir);
      conductor.closeAttempt += 1;
      save();

      const gate = await gateFn(checks, state.workDir, {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
      const applied = applyBaseline(
        options.baseline === false ? undefined : state.baseline,
        gate,
      );

      if (applied.aborted || options.signal?.aborted) {
        return finish("interrupted", "run interrupted");
      }

      switch (decideClosing(conductor, applied)) {
        case "done": {
          // Accepting the route is the last point where the contract must
          // still be the one the run started with (or the human re-based).
          const stopped = await contractStop();
          if (stopped !== undefined) return stopped;
          return finish("succeeded", undefined, "done");
        }
        case "rework":
          setPhase(conductor, "active", "children need work", runDir);
          pending = { text: conductorReworkPrompt(conductor) };
          save();
          break;
        case "retry":
          setPhase(conductor, "active", "closing gate failed", runDir);
          pending = { text: conductorGatePrompt(applied, conductor.closeAttempt) };
          save();
          break;
        case "failed": {
          const exhausted = exhaustedChildren(conductor);
          const closedCleanly = applied.status === "passed" || applied.status === "skipped";
          return finish(
            "failed",
            closedCleanly && exhausted.length > 0
              ? `children used all attempts and were not cancelled: ${exhausted
                  .map((child) => `${child.id}(${child.status})`)
                  .join(", ")}`
              : `closing gate failed after ${CONDUCT_MAX_CLOSE_ATTEMPTS} attempt(s)`,
            "failed",
          );
        }
      }
    }
  } finally {
    await mcp?.close();
  }

  return { runDir, state };
}

/**
 * Operation body placeholder: the surface, authorization, journal and
 * serialization are real, while each operation lands with its own card.
 * Refusing is honest: a tool that did nothing must not look like a success.
 */
function conductOperationPlaceholder(call: ConductCall): ConductOutcome {
  return {
    text: `${call.tool}: operation is not available in this build`,
    isError: true,
    status: "refused",
  };
}
