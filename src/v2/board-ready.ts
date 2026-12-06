/**
 * One ready predicate for team runs and the board graph.
 *
 * This module is intentionally pure: it never imports the board, the team or
 * SQLite. `selectReadyTasks` and `buildTeamGraph` both feed it the same team
 * task list, so their ready sets and order cannot drift.
 */

/** The fields the ready predicate reads; `status` stays a string on purpose. */
export interface ReadyCandidate {
  id: string;
  /** Ready is an allowlist: `backlog` and an expired `claimed` lease only. */
  status: string;
  dependsOn: readonly string[];
  /** False when `depends_on_json` did not parse into an array of strings. */
  dependsOnValid: boolean;
  leaseUntil?: string;
  priority: number;
  createdAt: string;
}

/** A structural `{ list }` source, so the helper never depends on `Board`. */
export interface TeamTaskSource<T> {
  list(filter: { teamId: string }): T[];
}

/**
 * The single source of team tasks for the ready/planning path: no `limit`, so
 * a board past 1000 tasks sees every task and graph parity holds.
 */
export function listTeamTasks<T>(
  source: TeamTaskSource<T>,
  teamId: string,
): T[] {
  return source.list({ teamId });
}

export function isReady(
  task: ReadyCandidate,
  byId: ReadonlyMap<string, ReadyCandidate>,
  now: number,
): boolean {
  if (!task.dependsOnValid) return false;
  if (!task.dependsOn.every((id) => byId.get(id)?.status === "done")) return false;
  if (task.status === "backlog") return true;
  if (task.status !== "claimed") return false;
  const lease = task.leaseUntil ? Date.parse(task.leaseUntil) : 0;
  return lease <= now;
}

/** Ready order: priority desc, then creation time asc. */
export function sortReady<T extends ReadyCandidate>(tasks: readonly T[]): T[] {
  return [...tasks].sort(
    (left, right) =>
      right.priority - left.priority || left.createdAt.localeCompare(right.createdAt),
  );
}

/**
 * Filters the given candidates through `isReady` and sorts them. Dependencies
 * are resolved against all passed tasks, so callers must pass the whole team
 * list even when only some tasks are of interest.
 */
export function readyTasks<T extends ReadyCandidate>(
  tasks: readonly T[],
  options: { now: number },
): T[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return sortReady(tasks.filter((task) => isReady(task, byId, options.now)));
}
