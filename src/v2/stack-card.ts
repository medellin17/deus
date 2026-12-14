import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { GateResult, StepExecution } from "./types.ts";
import { formatVerdict, type Verdict } from "./verdict.ts";
import { IMPLEMENTER_LOCAL, type StackAgents } from "./roles.ts";
import { assertModelRef } from "./model.ts";
import { normalizeRepoPath, type StackPlanCard } from "./stack-plan.ts";

/**
 * Pure helpers shared by the single-run `runStack` path and the card-stack
 * executor. They touch only git output and files handed to them; the callers
 * keep their own durable state.
 */

export const STACK_FINGERPRINT_EXCLUDES = [
  ":(top,exclude).deus",
  ":(top,exclude)SPEC.md",
  ":(top,exclude)PLAN.md",
  ":(top,exclude)plan.json",
] as const;

const MAX_STACK_DIFF_CHARS = 30_000;
const MAX_UNTRACKED_FILE_CHARS = 100_000;

export function stackGit(workDir: string, args: string[]): string {
  return execFileSync("git", ["-C", workDir, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
}

/**
 * Hashes tracked diffs and untracked contents while ignoring runner-owned files.
 * Unlike porcelain status alone, this notices edits to an already modified file.
 */
export function stackFingerprint(workDir: string): string | undefined {
  try {
    const excludes = [...STACK_FINGERPRINT_EXCLUDES];
    const head = stackGit(workDir, ["rev-parse", "HEAD"]);
    const status = stackGit(workDir, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
      ...excludes,
    ]);
    const diff = stackGit(workDir, [
      "diff",
      "--binary",
      "--no-color",
      "HEAD",
      "--",
      ".",
      ...excludes,
    ]);
    const untracked = stackGit(workDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ".",
      ...excludes,
    ]);
    const hash = crypto.createHash("sha256").update(head).update(status).update(diff);
    for (const file of untracked.split("\0").filter(Boolean)) {
      const absolute = path.resolve(workDir, file);
      const stat = fs.lstatSync(absolute);
      hash.update(`\0${file}\0${stat.mode}`);
      if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(absolute));
      else if (stat.isFile()) hash.update(fs.readFileSync(absolute));
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

export interface ChangedPath {
  path: string;
  hash: string;
}

const DELETED_HASH = "<deleted>";

function hashChangedFile(workDir: string, relative: string, deleted: boolean): string {
  if (deleted) return DELETED_HASH;
  const absolute = path.resolve(workDir, relative);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return DELETED_HASH;
  }
  if (stat.isSymbolicLink()) {
    return crypto.createHash("sha256").update(fs.readlinkSync(absolute)).digest("hex");
  }
  if (!stat.isFile()) return DELETED_HASH;
  return crypto.createHash("sha256").update(fs.readFileSync(absolute)).digest("hex");
}

/**
 * Changed paths with content hashes (the set form of the stack diff), with the
 * same runner-owned excludes as {@link stackFingerprint}. Returns `undefined`
 * outside a git repository or without HEAD (unborn), mirroring the fingerprint
 * fail-open degradation.
 */
export function collectStackChangedPaths(workDir: string): ChangedPath[] | undefined {
  try {
    const excludes = [...STACK_FINGERPRINT_EXCLUDES];
    const diff = stackGit(workDir, [
      "diff",
      "--name-status",
      "-z",
      "--no-renames",
      "HEAD",
      "--",
      ".",
      ...excludes,
    ]);
    const untracked = stackGit(workDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ".",
      ...excludes,
    ]);
    const byPath = new Map<string, ChangedPath>();
    const add = (rawPath: string, hash: string): void => {
      const normalized = normalizeRepoPath(rawPath);
      if (normalized.length === 0) return;
      const existing = byPath.get(normalized);
      // Dedupe priority: an existing file beats a deletion marker.
      if (existing !== undefined && existing.hash !== DELETED_HASH) return;
      byPath.set(normalized, { path: normalized, hash });
    };
    const tokens = diff.split("\0").filter((token) => token.length > 0);
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      const status = tokens[index];
      const file = tokens[index + 1];
      add(file, hashChangedFile(workDir, file, status.startsWith("D")));
    }
    for (const file of untracked.split("\0").filter(Boolean)) {
      add(file, hashChangedFile(workDir, file, false));
    }
    return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  } catch {
    return undefined;
  }
}

function isCoveredByScope(files: readonly string[], candidate: string): boolean {
  return files.some((entry) => candidate === entry || candidate.startsWith(`${entry}/`));
}

/**
 * Pure scope check: a changed path is a violation when it is outside `files`
 * and not present in the pre-card baseline with the same hash (a file touched
 * or deleted after the baseline therefore still counts).
 */
export function scopeViolations(
  files: string[],
  changed: ChangedPath[],
  baseline?: ChangedPath[],
): string[] {
  const scope = files.map(normalizeRepoPath);
  const baselineByPath = new Map(
    (baseline ?? []).map((entry) => [normalizeRepoPath(entry.path), entry.hash]),
  );
  const violations: string[] = [];
  for (const entry of changed) {
    const candidate = normalizeRepoPath(entry.path);
    if (isCoveredByScope(scope, candidate)) continue;
    if (baselineByPath.get(candidate) === entry.hash) continue;
    violations.push(candidate);
  }
  return violations;
}

