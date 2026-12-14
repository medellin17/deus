/**
 * Pure candidate selector for `--prune` (pilot, card I1): the heart of the
 * retention rules as a function of a snapshot, with no I/O at all.
 *
 * Enumeration (git/board reads) and deletion live on the edges in later
 * cards; adapters build a {@link SelectPruneCandidatesInput} snapshot and
 * this module only classifies it:
 *
 *   candidate  ⇔  valid basis ∧ age > threshold (strictly; exactly at the
 *                 threshold is not a candidate) ∧ not live ∧, for branches,
 *                 `deus/*` ∧ merged into the base branch
 *   protected  ⇔  old enough, valid basis, but live (never deletable)
 *   skipped    ⇔  source error / invalid basis / unusable branch state
 *   absent     ⇔  younger than (or exactly at) the threshold: not old
 *                 enough to classify at all, live or not
 *
 * Fail-closed: when `sourcesOk` is false (any liveness source errored while
 * the snapshot was built) there are no candidates and no protected entries —
 * every snapshot entry is `skipped` with reason `source-error`. An invalid
 * basis (missing, NaN/non-finite, negative, or in the future) is likewise
 * never a candidate: `skipped` with reason `invalid-basis`.
 *
 * All timestamps are milliseconds: `basisTs` and `nowTs` are epoch ms on the
 * same clock, `thresholdMs` is a duration. Basis computation itself (worktree
 * walk, committer date) belongs to the enumeration adapter (card I2); the
 * selector only validates what it is given.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardTask } from "./board.ts";
import { acquireProjectLock } from "./lock.ts";
import { readLeadSession } from "./wake.ts";

export type PruneKind = "worktree" | "branch";

/** One enumerated artifact in the snapshot handed to the selector. */
export interface PruneEntry {
  kind: PruneKind;
  /**
   * Stable identity of the artifact: worktree path for worktrees, branch
   * name for branches. Together with `kind` it forms the live-key (see
   * {@link pruneEntryKey}) and ends up in dry-run listings.
   */
  id: string;
  /**
   * Age basis timestamp (epoch ms), computed by the enumeration adapter.
   * Missing/invalid/future values classify the entry as
   * `skipped(invalid-basis)`, never as a candidate.
   */
  basisTs?: number;
}

export interface SelectPruneCandidatesInput {
  /** Minimum age in ms; a candidate must be strictly older than this. */
  thresholdMs: number;
  /** Snapshot time (epoch ms); the same clock as every `basisTs`. */
  nowTs: number;
  /** Enumerated worktrees and branches. Ids are assumed unique per kind. */
  entries: readonly PruneEntry[];
  /**
   * Keys of live artifacts in {@link pruneEntryKey} format
   * (`"<kind>:<id>"`): anything referenced by a live task or a dependency
   * of one. Built by the enumeration adapter from the board/git checklist.
   */
  liveKeys: ReadonlySet<string>;
  /** Branch names already merged into the base branch (adapter-computed). */
  mergedBranches: ReadonlySet<string>;
  /**
   * False when any liveness source failed while building the snapshot.
   * Fail-closed: no candidates, every entry `skipped(source-error)`.
   */
  sourcesOk: boolean;
}

export interface PruneCandidate {
  kind: PruneKind;
  id: string;
  basisTs: number;
  ageMs: number;
  reason: "old";
}

export interface PruneProtected {
  kind: PruneKind;
  id: string;
  basisTs: number;
  ageMs: number;
  reason: "live";
}

export type PruneSkipReason =
  | "source-error"
  | "invalid-basis"
  | "unmerged"
  | "not-deus-branch";

export interface PruneSkipped {
  kind: PruneKind;
  id: string;
  /** Echoed as given; may be missing/NaN for `invalid-basis` entries. */
  basisTs?: number;
  /** Present only when the basis was valid enough to compute an age. */
  ageMs?: number;
  reason: PruneSkipReason;
}

export interface SelectPruneCandidatesResult {
  candidates: PruneCandidate[];
  protected: PruneProtected[];
  skipped: PruneSkipped[];
}

/** Live-set key for an entry: the one place the key format is defined. */
export function pruneEntryKey(kind: PruneKind, id: string): string {
  return `${kind}:${id}`;
}

function isValidBasis(basisTs: number | undefined, nowTs: number): basisTs is number {
  return (
    typeof basisTs === "number" &&
    Number.isFinite(basisTs) &&
    basisTs >= 0 &&
    basisTs <= nowTs
  );
}

/**
 * Classifies a prune snapshot. Pure: no I/O, no mutation of the input, no
 * deletions — callers (CLI, later adapters) consume the three buckets.
 *
 * Classification order per entry: source gate (all entries) → invalid basis
 * → age gate (absent) → live (protected) → branch scope (`deus/*`) →
 * merged → candidate.
 */
