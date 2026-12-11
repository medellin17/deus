import fs from "node:fs";
import path from "node:path";

import type { FinalGateVerdict } from "./final-gate.ts";
import { runDirFor } from "./pipeline.ts";
import { readAgentUsage, type AgentUsage } from "./registry.ts";
import type { CheckCommand } from "./types.ts";

/**
 * `.deus/runs/<runId>/team.json` is the resume/audit record of a team run.
 * The board stays the source of truth for task status: this file only says
 * which run touched which tasks, with which model and checks.
 */
export const TEAM_RECORD_VERSION = 1;

export type TeamRunStatus = "running" | "succeeded" | "waiting" | "interrupted" | "failed";

export interface TeamTaskRecord {
  boardTaskId: string;
  title: string;
  status: "merged" | "review" | "blocked" | "error" | "skipped";
  boardStatus?: string;
  agent?: string;
  model?: string;
  branch?: string;
  commit?: string;
  sessionID?: string;
  reason?: string;
  lead?: { decision: string; reason: string };
}

export interface TeamRunSummary {
  merged: number;
  review: number;
  blocked: number;
  errors: number;
  skipped: number;
  waiting: number;
  /** Tasks parked in `awaiting_spec`; absent in checkpoints written before it. */
  awaitingSpec?: number;
  rounds: number;
  cost: number;
  costKnown: boolean;
  leadCost: number;
  leadCostKnown: boolean;
  costCapped: boolean;
  /** Complete card usage keys already applied to `cost`/`agentUsage`. */
  appliedUsageKeys?: string[];
}

export interface TeamRunRecord {
  version: typeof TEAM_RECORD_VERSION;
  kind: "team";
  runId: string;
  teamId: string;
  model: string;
  checks: CheckCommand[];
  taskIds?: string[];
  createdAt: string;
  updatedAt: string;
  status: TeamRunStatus;
  tasks: TeamTaskRecord[];
  summary: TeamRunSummary;
  /** Per-agent spend and session count; absent in checkpoints written before it. */
  agentUsage?: Record<string, AgentUsage>;
  /** Last final-gate verdict that really ran; absent in legacy checkpoints. */
  finalGate?: FinalGateVerdict;
}

/** A checkpoint the operator pointed at that cannot be continued as a team. */
export class TeamRecordError extends Error {
  constructor(
    readonly code: "invalid_checkpoint",
    message: string,
  ) {
    super(message);
    this.name = "TeamRecordError";
  }
}

export function teamRecordFile(projectDir: string, runId: string): string {
  return path.join(runDirFor(projectDir, runId), "team.json");
}

/**
 * A pipeline checkpoint owns the same run directory. Reusing its id for a team
 * would make `recordStepSession` refuse every session, so that is an error
 * before any task runs. A truncated `run.json` is not evidence of a pipeline:
 * the next run replaces it.
 */
function refusePipelineCheckpoint(projectDir: string, runId: string): void {
  const file = path.join(runDirFor(projectDir, runId), "run.json");
  if (!fs.existsSync(file)) return;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return;
  }
  if (typeof raw !== "object" || raw === null) return;

  const state = raw as { pipeline?: unknown; workDir?: unknown };
  if (state.pipeline !== undefined || state.workDir !== undefined) {
    throw new TeamRecordError(
      "invalid_checkpoint",
      `run ${runId} belongs to a pipeline run; --team-run cannot resume it`,
    );
  }
}

/**
 * Cost totals drive the global `--max-cost`, so a malformed number must not
 * reach arithmetic as NaN. Old checkpoints written by this runner always have
 * these fields; a hand-edited record with a bad total is refused before any
 * session.
 */
function assertTeamSummary(summary: unknown): asserts summary is TeamRunSummary {
  if (typeof summary !== "object" || summary === null) {
    throw new Error("summary must be an object");
  }
  const value = summary as Record<string, unknown>;
  for (const field of ["cost", "leadCost"] as const) {
    const number = value[field];
    if (typeof number !== "number" || !Number.isFinite(number) || number < 0) {
      throw new Error(`summary.${field} must be a finite non-negative number`);
    }
  }
  for (const field of ["costKnown", "leadCostKnown"] as const) {
    if (typeof value[field] !== "boolean") {
      throw new Error(`summary.${field} must be a boolean`);
    }
  }
  if (
    typeof value.rounds !== "number" ||
    !Number.isInteger(value.rounds) ||
    value.rounds < 0
  ) {
    throw new Error("summary.rounds must be a non-negative integer");
  }
  // Optional for old checkpoints, but a present value is an operator-facing
  // count and must not reach the status logic as a string or NaN.
  if (value.awaitingSpec !== undefined) {
    if (
      typeof value.awaitingSpec !== "number" ||
      !Number.isInteger(value.awaitingSpec) ||
      value.awaitingSpec < 0
    ) {
      throw new Error("summary.awaitingSpec must be a non-negative integer");
    }
  }
  // Optional for old checkpoints. Absence means "nothing applied yet"; a
  // present value is the exactly-once ledger and must be a set of strings.
  if (value.appliedUsageKeys !== undefined) {
    if (
      !Array.isArray(value.appliedUsageKeys) ||
      value.appliedUsageKeys.some((key) => typeof key !== "string")
    ) {
      throw new Error("summary.appliedUsageKeys must be an array of strings");
    }
    if (new Set(value.appliedUsageKeys).size !== value.appliedUsageKeys.length) {
      throw new Error("summary.appliedUsageKeys must not contain duplicates");
    }
  }
}

