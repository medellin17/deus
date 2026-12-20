import fs from "node:fs";
import path from "node:path";

/**
 * One run per project, whatever kind it is: a coding team and a pipeline both
 * write the same worktree, the same `.deus/worktrees` and the same git index.
 *
 * The lock is advisory: an agent with a shell can delete it. It protects
 * against two runs started by mistake, not against a malicious one.
 *
 * The same primitive also guards a single card's read-modify-write. It is
 * generic over the payload: `run.lock` carries `{pid, runId, kind}`, a card
 * lock carries its own fields. Everything else (atomic create, stale
 * takeover, owner-only release) is shared.
 */

export type RunKind = "team" | "pipeline" | "swarm" | "fanout" | "prune" | "conduct";

export interface RunLockOwner {
  pid?: number;
  runId?: string;
  kind?: string;
  [extra: string]: unknown;
}

export interface RunLock {
  runId: string;
  kind: RunKind;
  /** True when a dead run's lock was taken over: a run died in this project. */
  tookOverStale: boolean;
  release(): void;
}

export class RunBusyError extends Error {
  readonly code = "run_busy";

  constructor(
    readonly owner: RunLockOwner,
    message: string,
  ) {
    super(message);
    this.name = "RunBusyError";
  }
}

const LOCK_FILE = "run.lock";
/** Durable note that a run died here, so the next run can act on it. */
const CRASH_FILE = "crashed-run.json";
const LEGACY_LOCK_FILE = "team.lock";
/** A lock nobody can attribute is stolen only after this pause. */
const UNREADABLE_GRACE_MS = 60_000;

function lockPath(projectDir: string): string {
  return path.join(projectDir, ".deus", LOCK_FILE);
}

export interface LockOwner {
  pid?: number;
  runId?: string;
  kind?: string;
  [extra: string]: unknown;
}

export interface FileLock<T extends LockOwner = LockOwner> {
  owner: T;
  /** True when a dead owner's lock was taken over. */
  tookOverStale: boolean;
  /** Removes the lock only if it still belongs to this owner. */
  release(): void;
}

export interface AcquireFileLockOptions<T extends LockOwner> {
  /**
   * Builds the error thrown when the lock is held by a live owner (or by an
   * owner that cannot be attributed while it is too young to steal).
   */
  createBusyError(owner: T | undefined, file: string): Error;
  /**
   * Total time to wait for a live owner to release before giving up. Zero
   * (the default) means "do not wait": the caller gets a busy error at once.
   */
  waitMs?: number;
  /** Sleep between attempts while a readable owner is alive. Default 25 ms. */
  pollMs?: number;
  /** How long a readable-but-unattributable lock is respected. Default 60 s. */
  unreadableGraceMs?: number;
  /**
   * Turns a parsed JSON object into a typed owner or `"ambiguous"`. Ambiguous
   * owners fail closed: they are never taken over. The default keeps known
   * fields and ignores the rest.
   */
  classify?(raw: Record<string, unknown>): T | "ambiguous";
  /**
   * Fail immediately instead of waiting when the owner is this process, so a
   * nested acquire reports busy rather than deadlocking on itself.
   */
  rejectImmediately?(owner: T): boolean;
  /** A dead owner whose lock was taken over. */
  onTakeover?(owner: T | undefined): void;
  /** Owner comparison used by `release`; only the owner may remove the file. */
  sameOwner?(disk: T, mine: T): boolean;
}

type RawOwner =
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "readable"; raw: Record<string, unknown> };

function readRawOwner(file: string): RawOwner {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "unreadable" };
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { state: "unreadable" };
    }
    return { state: "readable", raw: raw as Record<string, unknown> };
  } catch {
    return { state: "unreadable" };
  }
}

function extractOwner(raw: Record<string, unknown>): LockOwner {
  const owner: LockOwner = { ...raw };
  if (typeof raw.pid !== "number") delete owner.pid;
  if (typeof raw.runId !== "string") delete owner.runId;
  if (typeof raw.kind !== "string") delete owner.kind;
  return owner;
}

function readOwner(file: string): RunLockOwner | undefined {
  const raw = readRawOwner(file);
  if (raw.state === "missing") return undefined;
  if (raw.state === "unreadable") return {};
  return extractOwner(raw.raw);
}

