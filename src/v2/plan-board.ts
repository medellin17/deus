import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { BoardError, openBoard, type Board, type BoardTask, type Team } from "./board.ts";
import { acquireProjectLock, RunBusyError } from "./lock.ts";
import {
  buildCardTask,
  parseMapping,
  parseMarker,
  planBoardLayout,
  planHashOf,
  serializeMapping,
  type PlanBoardMapping,
} from "./plan-board-core.ts";
import { parseStackPlan, type StackPlan } from "./stack-plan.ts";

/**
 * Shell of the plan-board adapter (PLAN C4): project lock, adapter-set state
 * (§1.1), task creation and best-effort compensation. The CLI calls only
 * `runPlanBoardAdapter`; the crash-guard (C5a) reuses `readTeamMappings`.
 */

export type PlanBoardErrorCode = "invalid_input" | "not_found" | "stale_set" | "run_busy";

export class PlanBoardError extends Error {
  readonly code: PlanBoardErrorCode;

  constructor(code: PlanBoardErrorCode, message: string) {
    super(message);
    this.name = "PlanBoardError";
    this.code = code;
  }
}

export const ADAPTER_ACTOR = "fanout-adapter";

const LIVE_STATUSES = new Set(["backlog", "claimed", "running", "review", "blocked", "awaiting_spec"]);
const CANCELLABLE_MARKER_STATUSES = new Set(["backlog", "cancelled"]);
const MAPPING_FILE_PATTERN = /^[0-9a-f]{64}\.json$/;

function fanoutDir(projectDir: string, teamId: string): string {
  return path.join(projectDir, ".deus", "fanout", teamId);
}

function mappingPath(projectDir: string, teamId: string, planHash: string): string {
  return path.join(fanoutDir(projectDir, teamId), `${planHash}.json`);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// readTeamMappings: the single listing/parse of mapping files (C4, reused by
// the C5a crash-guard). Only `^[0-9a-f]{64}\.json$` files are read; `*.tmp`
// and anything else is ignored. The core `parseMapping` does not check the
// file name, so the stem==planHash obligation lives here: a mismatch lands in
// `problems` with the stem as `hash64`, and `checkAdapterState` fails closed
// on any problem.
// ---------------------------------------------------------------------------

export interface TeamMappingsRead {
  mappings: PlanBoardMapping[];
  problems: { file: string; hash64: string; reason: string }[];
}

export function readTeamMappings(projectDir: string, teamId: string): TeamMappingsRead {
  const dir = fanoutDir(projectDir, teamId);
  const mappings: PlanBoardMapping[] = [];
  const problems: TeamMappingsRead["problems"] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { mappings, problems };
    throw error;
  }
  for (const name of [...names].sort()) {
    if (!MAPPING_FILE_PATTERN.test(name)) continue;
    const hash64 = name.slice(0, 64);
    const file = path.join(dir, name);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      problems.push({ file, hash64, reason: `cannot read mapping file: ${describeError(error)}` });
      continue;
    }
    // Derive the expected values from the file itself: the core parser then
    // validates structure/consistency, and the stem/team checks below pin the
    // file to this team and to its own planHash.
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      problems.push({ file, hash64, reason: `mapping is not valid JSON: ${describeError(error)}` });
      continue;
    }
    const record = typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
    const expected = {
      teamId: typeof record.teamId === "string" && record.teamId.length > 0 ? record.teamId : teamId,
      planHash: typeof record.planHash === "string" ? record.planHash : hash64,
      planFile: typeof record.planFile === "string" && record.planFile.length > 0 ? record.planFile : "plan.json",
    };
    const parsed = parseMapping(text, expected);
    if (!parsed.ok) {
      problems.push({ file, hash64, reason: parsed.reason });
      continue;
    }
    if (parsed.mapping.planHash !== hash64) {
      problems.push({
        file,
        hash64,
        reason: `mapping file name ${hash64}.json does not match mapping.planHash ${parsed.mapping.planHash}`,
      });
      continue;
    }
    if (parsed.mapping.teamId !== teamId) {
      problems.push({
        file,
        hash64,
        reason: `mapping.teamId ${parsed.mapping.teamId} does not match expected team ${teamId}`,
      });
      continue;
    }
    mappings.push(parsed.mapping);
  }
  return { mappings, problems };
}