export function scopeViolationGate(violations: string[], cardId: string): GateResult {
  return {
    status: "failed",
    checks: [
      {
        name: "card scope",
        command: `scope ${cardId}`,
        status: "failed",
        exitCode: null,
        durationMs: 0,
        output: `files outside card scope:\n${violations.map((file) => `- ${file}`).join("\n")}`,
      },
    ],
    durationMs: 0,
    error: `step changed ${violations.length} file(s) outside card scope`,
  };
}

/**
 * One-time per-card snapshot: the fingerprint (existing `requireChanges`
 * semantics) plus the changed-paths baseline the scope check compares
 * against. Called only at card entry points, never per attempt.
 */
export function cardChangeBaseline(workDir: string): {
  preCardFingerprint: string | undefined;
  preCardBaseline: ChangedPath[] | undefined;
} {
  return {
    preCardFingerprint: stackFingerprint(workDir),
    preCardBaseline: collectStackChangedPaths(workDir),
  };
}

export function formatGateEvidence(gate: GateResult): string {
  const lines = [
    `Status: ${gate.status}`,
    gate.baselineStatus ? `Baseline: ${gate.baselineStatus}` : "Baseline: not used",
    ...(gate.warnings ?? []).map((warning) => `Warning: ${warning}`),
  ];
  for (const check of gate.checks) {
    lines.push("", `### ${check.name}: ${check.command}`, `Status: ${check.status}, exit: ${check.exitCode ?? "none"}`);
    if (check.status !== "passed") lines.push(check.output || "(no output)");
  }
  if (gate.error) lines.push("", `Error: ${gate.error}`);
  return lines.join("\n");
}

/** Stack review needs new-file contents too; legacy collectDiff only shows their status. */
export function collectStackDiff(workDir: string): string {
  try {
    const excludes = [...STACK_FINGERPRINT_EXCLUDES];
    const status = stackGit(workDir, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
      ...excludes,
    ]).replaceAll("\0", "\n").trim();
    const diff = stackGit(workDir, [
      "diff",
      "--no-color",
      "HEAD",
      "--",
      ".",
      ...excludes,
    ]).trim();
    const untracked = stackGit(workDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ".",
      ...excludes,
    ]);
    const sections: string[] = [];
    if (status) sections.push(`### git status\n${status}`);
    if (diff) sections.push(`### git diff\n${diff}`);
    for (const file of untracked.split("\0").filter(Boolean)) {
      const absolute = path.resolve(workDir, file);
      const stat = fs.lstatSync(absolute);
      let content: string;
      if (stat.isSymbolicLink()) {
        content = `(symlink -> ${fs.readlinkSync(absolute)})`;
      } else if (!stat.isFile()) {
        continue;
      } else if (stat.size > MAX_UNTRACKED_FILE_CHARS) {
        content = `(untracked file omitted: ${stat.size} bytes)`;
      } else {
        const bytes = fs.readFileSync(absolute);
        content = bytes.includes(0)
          ? `(binary file: ${stat.size} bytes)`
          : bytes.toString("utf-8");
      }
      sections.push(`### untracked file: ${file}\n\n${content}`);
    }
    const body = sections.join("\n\n");
    if (!body) return "(no changes)";
    return body.length > MAX_STACK_DIFF_CHARS
      ? `${body.slice(0, MAX_STACK_DIFF_CHARS)}\n\n… diff truncated`
      : body;
  } catch {
    return collectDiff(workDir);
  }
}