export function selectPruneCandidates(
  input: SelectPruneCandidatesInput,
): SelectPruneCandidatesResult {
  const { thresholdMs, nowTs, entries, liveKeys, mergedBranches, sourcesOk } = input;
  const candidates: PruneCandidate[] = [];
  const protectedEntries: PruneProtected[] = [];
  const skipped: PruneSkipped[] = [];

  if (!sourcesOk) {
    for (const entry of entries) {
      skipped.push({
        kind: entry.kind,
        id: entry.id,
        basisTs: entry.basisTs,
        reason: "source-error",
      });
    }
    return { candidates, protected: protectedEntries, skipped };
  }

  for (const entry of entries) {
    if (!isValidBasis(entry.basisTs, nowTs)) {
      skipped.push({
        kind: entry.kind,
        id: entry.id,
        basisTs: entry.basisTs,
        reason: "invalid-basis",
      });
      continue;
    }

    const ageMs = nowTs - entry.basisTs;
    if (ageMs <= thresholdMs) {
      // Too young to consider — including exactly at the threshold.
      continue;
    }

    if (liveKeys.has(pruneEntryKey(entry.kind, entry.id))) {
      protectedEntries.push({
        kind: entry.kind,
        id: entry.id,
        basisTs: entry.basisTs,
        ageMs,
        reason: "live",
      });
      continue;
    }

    if (entry.kind === "branch") {
      if (!entry.id.startsWith("deus/")) {
        skipped.push({
          kind: entry.kind,
          id: entry.id,
          basisTs: entry.basisTs,
          ageMs,
          reason: "not-deus-branch",
        });
        continue;
      }
      if (!mergedBranches.has(entry.id)) {
        skipped.push({
          kind: entry.kind,
          id: entry.id,
          basisTs: entry.basisTs,
          ageMs,
          reason: "unmerged",
        });
        continue;
      }
    }

    candidates.push({
      kind: entry.kind,
      id: entry.id,
      basisTs: entry.basisTs,
      ageMs,
      reason: "old",
    });
  }

  return { candidates, protected: protectedEntries, skipped };
}

// ---------------------------------------------------------------------------
// Enumeration adapter (card I2): read-only snapshot builder + delete-path
// lock helper. Everything below only reads: git plumbing queries, the board
// opened readonly, stack cards parsed but never written. No deletions here;
// the delete path (later cards) rechecks under {@link withPruneLock}.
// ---------------------------------------------------------------------------

/** Merged base for branch candidates (ADR pin 5): local `master`, never `main`. */
export const PRUNE_BASE_REF = "refs/heads/master";

export type PruneSnapshotSkipReason =
  | "checked-out"
  | "cwd-not-toplevel"
  | "outside-worktree-root";

/**
 * An enumerated object the selector never sees: a branch checked out in some
 * worktree, a worktree registered outside our root, or the cwd guard itself.
 * Kept in the snapshot so dry-run listings can show why it was excluded.
 */
export interface PruneSnapshotSkipped {
  kind?: PruneKind;
  id?: string;
  reason: PruneSnapshotSkipReason;
}

export interface PruneSnapshot {
  /** Entries for {@link selectPruneCandidates}; sorted by kind, then id. */
  entries: PruneEntry[];
  /** Live-set keys in {@link pruneEntryKey} format, from the CP1 checklist. */
  liveKeys: ReadonlySet<string>;
  /** `deus/*` branch names whose tip is an ancestor of {@link PRUNE_BASE_REF}. */
  mergedBranches: ReadonlySet<string>;
  /** False when any liveness source failed; the selector then finds nothing. */
  sourcesOk: boolean;
  skippedExtra: PruneSnapshotSkipped[];
  /**
   * A lead wake file is present. Auxiliary signal only (CP1 checklist, last
   * item): its absence proves nothing and its presence binds no candidate,
   * so it never changes `liveKeys`; later cards may surface it in listings.
   */
  leadWakePresent: boolean;
}

const TERMINAL_BOARD_STATUSES: ReadonlySet<string> = new Set(["done", "cancelled"]);
const TERMINAL_CARD_STATUSES: ReadonlySet<string> = new Set(["succeeded", "cancelled"]);

function gitRun(
  cwd: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function realPathOrResolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function unquotePath(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall through to the raw inner text.
    }
    return raw.slice(1, -1);
  }
  return raw;
}

interface WorktreeRecord {
  path: string;
  bare: boolean;
  locked: boolean;
  branch?: string;
}