/**
 * Mirrors the `FinalGateVerdict` union: a present marker must carry exactly the
 * fields its status allows. Absence is a legacy checkpoint and stays legal.
 */
function assertFinalGate(finalGate: unknown): asserts finalGate is FinalGateVerdict | undefined {
  if (finalGate === undefined) return;
  if (typeof finalGate !== "object" || finalGate === null) {
    throw new Error("finalGate must be an object");
  }
  const value = finalGate as Record<string, unknown>;
  const { status } = value;
  if (status !== "passed" && status !== "failed" && status !== "skipped") {
    throw new Error('finalGate.status must be "passed", "failed" or "skipped"');
  }
  const requiredString = (field: string): void => {
    if (typeof value[field] !== "string" || (value[field] as string).length === 0) {
      throw new Error(`finalGate.${field} must be a non-empty string`);
    }
  };
  const optionalString = (field: string): void => {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      throw new Error(`finalGate.${field} must be a string`);
    }
  };
  const forbidden = (...fields: string[]): void => {
    for (const field of fields) {
      if (value[field] !== undefined) {
        throw new Error(`finalGate.${field} is not allowed when status is "${status}"`);
      }
    }
  };

  if (status === "passed") {
    requiredString("baselineHead");
    requiredString("head");
    optionalString("report");
    forbidden("error", "failedChecks", "reason");
  } else if (status === "failed") {
    requiredString("baselineHead");
    requiredString("head");
    requiredString("error");
    if (
      !Array.isArray(value.failedChecks) ||
      value.failedChecks.some((check) => typeof check !== "string")
    ) {
      throw new Error("finalGate.failedChecks must be an array of strings");
    }
    optionalString("report");
    forbidden("reason");
  } else {
    requiredString("reason");
    optionalString("baselineHead");
    optionalString("head");
    forbidden("error", "failedChecks", "report");
  }
}

function isTeamRecord(value: unknown, runId: string): value is TeamRunRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === TEAM_RECORD_VERSION &&
    record.kind === "team" &&
    record.runId === runId &&
    typeof record.teamId === "string" &&
    typeof record.model === "string" &&
    Array.isArray(record.checks) &&
    Array.isArray(record.tasks) &&
    typeof record.createdAt === "string" &&
    typeof record.status === "string" &&
    typeof record.summary === "object" &&
    record.summary !== null
  );
}

/** `undefined` means the run has no team checkpoint; the board is enough. */
export function loadTeamRun(projectDir: string, runId: string): TeamRunRecord | undefined {
  refusePipelineCheckpoint(projectDir, runId);

  const file = teamRecordFile(projectDir, runId);
  if (!fs.existsSync(file)) return undefined;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    throw new TeamRecordError("invalid_checkpoint", `${file} is not valid JSON`);
  }
  if (!isTeamRecord(raw, runId)) {
    throw new TeamRecordError(
      "invalid_checkpoint",
      `${file} is not a team checkpoint for ${runId}`,
    );
  }
  try {
    // Cost totals drive the global cap; a malformed number must not become NaN.
    assertTeamSummary(raw.summary);
    assertFinalGate(raw.finalGate);
    // A malformed usage map would make an agent budget NaN-based; refuse it
    // here, where the operator can still see which file is wrong.
    readAgentUsage(raw.agentUsage, "team checkpoint");
  } catch (error) {
    throw new TeamRecordError(
      "invalid_checkpoint",
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return raw;
}

/** Atomic replace, so a crash leaves either the old record or the new one. */
export function writeTeamRecord(projectDir: string, record: TeamRunRecord): void {
  const file = teamRecordFile(projectDir, record.runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const next = { ...record, updatedAt: new Date().toISOString() };
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, file);
}