function ageMs(file: string): number | undefined {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * `ESRCH` means the process is gone. `EPERM` means it exists but belongs to
 * someone else, which is still alive. Anything unexpected is treated as alive:
 * stealing a lock we do not understand is worse than refusing to start.
 */
export function isAlive(
  pid: number,
  kill: (pid: number, signal: 0) => void = (target, signal) => {
    process.kill(target, signal);
  },
): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function describe(owner: RunLockOwner, file: string): string {
  const pid = owner.pid ?? "?";
  const run = owner.runId ?? "?";
  const kind = owner.kind ? ` ${owner.kind}` : "";
  return (
    `another run is active${kind} (pid ${pid}, run ${run}). ` +
    `If that process is gone, delete ${file} and retry.`
  );
}

/**
 * Creates the lock. The payload is written to a private file first and then
 * hard-linked into place, so the lock is never visible while empty: a crash
 * cannot leave a lock that says nothing about its owner.
 */
function tryCreate(file: string, payload: string): boolean {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, payload, { encoding: "utf-8" });
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EACCES") {
      throw new Error(
        `cannot create ${file}: ${(error as Error).message} ` +
          "(the project lock uses hard links; is the filesystem local?)",
      );
    }
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

interface StealResult<T> {
  stolen: boolean;
  /** Owner seen in the moved file when it turned out to be alive. */
  aliveOwner?: T;
}

/**
 * Removes a stale lock. `rename` is the compare-and-swap we need: exactly one
 * contender moves the file, everybody else gets ENOENT. The moved file is
 * checked again, because its owner may have changed between our read and the
 * rename; if it turns out to be alive (or ambiguous), it is put back.
 */
function stealFile<T extends LockOwner>(
  file: string,
  classify: (raw: Record<string, unknown>) => T | "ambiguous",
  isOwnerAlive: (owner: T) => boolean,
): StealResult<T> {
  const grave = `${file}.stale.${process.pid}.${Date.now()}`;
  try {
    fs.renameSync(file, grave);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { stolen: false };
    throw error;
  }

  try {
    const raw = readRawOwner(grave);
    let aliveOwner: T | undefined;
    let mustRestore = false;
    if (raw.state === "readable") {
      const classified = classify(raw.raw);
      if (classified !== "ambiguous" && isOwnerAlive(classified)) {
        aliveOwner = classified;
        mustRestore = true;
      } else if (classified === "ambiguous") {
        // We raced with a writer; do not destroy a lock we cannot attribute.
        mustRestore = true;
      }
    }
    if (mustRestore) {
      // Put it back unless a newer lock already exists.
      try {
        fs.linkSync(grave, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return { stolen: false, aliveOwner };
    }
    return { stolen: true };
  } finally {
    fs.rmSync(grave, { force: true });
  }
}

/** Synchronous sleep: this module is used from synchronous call sites. */
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/**
 * Generic advisory file lock. Creates `file` atomically from `owner`, waits a
 * bounded time for a live owner, and takes over a dead one. One writer wins a
 * stale takeover because only `rename` can move the file.
 */
export function acquireFileLock<T extends LockOwner>(
  file: string,
  owner: T,
  options: AcquireFileLockOptions<T>,
): FileLock<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = `${JSON.stringify(owner)}\n`;
  const graceMs = options.unreadableGraceMs ?? UNREADABLE_GRACE_MS;
  const waitMs = options.waitMs ?? 0;
  const pollMs = Math.max(1, options.pollMs ?? 25);
  const deadline = Date.now() + waitMs;
  const classify = options.classify ?? ((raw: Record<string, unknown>) => extractOwner(raw) as T);
  const isOwnerAlive = (candidate: T): boolean =>
    typeof candidate.pid === "number" && isAlive(candidate.pid);
  const sameOwner =
    options.sameOwner ??
    ((disk: T, mine: T): boolean =>
      disk.pid === mine.pid && disk.runId === mine.runId && disk.kind === mine.kind);

  let tookOverStale = false;

  for (let spin = 0; spin < 10_000; spin++) {
    if (tryCreate(file, payload)) {
      return {
        owner,
        tookOverStale,
        release: () => releaseFile(file, owner, classify, sameOwner),
      };
    }

    const raw = readRawOwner(file);
    if (raw.state === "missing") continue; // vanished; try to create again

    if (raw.state === "unreadable") {
      const age = ageMs(file);
      if (age !== undefined && age < graceMs) {
        throw options.createBusyError(undefined, file);
      }
      const result = stealFile(file, classify, isOwnerAlive);
      if (result.stolen) {
        tookOverStale = true;
        options.onTakeover?.(undefined);
      } else if (result.aliveOwner !== undefined) {
        throw options.createBusyError(result.aliveOwner, file);
      }
      continue;
    }

    const classified = classify(raw.raw);
    if (classified === "ambiguous" || typeof classified.pid !== "number") {
      // A parseable file that cannot be attributed to a process: respect it
      // for the grace period, then take it over. If the shape is actively
      // ambiguous, `classify` said so and we fail closed.
      if (classified === "ambiguous") {
        throw options.createBusyError(undefined, file);
      }
      const age = ageMs(file);
      if (age !== undefined && age < graceMs) {
        throw options.createBusyError(undefined, file);
      }
      const result = stealFile(file, classify, isOwnerAlive);
      if (result.stolen) {
        tookOverStale = true;
        options.onTakeover?.(classified);
      } else if (result.aliveOwner !== undefined) {
        throw options.createBusyError(result.aliveOwner, file);
      }
      continue;
    }

    if (options.rejectImmediately?.(classified)) {
      throw options.createBusyError(classified, file);
    }

    if (isOwnerAlive(classified)) {
      const remaining = deadline - Date.now();
      if (waitMs > 0 && remaining > 0) {
        sleepSync(Math.min(pollMs, remaining));
        continue;
      }
      throw options.createBusyError(classified, file);
    }

    const result = stealFile(file, classify, isOwnerAlive);
    if (result.stolen) {
      tookOverStale = true;
      options.onTakeover?.(classified);
    } else if (result.aliveOwner !== undefined) {
      throw options.createBusyError(result.aliveOwner, file);
    }
  }

  throw options.createBusyError(undefined, file);
}

function releaseFile<T extends LockOwner>(
  file: string,
  mine: T,
  classify: (raw: Record<string, unknown>) => T | "ambiguous",
  sameOwner: (disk: T, mine: T) => boolean,
): void {
  const raw = readRawOwner(file);
  if (raw.state !== "readable") return;
  const disk = classify(raw.raw);
  // Only the owner may release: a lock taken over by a newer run stays intact.
  if (disk === "ambiguous" || !sameOwner(disk, mine)) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Nothing to release.
  }
}