function parseWorktreeList(porcelain: string): WorktreeRecord[] {
  const records: WorktreeRecord[] = [];
  let current: WorktreeRecord | undefined;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = {
        path: unquotePath(line.slice("worktree ".length).trim()),
        bare: false,
        locked: false,
      };
      records.push(current);
    } else if (current !== undefined) {
      if (line === "bare") {
        current.bare = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        current.locked = true;
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        current.branch = ref.startsWith("refs/heads/")
          ? ref.slice("refs/heads/".length)
          : ref;
      }
    }
  }
  return records;
}

/**
 * Newest regular-file mtime in the tree (the worktree age basis, ADR pin 4):
 * the walk never follows symlinks (symlink entries are ignored outright, so a
 * dangling link is not an error), skips any entry named `.git` at any depth,
 * and returns `undefined` on the first unreadable entry — a partial maximum
 * would silently understate activity, so any walk error invalidates the basis.
 */
function newestFileMtimeMs(root: string): number | undefined {
  let newest: number | undefined;
  const pending: string[] = [root];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else if (entry.isFile()) {
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(full);
        } catch {
          return undefined;
        }
        if (newest === undefined || stat.mtimeMs > newest) newest = stat.mtimeMs;
      }
    }
  }
  return newest;
}

/** True when following `dependsOn` edges from the task leads back to itself. */
function dependencyReachesItself(
  task: BoardTask,
  byId: ReadonlyMap<string, BoardTask>,
): boolean {
  const seen = new Set<string>();
  const pending: string[] = [...task.dependsOn];
  while (pending.length > 0) {
    const id = pending.pop() as string;
    if (id === task.boardTaskId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const dependency = byId.get(id);
    if (dependency !== undefined && dependency.dependsOnValid) {
      pending.push(...dependency.dependsOn);
    }
  }
  return false;
}

/**
 * Board liveness (CP1 checklist items 1–3 and 6): non-final tasks, unresolved
 * tasks (broken/missing/cyclic dependencies, plus their dependents), live
 * leases, and direct dependencies of those tasks are protected; a protected
 * task binds candidates through its artifacts, its id appearing in a
 * worktree/branch name, and the run part of its execution reference.
 */
function addBoardLiveKeys(
  tasks: readonly BoardTask[],
  entries: readonly PruneEntry[],
  liveKeys: Set<string>,
  nowTs: number,
): void {
  const byId = new Map<string, BoardTask>(tasks.map((task) => [task.boardTaskId, task]));

  const unresolved = new Set<string>();
  for (const task of tasks) {
    if (
      !task.dependsOnValid ||
      task.dependsOn.some((dep) => !byId.has(dep)) ||
      dependencyReachesItself(task, byId)
    ) {
      unresolved.add(task.boardTaskId);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const task of tasks) {
      if (unresolved.has(task.boardTaskId) || !task.dependsOnValid) continue;
      if (task.dependsOn.some((dep) => unresolved.has(dep))) {
        unresolved.add(task.boardTaskId);
        grew = true;
      }
    }
  }

  const core = new Set<string>();
  for (const task of tasks) {
    if (!TERMINAL_BOARD_STATUSES.has(task.status) || unresolved.has(task.boardTaskId)) {
      core.add(task.boardTaskId);
    }
    if (task.leaseUntil !== undefined) {
      const leaseTs = Date.parse(task.leaseUntil);
      if (Number.isFinite(leaseTs) && leaseTs > nowTs) core.add(task.boardTaskId);
    }
  }

  // Reverse dependencies of protected tasks are protected with them,
  // transitively: a protected task shields the whole chain behind it, done
  // leaves included (CP1 checklist item 2 carries no one-hop limit).
  const protectedIds = new Set<string>(core);
  let closureGrew = true;
  while (closureGrew) {
    closureGrew = false;
    for (const id of protectedIds) {
      const task = byId.get(id);
      if (task === undefined || !task.dependsOnValid) continue;
      for (const dep of task.dependsOn) {
        if (byId.has(dep) && !protectedIds.has(dep)) {
          protectedIds.add(dep);
          closureGrew = true;
        }
      }
    }
  }

  const worktreeIds = new Set(
    entries.filter((entry) => entry.kind === "worktree").map((entry) => entry.id),
  );
  for (const id of protectedIds) {
    const task = byId.get(id);
    if (task === undefined) continue;
    for (const artifact of task.artifacts) {
      if (typeof artifact !== "string" || artifact.length === 0) continue;
      if (artifact.startsWith("deus/")) {
        liveKeys.add(pruneEntryKey("branch", artifact));
      }
      const base = path.basename(artifact);
      if (worktreeIds.has(base)) {
        liveKeys.add(pruneEntryKey("worktree", base));
      }
    }
    for (const entry of entries) {
      if (entry.id.includes(task.boardTaskId)) {
        liveKeys.add(pruneEntryKey(entry.kind, entry.id));
      }
    }
    if (task.executionRef !== undefined && task.executionRef.length > 0) {
      const runPart = task.executionRef.split("/")[0] ?? "";
      // A pathologically short run part would match unrelated names.
      if (runPart.length >= 4) {
        for (const entry of entries) {
          if (entry.kind === "worktree" && entry.id.includes(runPart)) {
            liveKeys.add(pruneEntryKey(entry.kind, entry.id));
          }
        }
      }
    }
  }
}

/**
 * Stack-card liveness (CP1 checklist items 4–5): a card that is not in a
 * terminal succeeded/cancelled state protects the worktree and branch it
 * names. A broken or unreadable card fails the source (returns false) and
 * still protects everything its task id names; a missing card in a non-empty
 * task directory is unknown state and protects by task id without failing.
 */
function addCardLiveKeys(
  projectDir: string,
  entries: readonly PruneEntry[],
  liveKeys: Set<string>,
): boolean {
  const runsDir = path.join(projectDir, ".deus", "runs");
  let runDirs: fs.Dirent[];
  try {
    runDirs = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }

  const protectNamed = (taskId: string): void => {
    if (taskId.length === 0) return;
    for (const entry of entries) {
      if (entry.id.includes(taskId)) {
        liveKeys.add(pruneEntryKey(entry.kind, entry.id));
      }
    }
  };

  let ok = true;
  for (const runDir of runDirs) {
    if (runDir.isSymbolicLink() || !runDir.isDirectory()) continue;
    const runPath = path.join(runsDir, runDir.name);
    let taskDirs: fs.Dirent[];
    try {
      taskDirs = fs.readdirSync(runPath, { withFileTypes: true });
    } catch {
      ok = false;
      continue;
    }
    for (const taskDir of taskDirs) {
      if (taskDir.isSymbolicLink() || !taskDir.isDirectory()) continue;
      const taskId = taskDir.name;
      const dirPath = path.join(runPath, taskId);
      let raw: string;
      try {
        raw = fs.readFileSync(path.join(dirPath, "card.json"), "utf-8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          let names: string[];
          try {
            names = fs.readdirSync(dirPath);
          } catch {
            ok = false;
            continue;
          }
          if (names.length > 0) protectNamed(taskId);
        } else {
          ok = false;
          protectNamed(taskId);
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        ok = false;
        protectNamed(taskId);
        continue;
      }
      const card =
        typeof parsed === "object" && parsed !== null
          ? (parsed as Record<string, unknown>)
          : undefined;
      const status = card?.status;
      if (card === undefined || typeof status !== "string" || status.length === 0) {
        ok = false;
        protectNamed(taskId);
        continue;
      }
      if (TERMINAL_CARD_STATUSES.has(status)) continue;
      protectNamed(taskId);
      if (typeof card.worktree === "string" && card.worktree.length > 0) {
        liveKeys.add(pruneEntryKey("worktree", path.basename(card.worktree)));
      }
      if (typeof card.worktreeBranch === "string" && card.worktreeBranch.startsWith("deus/")) {
        liveKeys.add(pruneEntryKey("branch", card.worktreeBranch));
      }
    }
  }
  return ok;
}

function cwdNotToplevelSnapshot(): PruneSnapshot {
  return {
    entries: [],
    liveKeys: new Set<string>(),
    mergedBranches: new Set<string>(),
    sourcesOk: false,
    skippedExtra: [{ reason: "cwd-not-toplevel" }],
    leadWakePresent: false,
  };
}

/**
 * Builds a read-only prune snapshot for `projectDir` (card I2): enumerates
 * worktrees under `.deus/worktrees` and local `deus/*` branches, computes age
 * bases and merged-into-master flags, and derives live keys from the board
 * (readonly), stack cards and the lead wake file. Never takes the project
 * lock and never creates `.deus`; any source failure fails closed
 * (`sourcesOk=false`, so the selector yields no candidates).
 *
 * Root guard: `projectDir` counts as the project root only when its real path
 * equals the repository toplevel's real path; otherwise the snapshot is a
 * single `cwd-not-toplevel` marker with no entries.
 */
export function buildPruneSnapshot(projectDir: string): PruneSnapshot {
  const top = gitRun(projectDir, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || top.stdout.trim().length === 0) {
    return cwdNotToplevelSnapshot();
  }
  const toplevelReal = realPathOrResolve(top.stdout.trim());
  if (realPathOrResolve(projectDir) !== toplevelReal) {
    return cwdNotToplevelSnapshot();
  }

  let sourcesOk = true;
  const entries: PruneEntry[] = [];
  const skippedExtra: PruneSnapshotSkipped[] = [];
  const liveKeys = new Set<string>();
  const mergedBranches = new Set<string>();

  let worktreesRootReal: string | undefined;
  try {
    worktreesRootReal = fs.realpathSync(path.join(projectDir, ".deus", "worktrees"));
  } catch {
    worktreesRootReal = undefined;
  }

  const checkedOutBranches = new Set<string>();
  const worktreeList = gitRun(projectDir, ["worktree", "list", "--porcelain"]);
  if (worktreeList.status !== 0) {
    sourcesOk = false;
  } else {
    for (const record of parseWorktreeList(worktreeList.stdout)) {
      if (record.bare) continue;
      if (record.branch !== undefined) checkedOutBranches.add(record.branch);
      let real: string | undefined;
      try {
        real = fs.realpathSync(record.path);
      } catch {
        real = undefined;
      }
      if (real !== undefined && real === toplevelReal) continue;
      if (
        real === undefined ||
        worktreesRootReal === undefined ||
        !isInsideRoot(worktreesRootReal, real)
      ) {
        skippedExtra.push({
          kind: "worktree",
          id: path.basename(record.path),
          reason: "outside-worktree-root",
        });
        continue;
      }
      entries.push({
        kind: "worktree",
        id: path.basename(record.path),
        basisTs: newestFileMtimeMs(real),
      });
    }
  }

  const baseOk =
    gitRun(projectDir, ["rev-parse", "--verify", "--quiet", `${PRUNE_BASE_REF}^{commit}`])
      .status === 0;
  if (!baseOk) sourcesOk = false;
  const refs = gitRun(projectDir, [
    "for-each-ref",
    "--format=%(refname)\t%(committerdate:unix)",
    "refs/heads/",
  ]);
  if (refs.status !== 0) {
    sourcesOk = false;
  } else {
    for (const line of refs.stdout.split("\n")) {
      if (line.length === 0) continue;
      const tab = line.indexOf("\t");
      const refname = tab >= 0 ? line.slice(0, tab) : line;
      const name = refname.startsWith("refs/heads/")
        ? refname.slice("refs/heads/".length)
        : refname;
      if (!name.startsWith("deus/")) continue;
      if (checkedOutBranches.has(name)) {
        skippedExtra.push({ kind: "branch", id: name, reason: "checked-out" });
        continue;
      }
      const seconds = tab >= 0 ? Number.parseInt(line.slice(tab + 1), 10) : Number.NaN;
      entries.push({
        kind: "branch",
        id: name,
        basisTs: Number.isFinite(seconds) ? seconds * 1000 : undefined,
      });
      if (baseOk) {
        const ancestor = gitRun(projectDir, [
          "merge-base",
          "--is-ancestor",
          `refs/heads/${name}`,
          PRUNE_BASE_REF,
        ]);
        if (ancestor.status === 0) {
          mergedBranches.add(name);
        } else if (ancestor.status !== 1) {
          sourcesOk = false;
        }
      }
    }
  }

  try {
    const board = openBoard(projectDir, { readonly: true });
    try {
      addBoardLiveKeys(board.list(), entries, liveKeys, Date.now());
    } finally {
      board.close();
    }
  } catch {
    sourcesOk = false;
  }

  if (!addCardLiveKeys(projectDir, entries, liveKeys)) {
    sourcesOk = false;
  }

  let leadWakePresent = false;
  try {
    leadWakePresent = readLeadSession(projectDir) !== undefined;
  } catch {
    leadWakePresent = false;
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return { entries, liveKeys, mergedBranches, sourcesOk, skippedExtra, leadWakePresent };
}

/**
 * Runs `fn` under the project lock with kind `prune` (delete path only; the
 * dry-run snapshot never takes it). The lock is always released, including
 * when `fn` throws.
 */
export function withPruneLock<T>(projectDir: string, runId: string, fn: () => T): T {
  const lock = acquireProjectLock(projectDir, runId, "prune");
  try {
    return fn();
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Worktree deletion (card I3): the first mutating prune path. Deletes only
// the listed worktree entries handed in by the caller, and only after every
// per-item precondition below passes at the moment of deletion.
// ---------------------------------------------------------------------------

export interface DeleteListedWorktreesOptions {
  /** Minimum age in ms handed to the fresh selector recheck. */
  thresholdMs: number;
  /** Snapshot time for the recheck; defaults to the current time per item. */
  nowTs?: number;
}

export interface SkippedWorktreeDeletion {
  id: string;
  /**
   * One of: `outside`, `not-registered`, `bare-or-main`, `dirty`,
   * `status-failed`, `detached`, `tip-mismatch`, `locked`, `live`,
   * `changed`, `not-worktree`, `source-error`, or `git-remove-failed: …`
   * with a truncated cause.
   */
  reason: string;
}

export interface DeleteListedWorktreesResult {
  deleted: string[];
  skipped: SkippedWorktreeDeletion[];
  /**
   * True when a fresh snapshot source failed mid-loop: nothing further was
   * deleted and every remaining listed entry is `skipped(source-error)`.
   */
  sourceError: boolean;
}

/**
 * Deletes the listed worktrees (card I3). Caller contract: call this only
 * while holding the project prune lock (via {@link withPruneLock}); this
 * function never takes the lock itself, so the CLI (card I6) recomputes the
 * snapshot and token, then invokes it under the lock. `listed` entries are
 * the dry-run worktree entries (snapshot ids are basenames under
 * `<project>/.deus/worktrees`; absolute ids are accepted as paths too).
 *
 * Before each deletion, in order, any failure is `skipped(reason)` with the
 * worktree untouched and the loop continuing to the next item:
 *  1. the real path is inside the real `<project>/.deus/worktrees` root,
 *     a matching record exists in a fresh `git worktree list --porcelain`,
 *     and it is neither the main worktree nor bare;
 *  2. `git -C <wt> status --porcelain` is empty;
 *  3. HEAD is attached (`symbolic-ref -q HEAD` succeeds; detached is
 *     skipped) and the branch tip equals HEAD;
 *  4. the porcelain record carries no `locked` line;
 *  5. per-item liveness recheck against a fresh snapshot: a source failure
 *     (`sourcesOk=false`) aborts the rest of the loop (see below), a fresh
 *     live key or a fresh selector that no longer yields the entry as a
 *     candidate skips this item (reason `live` resp. `changed`).
 *
 * A source failure during the recheck is not a per-item skip: the loop
 * aborts, `sourceError` is set, the current and every remaining listed
 * entry are reported `skipped(source-error)`, and nothing further is
 * deleted. Object-level state failures (dirty, detached, locked, …) are
 * plain per-item skips and never stop later items.
 *
 * Deletion is one `git worktree remove <path>` call with no extra flags
 * and no filesystem fallback: a git failure is `skipped(git-remove-failed)`
 * with the truncated cause, never a retry by other means.
 */
export function deleteListedWorktrees(
  projectDir: string,
  listed: readonly PruneEntry[],
  options: DeleteListedWorktreesOptions,
): DeleteListedWorktreesResult {
  const deleted: string[] = [];
  const skipped: SkippedWorktreeDeletion[] = [];
  let sourceError = false;

  const worktreesRootReal = realPathOrResolve(path.join(projectDir, ".deus", "worktrees"));
  const projectReal = realPathOrResolve(projectDir);

  const abortFrom = (index: number): void => {
    sourceError = true;
    for (let rest = index; rest < listed.length; rest += 1) {
      skipped.push({ id: (listed[rest] as PruneEntry).id, reason: "source-error" });
    }
  };

  for (let index = 0; index < listed.length; index += 1) {
    const entry = listed[index] as PruneEntry;
    const skip = (reason: string): void => {
      skipped.push({ id: entry.id, reason });
    };

    if (entry.kind !== "worktree") {
      skip("not-worktree");
      continue;
    }

    const candidatePath = path.isAbsolute(entry.id)
      ? entry.id
      : path.join(projectDir, ".deus", "worktrees", entry.id);
    let candidateReal: string;
    try {
      candidateReal = fs.realpathSync(candidatePath);
    } catch {
      skip("not-registered");
      continue;
    }

    // (1) Fresh porcelain record, not bare/main, real path inside the root.
    const porcelain = gitRun(projectDir, ["worktree", "list", "--porcelain"]);
    if (porcelain.status !== 0) {
      abortFrom(index);
      break;
    }
    const record = parseWorktreeList(porcelain.stdout).find((candidate) => {
      let recordReal: string | undefined;
      try {
        recordReal = fs.realpathSync(candidate.path);
      } catch {
        recordReal = undefined;
      }
      return (
        recordReal === candidateReal ||
        path.resolve(candidate.path) === path.resolve(candidatePath)
      );
    });
    if (record === undefined) {
      skip("not-registered");
      continue;
    }
    if (record.bare || candidateReal === projectReal) {
      skip("bare-or-main");
      continue;
    }
    if (!isInsideRoot(worktreesRootReal, candidateReal)) {
      skip("outside");
      continue;
    }

    // (2) Clean tree.
    const statusRun = gitRun(candidateReal, ["status", "--porcelain"]);
    if (statusRun.status !== 0) {
      skip("status-failed");
      continue;
    }
    if (statusRun.stdout.trim().length > 0) {
      skip("dirty");
      continue;
    }

    // (3) Attached HEAD whose branch tip is HEAD.
    const symRef = gitRun(candidateReal, ["symbolic-ref", "-q", "HEAD"]);
    const ref = symRef.stdout.trim();
    if (symRef.status !== 0 || ref.length === 0) {
      skip("detached");
      continue;
    }
    const headRun = gitRun(candidateReal, ["rev-parse", "HEAD"]);
    const tipRun = gitRun(candidateReal, ["rev-parse", `${ref}^{commit}`]);
    if (
      headRun.status !== 0 ||
      tipRun.status !== 0 ||
      headRun.stdout.trim().length === 0 ||
      headRun.stdout.trim() !== tipRun.stdout.trim()
    ) {
      skip("tip-mismatch");
      continue;
    }

    // (4) Not locked.
    if (record.locked) {
      skip("locked");
      continue;
    }

    // (5) Per-item liveness recheck against a fresh snapshot.
    const fresh = buildPruneSnapshot(projectDir);
    if (!fresh.sourcesOk) {
      abortFrom(index);
      break;
    }
    const baseName = path.basename(candidateReal);
    if (
      fresh.liveKeys.has(pruneEntryKey("worktree", baseName)) ||
      fresh.liveKeys.has(pruneEntryKey("worktree", entry.id))
    ) {
      skip("live");
      continue;
    }
    const selection = selectPruneCandidates({
      thresholdMs: options.thresholdMs,
      nowTs: options.nowTs ?? Date.now(),
      entries: fresh.entries,
      liveKeys: fresh.liveKeys,
      mergedBranches: fresh.mergedBranches,
      sourcesOk: fresh.sourcesOk,
    });
    const stillCandidate = selection.candidates.some(
      (candidate) =>
        candidate.kind === "worktree" &&
        (candidate.id === entry.id || candidate.id === baseName),
    );
    if (!stillCandidate) {
      skip("changed");
      continue;
    }

    const removeRun = gitRun(projectDir, ["worktree", "remove", record.path]);
    if (removeRun.status !== 0) {
      const rawCause = (removeRun.stderr || removeRun.stdout || `exit ${removeRun.status}`)
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      const cause = (rawCause ?? `exit ${removeRun.status}`).slice(0, 200);
      skip(`git-remove-failed: ${cause}`);
      continue;
    }
    deleted.push(entry.id);
  }

  return { deleted, skipped, sourceError };
}

// ---------------------------------------------------------------------------
// Branch deletion (card I4): the second mutating prune path. Deletes only
// the listed local `deus/*` branches handed in by the caller, and only those
// still merged into the base ref at the moment of deletion. Remote refs are
// never touched: the only mutating call is one argv-array
// `git branch -d <name>` per branch, with the safe (refusing unmerged tips)
// form and never a force form.
// ---------------------------------------------------------------------------

export interface DeleteListedBranchesOptions {
  /** Minimum age in ms handed to the fresh selector recheck. */
  thresholdMs: number;
  /** Snapshot time for the recheck; defaults to the current time per item. */
  nowTs?: number;
}

export interface SkippedBranchDeletion {
  id: string;
  /**
   * One of: `not-branch`, `not-found`, `checked-out`, `live`, `unmerged`,
   * `changed`, `source-error`, or `git-delete-failed: …` with a truncated
   * cause.
   */
  reason: string;
}

export interface DeleteListedBranchesResult {
  deleted: string[];
  skipped: SkippedBranchDeletion[];
  /**
   * True when a fresh snapshot source failed mid-loop: nothing further was
   * deleted and every remaining listed entry is `skipped(source-error)`.
   */
  sourceError: boolean;
}

/**
 * Deletes the listed branches (card I4). Caller contract: call this only
 * while holding the project prune lock (via {@link withPruneLock}); this
 * function never takes the lock itself, so the CLI (card I6) recomputes the
 * snapshot and token, then invokes it under the lock. `listedBranches`
 * entries are the dry-run branch entries (snapshot ids are branch names
 * such as `deus/t-done`); bare branch names are accepted too. Only listed
 * branches are ever considered — an unlisted merged branch is untouched.
 *
 * Before each deletion, in order, any failure is `skipped(reason)` with the
 * branch untouched and the loop continuing to the next item:
 *  1. a fresh {@link buildPruneSnapshot} succeeded (`sourcesOk`); a source
 *     failure here aborts the rest of the loop (see below);
 *  2. the branch ref still exists (`not-found`);
 *  3. no fresh `git worktree list --porcelain` record has this branch
 *     checked out (`checked-out`, no deletion attempted);
 *  4. the branch is not live under the fresh snapshot (`live`);
 *  5. the branch tip is an ancestor of {@link PRUNE_BASE_REF} right now,
 *     via a fresh `merge-base --is-ancestor` (`unmerged`);
 *  6. the fresh selector still yields the branch as a candidate
 *     (`changed` covers young-again, non-`deus/*` and any other drift).
 *
 * A source failure during the recheck is not a per-item skip: the loop
 * aborts, `sourceError` is set, the current and every remaining listed
 * entry are reported `skipped(source-error)`, and nothing further is
 * deleted. Object-level state failures (not-found, checked-out, live,
 * unmerged, changed) are plain per-item skips and never stop later items.
 *
 * Deletion is one `git branch -d <name>` call (argv array, no shell) when
 * preconditions pass: a git failure is `skipped(git-delete-failed)` with
 * the truncated cause, never a retry by other means. Remote-tracking and
 * remote refs are never passed to any git call here.
 */
export function deleteListedBranches(
  projectDir: string,
  listedBranches: readonly (PruneEntry | string)[],
  options: DeleteListedBranchesOptions,
): DeleteListedBranchesResult {
  const deleted: string[] = [];
  const skipped: SkippedBranchDeletion[] = [];
  let sourceError = false;

  const ids: string[] = listedBranches.map((item) =>
    typeof item === "string" ? item : item.id,
  );

  const abortFrom = (index: number): void => {
    sourceError = true;
    for (let rest = index; rest < listedBranches.length; rest += 1) {
      skipped.push({ id: ids[rest] as string, reason: "source-error" });
    }
  };

  for (let index = 0; index < listedBranches.length; index += 1) {
    const item = listedBranches[index] as PruneEntry | string;
    const rawId = ids[index] as string;
    const name = rawId.startsWith("refs/heads/")
      ? rawId.slice("refs/heads/".length)
      : rawId;
    const skip = (reason: string): void => {
      skipped.push({ id: rawId, reason });
    };

    if (typeof item !== "string" && item.kind !== "branch") {
      skip("not-branch");
      continue;
    }

    // (1) Fresh snapshot; a source failure aborts the remaining loop.
    const fresh = buildPruneSnapshot(projectDir);
    if (!fresh.sourcesOk) {
      abortFrom(index);
      break;
    }

    // (2) The branch ref still exists.
    const exists = gitRun(projectDir, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${name}`,
    ]);
    if (exists.status !== 0) {
      skip("not-found");
      continue;
    }

    // (3) Not checked out in any registered worktree (fresh porcelain).
    const porcelain = gitRun(projectDir, ["worktree", "list", "--porcelain"]);
    if (porcelain.status !== 0) {
      abortFrom(index);
      break;
    }
    const checkedOut = parseWorktreeList(porcelain.stdout).some(
      (record) => record.branch === name,
    );
    if (checkedOut) {
      skip("checked-out");
      continue;
    }

    // (4) Not live under the fresh snapshot.
    if (fresh.liveKeys.has(pruneEntryKey("branch", name))) {
      skip("live");
      continue;
    }

    // (5) Tip is an ancestor of the base ref right now.
    const ancestor = gitRun(projectDir, [
      "merge-base",
      "--is-ancestor",
      `refs/heads/${name}`,
      PRUNE_BASE_REF,
    ]);
    if (ancestor.status === 1) {
      skip("unmerged");
      continue;
    }
    if (ancestor.status !== 0) {
      skip("unmerged");
      continue;
    }

    // (6) The fresh selector still yields this branch as a candidate.
    const selection = selectPruneCandidates({
      thresholdMs: options.thresholdMs,
      nowTs: options.nowTs ?? Date.now(),
      entries: fresh.entries,
      liveKeys: fresh.liveKeys,
      mergedBranches: fresh.mergedBranches,
      sourcesOk: fresh.sourcesOk,
    });
    const stillCandidate = selection.candidates.some(
      (candidate) => candidate.kind === "branch" && candidate.id === name,
    );
    if (!stillCandidate) {
      skip("changed");
      continue;
    }

    const deleteRun = gitRun(projectDir, ["branch", "-d", name]);
    if (deleteRun.status !== 0) {
      const rawCause = (deleteRun.stderr || deleteRun.stdout || `exit ${deleteRun.status}`)
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      const cause = (rawCause ?? `exit ${deleteRun.status}`).slice(0, 200);
      skip(`git-delete-failed: ${cause}`);
      continue;
    }
    deleted.push(name);
  }

  return { deleted, skipped, sourceError };
}