// ---------------------------------------------------------------------------
// checkAdapterState: §1.1 table, evaluated under the project lock before the
// first board write. Rows are checked top-down; first match wins.
// ---------------------------------------------------------------------------

export interface AdapterState {
  action: "create" | "recover";
  team: Team;
  cancelTaskIds: string[]; // marker-backlog этого hash
}

export function checkAdapterState(board: Board, input: {
  projectDir: string; teamId: string; planHash: string; planFile: string;
}): AdapterState {
  const team = board.getTeam(input.teamId);
  if (team === undefined) {
    throw new PlanBoardError(
      "not_found",
      `team not found: ${input.teamId}; create it with --team-add first`,
    );
  }
  if (team.status !== "active") {
    throw new PlanBoardError(
      "invalid_input",
      `team ${team.name} (${team.teamId}) is ${team.status}: a closed team cannot receive a new plan set`,
    );
  }

  const { mappings, problems } = readTeamMappings(input.projectDir, input.teamId);
  if (problems.length > 0) {
    const detail = problems.map((problem) => `${problem.file}: ${problem.reason}`).join("; ");
    throw new PlanBoardError(
      "invalid_input",
      `corrupt or mismatched mapping file(s): ${detail}; delete or fix the file(s) after inspecting them, then retry`,
    );
  }

  // §1.4(12): every mapped task must reconcile with the board.
  for (const mapping of mappings) {
    const file = mappingPath(input.projectDir, input.teamId, mapping.planHash);
    for (const ref of mapping.tasks) {
      const task = board.getTask(ref.taskId);
      if (task === undefined) {
        throw new PlanBoardError("invalid_input", `${file}: taskId ${ref.taskId} (card ${ref.cardId}) is not on the board`);
      }
      if (task.teamId !== input.teamId) {
        throw new PlanBoardError("invalid_input", `${file}: task ${ref.taskId} belongs to team ${task.teamId}, not ${input.teamId}`);
      }
      if (task.flow !== "session") {
        throw new PlanBoardError("invalid_input", `${file}: task ${ref.taskId} has flow ${task.flow}, expected session`);
      }
      const marker = parseMarker(task.goal);
      if (marker === undefined) {
        throw new PlanBoardError("invalid_input", `${file}: task ${ref.taskId} has no fanout-c1 marker`);
      }
      if (marker.cardId !== ref.cardId) {
        throw new PlanBoardError("invalid_input", `${file}: task ${ref.taskId} marker card ${marker.cardId} does not match mapping card ${ref.cardId}`);
      }
      if (marker.planHash16 !== mapping.planHash.slice(0, 16)) {
        throw new PlanBoardError("invalid_input", `${file}: task ${ref.taskId} marker plan ${marker.planHash16} does not match mapping planHash ${mapping.planHash}`);
      }
    }
  }

  // Marker groups of any hash (crash before the mapping was written).
  const markerGroups = new Map<string, BoardTask[]>();
  for (const task of board.list({ teamId: input.teamId })) {
    const marker = parseMarker(task.goal);
    if (marker === undefined) continue;
    if (task.flow !== "session") {
      throw new PlanBoardError(
        "invalid_input",
        `marker task ${task.boardTaskId} (card ${marker.cardId}, plan ${marker.planHash16}) has flow ${task.flow}, expected session`,
      );
    }
    const group = markerGroups.get(marker.planHash16) ?? [];
    group.push(task);
    markerGroups.set(marker.planHash16, group);
  }

  const ownHash16 = input.planHash.slice(0, 16);

  // Row 1: `created` — a mapping of this hash already exists.
  if (mappings.some((mapping) => mapping.planHash === input.planHash)) {
    throw new PlanBoardError(
      "invalid_input",
      `plan ${input.planHash} was already created for team ${team.name} (${team.teamId}); refusing a second run with the same hash`,
    );
  }

  // Foreign sets: tasks of other-hash mappings plus other-hash marker groups.
  const foreignTasks = new Map<string, BoardTask>();
  const pinnedHashes = new Set<string>();
  for (const mapping of mappings) {
    if (mapping.planHash === input.planHash) continue;
    pinnedHashes.add(mapping.planHash);
    for (const ref of mapping.tasks) {
      const task = board.getTask(ref.taskId);
      if (task !== undefined) foreignTasks.set(task.boardTaskId, task);
    }
  }
  for (const [hash16, group] of markerGroups) {
    if (hash16 === ownHash16) continue;
    pinnedHashes.add(hash16);
    for (const task of group) foreignTasks.set(task.boardTaskId, task);
  }
  const foreign = [...foreignTasks.values()];
  const liveForeign = foreign.filter((task) => LIVE_STATUSES.has(task.status));
  const doneForeign = foreign.filter((task) => task.status === "done");
  const pinned = [...pinnedHashes].join(", ") || ownHash16;

  // Row 2: `stale-live` — a live task in any foreign set.
  if (liveForeign.length > 0) {
    throw new PlanBoardError(
      "invalid_input",
      `stale-live: plan ${pinned} pinned for team ${team.name} (${team.teamId}) has ${liveForeign.length} live task(s): ${liveForeign.map((t) => t.boardTaskId).join(", ")}; cancel them (lead/cancel) before creating plan ${input.planHash}`,
    );
  }

  const ownMarkers = markerGroups.get(ownHash16) ?? [];
  if (ownMarkers.length > 0) {
    // Foreign `done` outranks recovery (§1.1 note below the table).
    if (doneForeign.length > 0) {
      throw new PlanBoardError(
        "stale_set",
        `stale-terminal: plan ${pinned} for team ${team.name} (${team.teamId}) has done task(s): ${doneForeign.map((t) => t.boardTaskId).join(", ")}; cancel from done is impossible, so plan ${input.planHash} cannot supersede it — use a new team (--team-add)`,
      );
    }
    // Row 3: `recover` — all own markers backlog/cancelled, no foreign done.
    const unrecoverable = ownMarkers.filter((task) => !CANCELLABLE_MARKER_STATUSES.has(task.status));
    if (unrecoverable.length === 0) {
      return {
        action: "recover",
        team,
        cancelTaskIds: ownMarkers.filter((task) => task.status === "backlog").map((task) => task.boardTaskId),
      };
    }
    // Row 4: `stale-partial`.
    const doneOwn = ownMarkers.filter((task) => task.status === "done");
    if (doneOwn.length > 0) {
      throw new PlanBoardError(
        "stale_set",
        `stale-partial: marker task(s) of plan ${input.planHash} are done: ${doneOwn.map((t) => t.boardTaskId).join(", ")}; cancel from done is impossible and this hash is locked forever — use a new team (--team-add) to create the set again`,
      );
    }
    throw new PlanBoardError(
      "invalid_input",
      `stale-partial: marker task(s) of plan ${input.planHash} are not backlog/cancelled: ${unrecoverable.map((t) => `${t.boardTaskId} (${t.status})`).join(", ")}; have the lead cancel them, then retry`,
    );
  }

  // Row 5: `stale-terminal` — foreign sets terminal but containing `done`.
  if (doneForeign.length > 0) {
    throw new PlanBoardError(
      "stale_set",
      `stale-terminal: plan ${pinned} for team ${team.name} (${team.teamId}) has done task(s): ${doneForeign.map((t) => t.boardTaskId).join(", ")}; cancel from done is impossible, so the set cannot be superseded by plan ${input.planHash} — use a new team (--team-add)`,
    );
  }

  // Rows 6/7: `superseded` (foreign sets all cancelled) / `absent`.
  return { action: "create", team, cancelTaskIds: [] };
}

