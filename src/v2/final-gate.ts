import fs from "node:fs";
import path from "node:path";

import type { GateResult } from "./types.ts";

/**
 * The verdict of the final gate on a run's exit tree: what the tree looked like
 * at the end of the run, compared with the baseline taken before it started.
 * `skipped` means the tree was not verified — never a pass. Forbidden
 * combinations (a pass without heads, a skip with a report) are unrepresentable.
 */
export type FinalGateVerdict =
  | { status: "passed"; baselineHead: string; head: string; report?: string }
  | {
      status: "failed";
      baselineHead: string;
      head: string;
      error: string;
      failedChecks: string[];
      report?: string;
    }
  | { status: "skipped"; reason: string; baselineHead?: string; head?: string };

/**
 * Pure decision whether the final gate runs: there must be a recorded run
 * baseline, the run must not be interrupted, HEAD must be readable and moved.
 */
export function finalGateDecision(input: {
  baseline?: { head: string; gate: GateResult };
  head?: string;
  aborted: boolean;
}): | { run: true; baselineHead: string; head: string }
  | {
      run: false;
      reason: "no run baseline" | "run interrupted" | "head unreadable" | "head unchanged";
    } {
  if (!input.baseline) return { run: false, reason: "no run baseline" };
  if (input.aborted) return { run: false, reason: "run interrupted" };
  if (input.head === undefined) return { run: false, reason: "head unreadable" };
  if (input.head === input.baseline.head) return { run: false, reason: "head unchanged" };
  return { run: true, baselineHead: input.baseline.head, head: input.head };
}

/**
 * The marker rule: `team.json` keeps the last verdict that really ran, so a
 * skip never hides an earlier failure; a new pass/fail replaces it.
 */
export function nextFinalGate(
  previous: FinalGateVerdict | undefined,
  next: FinalGateVerdict | undefined,
): FinalGateVerdict | undefined {
  if (next?.status === "passed" || next?.status === "failed") return next;
  return previous ?? next;
}

/** True when HEAD moved between the snapshot taken before the gate and now. */
export function headMovedDuringGate(snapshot: string, after: string | undefined): boolean {
  return after !== undefined && after !== snapshot;
}

/** The pass/fail verdict of a finished gate run against its baseline snapshot. */
export function verdictOf(
  gate: GateResult,
  baselineHead: string,
  head: string,
): FinalGateVerdict {
  if (gate.status === "passed") {
    return { status: "passed", baselineHead, head };
  }
  const failedChecks = gate.checks
    .filter((check) => check.status !== "passed")
    .map((check) => check.name);
  return {
    status: "failed",
    baselineHead,
    head,
    error: gate.error ?? "final gate failed",
    failedChecks,
  };
}

/** The one relative path of the full final-gate report; runId is already validated. */
export function finalGateReportPath(runId: string): string {
  return `.deus/runs/${runId}/final-gate.json`;
}

/** One merged card of the run, as it appears in the full report. */
export interface FinalGateReportMergedCard {
  id: string;
  title: string;
  commit?: string;
  branch?: string;
}

/** The full final-gate report artifact (`.deus/runs/<runId>/final-gate.json`). */
export interface FinalGateReport {
  status: "passed" | "failed";
  baselineHead: string;
  head: string;
  gate: GateResult;
  mergedCards: FinalGateReportMergedCard[];
  range: { from: string; to: string; commits: string[]; files: string[] };
  rangeWarning?: string;
  error?: string;
  createdAt: string;
}

/**
 * Builds the full report from a verdict that really ran. Pure apart from the
 * timestamp, which the caller may pin for tests.
 */
export function buildFinalGateReport(input: {
  verdict: Extract<FinalGateVerdict, { status: "passed" | "failed" }>;
  gate: GateResult;
  mergedCards: readonly {
    boardTaskId: string;
    title: string;
    commit?: string;
    branch?: string;
  }[];
  range: FinalGateReport["range"];
  rangeWarning?: string;
  createdAt?: string;
}): FinalGateReport {
  const { verdict } = input;
  return {
    status: verdict.status,
    baselineHead: verdict.baselineHead,
    head: verdict.head,
    gate: input.gate,
    mergedCards: input.mergedCards.map((card) => ({
      id: card.boardTaskId,
      title: card.title,
      ...(card.commit !== undefined ? { commit: card.commit } : {}),
      ...(card.branch !== undefined ? { branch: card.branch } : {}),
    })),
    range: input.range,
    ...(input.rangeWarning !== undefined ? { rangeWarning: input.rangeWarning } : {}),
    ...(verdict.status === "failed" ? { error: verdict.error } : {}),
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

/**
 * Writes the report atomically (tmp → rename, as `writeRunBaseline`) and
 * returns the one relative path that is stored in the verdict. A directory
 * sitting where the file belongs makes rename fail; the tmp file is removed
 * and the error propagates so the caller can warn without losing the verdict.
 */
export function writeFinalGateReport(
  projectDir: string,
  runId: string,
  report: FinalGateReport,
): { relative: string } {
  const relative = finalGateReportPath(runId);
  const file = path.join(projectDir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The original error is the one worth reporting.
    }
    throw error;
  }
  return { relative };
}