/** A lock left by the previous version of the tool must still be respected. */
function legacyOwner(projectDir: string): RunLockOwner | undefined {
  const file = path.join(projectDir, ".deus", LEGACY_LOCK_FILE);
  const owner = readOwner(file);
  if (owner !== undefined && typeof owner.pid === "number" && isAlive(owner.pid)) {
    return owner;
  }
  return undefined;
}

export function acquireProjectLock(
  projectDir: string,
  runId: string,
  kind: RunKind,
): RunLock {
  const dir = path.join(projectDir, ".deus");
  fs.mkdirSync(dir, { recursive: true });
  const file = lockPath(projectDir);
  const owner: RunLockOwner = { pid: process.pid, runId, kind };

  const legacy = legacyOwner(projectDir);
  if (legacy !== undefined) {
    throw new RunBusyError(legacy, describe(legacy, path.join(dir, LEGACY_LOCK_FILE)));
  }

  const lock = acquireFileLock(file, owner, {
    createBusyError: (held) => {
      const current = held ?? {};
      return new RunBusyError(current, describe(current, file));
    },
    unreadableGraceMs: UNREADABLE_GRACE_MS,
    sameOwner: (disk, mine) => disk.pid === mine.pid && disk.runId === mine.runId,
    onTakeover: (stale) => {
      // The next run may not be the one that notices: a pipeline can take the
      // lock over, and `tookOverStale` dies with its process. Leave a note.
      markCrash(projectDir, stale ?? {});
    },
  });

  return {
    runId,
    kind,
    tookOverStale: lock.tookOverStale,
    release: lock.release,
  };
}

function crashPath(projectDir: string): string {
  return path.join(projectDir, ".deus", CRASH_FILE);
}

function markCrash(projectDir: string, owner: RunLockOwner): void {
  try {
    fs.writeFileSync(
      crashPath(projectDir),
      `${JSON.stringify({ ...owner, detectedAt: new Date().toISOString() })}\n`,
      "utf-8",
    );
  } catch {
    // The note is best effort; the lock itself is what prevents two runs.
  }
}

/**
 * The crash note is project-wide: it is written by whoever steals the lock and
 * survives a pipeline run in between. The reader decides when it is safe to
 * clear it.
 */
export function readCrashMarker(projectDir: string): RunLockOwner | undefined {
  return readOwner(crashPath(projectDir));
}

export function clearCrashMarker(projectDir: string): void {
  try {
    fs.rmSync(crashPath(projectDir), { force: true });
  } catch {
    // Leave it for the next attempt if it cannot be removed.
  }
}

/** Path of the lock file, for diagnostics and tests. */
export function projectLockPath(projectDir: string): string {
  return lockPath(projectDir);
}