// ---------------------------------------------------------------------------
// applyPlanToBoard: recover-cancel, create in plan order, mapping last.
// ---------------------------------------------------------------------------

function assertMaxParallel(maxParallel: number): void {
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 8) {
    throw new PlanBoardError("invalid_input", `maxParallel must be an integer 1..8, got ${maxParallel}`);
  }
}

function writeMappingExclusive(projectDir: string, teamId: string, planHash: string, text: string): string {
  const dir = fanoutDir(projectDir, teamId);
  fs.mkdirSync(dir, { recursive: true });
  const target = mappingPath(projectDir, teamId, planHash);
  const tmp = path.join(dir, `${planHash}.json.tmp-${process.pid}-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, text, { flag: "wx" });
    try {
      fs.linkSync(tmp, target);
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") {
        throw new PlanBoardError("invalid_input", `mapping already exists: ${target}; refusing to overwrite (EEXIST)`);
      }
      throw error;
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // tmp may never have been created.
    }
  }
  return target;
}

export function applyPlanToBoard(board: Board, input: {
  projectDir: string; team: Team; planFile: string; plan: StackPlan;
  planHash: string; maxParallel: number; actor: string;
  action: "create" | "recover"; cancelTaskIds: string[];
}): { mapping: PlanBoardMapping; lines: string[] } {
  assertMaxParallel(input.maxParallel);

  if (input.action === "recover") {
    const failed: string[] = [];
    for (const taskId of input.cancelTaskIds) {
      try {
        board.cancel(taskId, input.actor);
      } catch (error) {
        failed.push(`${taskId}: ${describeError(error)}`);
      }
    }
    if (failed.length > 0) {
      throw new PlanBoardError(
        "invalid_input",
        `recovery cancel failed for marker task(s): ${failed.join(", ")}; no new tasks were created`,
      );
    }
  }

  const layout = planBoardLayout(input.plan);
  const taskIdByCard = new Map<string, string>();
  const created: BoardTask[] = [];
  try {
    for (const card of layout.cards) {
      const snapshot = buildCardTask(card, input.plan, input.planHash);
      const dependsOn = card.effectiveDependsOn.map((depId) => {
        const taskId = taskIdByCard.get(depId);
        if (taskId === undefined) throw new Error(`dependency ${depId} of card ${card.cardId} was not created`);
        return taskId;
      });
      const task = board.createTask({
        teamId: input.team.teamId,
        title: snapshot.title,
        goal: snapshot.goal,
        doneWhen: snapshot.doneWhen,
        flow: "session",
        dependsOn,
        priority: snapshot.priority,
        actor: input.actor,
      });
      taskIdByCard.set(card.cardId, task.boardTaskId);
      created.push(task);
    }

    const mapping: PlanBoardMapping = {
      version: 1,
      team: input.team.name,
      teamId: input.team.teamId,
      planFile: path.basename(input.planFile),
      planHash: input.planHash,
      planGoal: layout.planGoal,
      createdAt: new Date().toISOString(),
      maxParallel: input.maxParallel,
      tasks: layout.cards.map((card) => {
        const ref: PlanBoardMapping["tasks"][number] = {
          cardId: card.cardId,
          taskId: taskIdByCard.get(card.cardId) as string,
          title: input.plan.cards[card.index].title,
          kind: card.kind,
          layer: card.layer,
          dependsOn: [...card.dependsOn],
          serialDependsOn: [...card.serialDependsOn],
        };
        if (card.files !== undefined) ref.files = [...card.files];
        return ref;
      }),
    };

    const target = writeMappingExclusive(
      input.projectDir,
      input.team.teamId,
      input.planHash,
      serializeMapping(mapping),
    );

    const lines = [
      `plan: ${input.planHash}`,
      `team: ${input.team.name} (${input.team.teamId})`,
      `mapping: ${target}`,
      ...layout.cards.map((card) =>
        `  ${card.cardId} -> ${taskIdByCard.get(card.cardId)} layer=${card.layer} kind=${card.kind} files=${card.files?.length ?? 0} depends_on=${card.effectiveDependsOn.length > 0 ? card.effectiveDependsOn.join(",") : "-"}`,
      ),
    ];
    return { mapping, lines };
  } catch (error) {
    // Best-effort compensation: cancel everything created, as ADAPTER_ACTOR.
    const cancelled: string[] = [];
    const failed: { taskId: string; reason: string }[] = [];
    for (const task of created) {
      try {
        board.cancel(task.boardTaskId, ADAPTER_ACTOR);
        cancelled.push(task.boardTaskId);
      } catch (cancelError) {
        failed.push({ taskId: task.boardTaskId, reason: describeError(cancelError) });
      }
    }
    const failedText = failed.length > 0
      ? `; cancel failed: ${failed.map((f) => `${f.taskId} (${f.reason})`).join(", ")}`
      : "";
    throw new PlanBoardError(
      "invalid_input",
      `failed to create plan tasks for ${input.planHash}: ${describeError(error)}; created: [${created.map((t) => t.boardTaskId).join(", ")}]; cancelled: [${cancelled.join(", ")}]${failedText}; mapping was not written`,
    );
  }
}

// ---------------------------------------------------------------------------
// runPlanBoardAdapter: parse → probe → project lock → check → create →
// mapping. The lock is taken (not probed) across check+create, closing the
// TOCTOU window between two adapters and between adapter and team-run.
// ---------------------------------------------------------------------------

export function runPlanBoardAdapter(input: {
  projectDir: string; teamName: string; planFile: string; maxParallel: number;
  // инъекция для тестов:
  openBoard?: typeof openBoard; acquireLock?: typeof acquireProjectLock;
}): { mapping: PlanBoardMapping; lines: string[] } {
  const open = input.openBoard ?? openBoard;
  const acquire = input.acquireLock ?? acquireProjectLock;

  // 1. Plan bytes/hash/parse — before `.deus` or the board is touched.
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(input.planFile);
  } catch (error) {
    throw new PlanBoardError("invalid_input", `cannot read plan file ${input.planFile}: ${describeError(error)}`);
  }
  const planHash = planHashOf(bytes);
  let plan: StackPlan;
  try {
    plan = parseStackPlan(bytes.toString("utf8"));
  } catch (error) {
    throw new PlanBoardError("invalid_input", `invalid plan file ${input.planFile}: ${describeError(error)}`);
  }
  assertMaxParallel(input.maxParallel);

  let board: Board | undefined;
  let lock: ReturnType<typeof acquireProjectLock> | undefined;
  try {
    // 2. Read-only probe; the handle closes before the writable open.
    let probe: Board;
    try {
      probe = open(input.projectDir, { readonly: true });
    } catch (error) {
      if (error instanceof BoardError && error.code === "not_found") {
        throw new PlanBoardError(
          "not_found",
          `board is not created yet for ${input.projectDir}; create the team with --team-add first`,
        );
      }
      throw error;
    }
    let probed: Team | undefined;
    try {
      probed = probe.getTeamByName(input.teamName);
    } finally {
      probe.close();
    }
    if (probed === undefined) {
      throw new PlanBoardError(
        "not_found",
        `team not found: ${input.teamName}; create it with --team-add first (the adapter never creates a team)`,
      );
    }

    // 3. Project lock for the whole check+create sequence.
    const runId = `fanout-${process.pid}-${Date.now().toString(36)}`;
    try {
      lock = acquire(input.projectDir, runId, "fanout");
    } catch (error) {
      if (error instanceof RunBusyError) {
        throw new PlanBoardError(
          "run_busy",
          `run_busy: project lock is held by ${JSON.stringify(error.owner)}: ${error.message}`,
        );
      }
      throw error;
    }

    // 4+5. Writable board → state check → create (mapping last, in apply).
    board = open(input.projectDir);
    const state = checkAdapterState(board, {
      projectDir: input.projectDir,
      teamId: probed.teamId,
      planHash,
      planFile: path.basename(input.planFile),
    });
    return applyPlanToBoard(board, {
      projectDir: input.projectDir,
      team: state.team,
      planFile: input.planFile,
      plan,
      planHash,
      maxParallel: input.maxParallel,
      actor: ADAPTER_ACTOR,
      action: state.action,
      cancelTaskIds: state.cancelTaskIds,
    });
  } catch (error) {
    if (error instanceof PlanBoardError) throw error;
    if (error instanceof RunBusyError) {
      throw new PlanBoardError(
        "run_busy",
        `run_busy: project lock is held by ${JSON.stringify(error.owner)}: ${error.message}`,
      );
    }
    if (error instanceof BoardError) {
      const code: PlanBoardErrorCode = error.code === "not_found" ? "not_found" : "invalid_input";
      throw new PlanBoardError(code, error.message);
    }
    throw error;
  } finally {
    // 8. Close the board, then release the project lock — in this order.
    try {
      board?.close();
    } finally {
      lock?.release();
    }
  }
}
