import type { Board, BoardTask } from "./board.ts";
import { listTeamTasks } from "./board-ready.ts";
import { parseMarker } from "./plan-board-core.ts";
import { readTeamMappings, type TeamMappingsRead } from "./plan-board.ts";

/**
 * Crash-guard for `--team-run` (PLAN §1.9, SPEC §4.8): a partial plan-board
 * set left by a crashed adapter must never execute. This module is a pure
 * verdict over the team's tasks plus the mapping files; it never writes the
 * board, never launches sessions and never throws — `team.ts` turns a
 * negative verdict into `TeamError("partial_set", …)` before any claim.
 * It deliberately does not import `team.ts` (that would be a cycle).
 */

/** The task fields the verdict reads; `BoardTask` satisfies this shape. */
export interface GuardTask {
  boardTaskId: string;
  flow: string;
  status: string;
  goal: string;
}

export type PartialReason = "no_mapping" | "incomplete_mapping" | "invalid_mapping";

export interface PartialFinding {
  hash16: string;
  /** Marker tasks compared against the mapping: the group without `cancelled`. */
  markerTaskIds: string[];
  doneMarkerIds: string[];
  reason: PartialReason;
  detail: string;
}

export interface PartialPlanSets {
  findings: PartialFinding[];
  /** Hash16 groups with no live task (all `done`/`cancelled`): ignored. */
  ignoredDeadGroups: string[];
}

export type PartialVerdict =
  | { ok: true; ignoredDeadGroups: string[] }
  | { ok: false; findings: PartialFinding[]; message: string };

const LIVE_STATUSES = new Set(["backlog", "claimed", "running", "review", "blocked", "awaiting_spec"]);

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/**
 * Pure core: group `flow=session` marker tasks by plan hash16 and compare
 * each live group against the mapping files (`TeamMappingsRead` carries both
 * the parsed mappings and the corrupt-file problems). The comparison set
 * excludes `cancelled` members (§1.9): adapter recovery cancels the old
 * backlog markers and creates a fresh set under the same hash16, so counting
 * the cancelled predecessors would lock the recovered set forever — while a
 * task cancelled out of a complete set still mismatches its mapping and
 * fails closed as `incomplete_mapping`. Groups without a live task are
 * ignored; corrupt mappings matching no live group are the adapter's care.
 */
export function findPartialPlanSets(
  tasks: readonly GuardTask[],
  mappings: TeamMappingsRead,
): PartialPlanSets {
  const groups = new Map<string, GuardTask[]>();
  for (const task of tasks) {
    if (task.flow !== "session") continue;
    const marker = parseMarker(task.goal);
    if (marker === undefined) continue;
    const group = groups.get(marker.planHash16) ?? [];
    group.push(task);
    groups.set(marker.planHash16, group);
  }

  const findings: PartialFinding[] = [];
  const ignoredDeadGroups: string[] = [];

  for (const [hash16, group] of groups) {
    if (!group.some((task) => LIVE_STATUSES.has(task.status))) {
      ignoredDeadGroups.push(hash16);
      continue;
    }

    const compared = group.filter((task) => task.status !== "cancelled");
    const markerTaskIds = compared.map((task) => task.boardTaskId);
    const doneMarkerIds = group.filter((task) => task.status === "done").map((task) => task.boardTaskId);
    const cancelledIds = group.filter((task) => task.status === "cancelled").map((task) => task.boardTaskId);
    const base = { hash16, markerTaskIds, doneMarkerIds };

    const problems = mappings.problems.filter((problem) => problem.hash64.startsWith(hash16));
    const matching = mappings.mappings.filter((mapping) => mapping.planHash.startsWith(hash16));

    if (problems.length > 0 || matching.length > 1) {
      const parts: string[] = [];
      if (problems.length > 0) {
        parts.push(
          `corrupt mapping file(s): ${problems.map((p) => `${p.file}: ${p.reason}`).join("; ")}`,
        );
      }
      if (matching.length > 1) {
        parts.push(
          `${matching.length} mappings share the plan prefix ${hash16} (ambiguous): ${matching.map((m) => m.planHash).join(", ")}`,
        );
      }
      findings.push({ ...base, reason: "invalid_mapping", detail: parts.join("; ") });
      continue;
    }

    if (matching.length === 0) {
      findings.push({
        ...base,
        reason: "no_mapping",
        detail: `no mapping file for plan ${hash16}`,
      });
      continue;
    }

    const mappedIds = matching[0].tasks.map((task) => task.taskId);
    if (!sameSet(mappedIds, markerTaskIds)) {
      const missing = markerTaskIds.filter((id) => !mappedIds.includes(id));
      const extra = mappedIds.filter((id) => !markerTaskIds.includes(id));
      const parts: string[] = [];
      if (missing.length > 0) parts.push(`marker task(s) missing from mapping: ${missing.join(", ")}`);
      if (extra.length > 0) parts.push(`mapping task(s) outside the live marker group: ${extra.join(", ")}`);
      if (cancelledIds.length > 0) {
        parts.push(`cancelled marker task(s) excluded from the comparison: ${cancelledIds.join(", ")}`);
      }
      findings.push({
        ...base,
        reason: "incomplete_mapping",
        detail: parts.join("; ") || "mapping task set differs from the marker group",
      });
    }
  }

  return { findings, ignoredDeadGroups };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function guardMessage(findings: readonly PartialFinding[]): string {
  const described = findings
    .map(
      (finding) =>
        `plan ${finding.hash16} tasks [${finding.markerTaskIds.join(", ")}] (${finding.reason}${finding.detail ? `: ${finding.detail}` : ""})`,
    )
    .join("; ");
  const doneNote = findings.some((finding) => finding.doneMarkerIds.length > 0)
    ? " A done marker is present: cancel from done is impossible and this hash stays locked — " +
      "use a new team (новая команда, --team-add)."
    : "";
  return (
    `partial fanout-c1 plan set(s) detected before any claim: ${described}. ` +
    "First action: rerun the adapter — run --board-from-plan <plan.json> --team-name <name> — so it recovers " +
    "the set or reports stale-partial. If the adapter refuses because fanout.implement.mode is not \"C1\", " +
    "enable fanout.implement.mode=\"C1\" and rerun the adapter, or cancel the marker tasks of the set " +
    "(--board-task cancel) to close the group." +
    doneNote
  );
}

/**
 * Shell over `findPartialPlanSets`: list the team's tasks and read its
 * mapping files, then render the verdict. Any read failure is a refusal
 * (fail-closed), never a thrown error and never a silent pass.
 */
export function detectPartialPlanSet(
  board: Board,
  input: { projectDir: string; teamId: string },
): PartialVerdict {
  let tasks: BoardTask[];
  let read: TeamMappingsRead;
  try {
    tasks = listTeamTasks(board, input.teamId);
    read = readTeamMappings(input.projectDir, input.teamId);
  } catch (error) {
    const finding: PartialFinding = {
      hash16: "",
      markerTaskIds: [],
      doneMarkerIds: [],
      reason: "invalid_mapping",
      detail: `cannot inspect the plan sets of team ${input.teamId}: ${describeError(error)}`,
    };
    return { ok: false, findings: [finding], message: guardMessage([finding]) };
  }
  const { findings, ignoredDeadGroups } = findPartialPlanSets(tasks, read);
  if (findings.length === 0) return { ok: true, ignoredDeadGroups };
  return { ok: false, findings, message: guardMessage(findings) };
}