// Kept local to avoid importing pipeline's broad module graph into the helpers.
function collectDiff(workDir: string): string {
  try {
    const status = stackGit(workDir, ["status", "--porcelain"]).trim();
    const diff = stackGit(workDir, ["diff", "HEAD", "--no-color", "--", "."]).trim();
    const body = [
      status ? `### git status\n${status}` : "",
      diff ? `### git diff\n${diff}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return body || "(no changes)";
  } catch {
    return "(not a git repository)";
  }
}

export function cardKind(card: StackPlanCard): "mechanical" | "exploratory" {
  return card.kind ?? "exploratory";
}

/** The single route authority: paid after escalation/rework, local for mechanical. */
export function cardAgent(
  card: StackPlanCard,
  progress: { cardEscalated?: boolean; cardRework: number },
  agents: StackAgents,
): string {
  if (progress.cardEscalated === true || progress.cardRework > 0) return agents.implementer;
  if (cardKind(card) !== "mechanical") return agents.implementer;
  if (agents.implementerLocal === undefined) {
    throw new Error(`stack plan card "${card.id}" is mechanical but agent "implementer-local" is not available`);
  }
  return agents.implementerLocal;
}

/**
 * Fails before any session when a mechanical card has no executor. The current
 * card is skipped once it is escalated or in verifier rework: it already runs
 * on the paid implementer.
 */
export function assertMechanicalAgents(
  plan: { cards: StackPlanCard[] },
  agents: StackAgents,
  modelExplicit: boolean,
  progress?: { currentCard: number; cardEscalated?: boolean; cardRework: number },
): void {
  for (const [index, card] of plan.cards.entries()) {
    if (cardKind(card) !== "mechanical") continue;
    if (
      progress !== undefined &&
      index === progress.currentCard &&
      (progress.cardEscalated === true || progress.cardRework > 0)
    ) {
      continue;
    }
    if (agents.implementerLocal === undefined) {
      throw new Error(
        `stack plan card "${card.id}" is mechanical but agent "${IMPLEMENTER_LOCAL}" is not available`,
      );
    }
    if (agents.implementerLocalModel === undefined && !modelExplicit) {
      throw new Error(
        `stack plan card "${card.id}" is mechanical but agent "${IMPLEMENTER_LOCAL}" has no model; ` +
          `set its model or pass --model`,
      );
    }
  }
}

export function cardArtifactStem(index: number, cardId: string): string {
  return `card-${String(index + 1).padStart(2, "0")}-${cardId}`;
}

export function writeCardDiffArtifact(
  runDir: string,
  index: number,
  card: StackPlanCard,
  result: StepExecution,
  gate: GateResult,
  diff: string,
): string {
  const name = `${cardArtifactStem(index, card.id)}-diff.md`;
  fs.writeFileSync(
    path.join(runDir, name),
    `${[
      `# Card ${index + 1} diff — ${card.id}`,
      "",
      `- Implementer: \`${result.agent}\``,
      `- Model: \`${result.model ?? "unknown"}\``,
      `- Session: \`${result.sessionID || "none"}\``,
      `- Gate: **${gate.status}**`,
      gate.baselineStatus ? `- Baseline: **${gate.baselineStatus}**` : undefined,
      "",
      "## Diff evidence",
      "",
      diff,
    ].filter((line): line is string => line !== undefined).join("\n")}\n`,
    "utf-8",
  );
  return name;
}

export function writeCardVerificationArtifact(
  runDir: string,
  index: number,
  card: StackPlanCard,
  result: StepExecution,
  verdict: Verdict,
  gate: GateResult,
  diffArtifact: string,
): string {
  const name = `${cardArtifactStem(index, card.id)}-verification.md`;
  fs.writeFileSync(
    path.join(runDir, name),
    `${[
      `# Card ${index + 1} verification — ${card.id}`,
      "",
      `- Verifier: \`${result.agent}\``,
      `- Role: \`${result.role ?? "verifier"}\``,
      `- Model: \`${result.model ?? "unknown"}\``,
      `- Session: \`${result.sessionID || "none"}\``,
      `- Gate: **${gate.status}**`,
      gate.baselineStatus ? `- Baseline: **${gate.baselineStatus}**` : undefined,
      `- Diff evidence: [${diffArtifact}](${diffArtifact})`,
      "",
      formatVerdict(verdict),
      "",
      "## Gate evidence",
      "",
      formatGateEvidence(gate),
    ].filter((line): line is string => line !== undefined).join("\n")}\n`,
    "utf-8",
  );
  return name;
}

export interface ImplementerModelInput {
  /** An explicit `--model` wins over every card/agent override. */
  modelExplicit?: boolean;
  runModel?: string;
  /** Board card model; only the paid implementer path may see it. */
  cardModel?: string;
  agent: string;
  /** Live agent models by id (from `options.agents`). */
  agentModels?: Readonly<Record<string, string | undefined>>;
  /** The local mechanical executor uses its own model, not the agent model. */
  local?: boolean;
  localModel?: string;
}

/**
 * The single implementer/closing model resolver. Both the availability
 * preflight and the card-stack executor call it so the validated model is the
 * model that reaches the session:
 *   modelExplicit → card.model → agent model → run model
 * The local mechanical path uses `implementerLocalModel` instead.
 */
export function resolveImplementerModel(
  input: ImplementerModelInput,
): string | undefined {
  if (input.local === true) {
    if (input.modelExplicit === true && input.runModel !== undefined) {
      return assertModelRef(input.runModel, "--model");
    }
    if (input.localModel !== undefined) {
      return assertModelRef(input.localModel, `agent ${input.agent} model`);
    }
    return input.runModel === undefined
      ? undefined
      : assertModelRef(input.runModel, "run model");
  }
  if (input.modelExplicit === true) {
    return input.runModel === undefined
      ? undefined
      : assertModelRef(input.runModel, "--model");
  }
  if (input.cardModel !== undefined && input.cardModel.length > 0) {
    return assertModelRef(input.cardModel, "card model");
  }
  const agentModel = input.agentModels?.[input.agent];
  if (agentModel !== undefined) {
    return assertModelRef(agentModel, `agent ${input.agent} model`);
  }
  return input.runModel === undefined
    ? undefined
    : assertModelRef(input.runModel, "run model");
}
