import fs from "node:fs";

import {
  CardBusyError,
  CardConflictError,
  cardLockPath,
  readCard,
  updateCard,
} from "../../../v2/card-checkpoint.ts";
import { acquireFileLock, type LockOwner } from "../../../v2/lock.ts";

/**
 * Child-process helper for the cross-process card-lock probe.
 *
 * It reads the card snapshot **before** taking the lock, signals `readyPath`,
 * waits for the parent's `goPath`, then calls `updateCard` with the pre-lock
 * hash. The barrier makes both children start their lock race from the same
 * snapshot; without it a later child would simply read the winner's write and
 * serialise, proving nothing.
 *
 * Modes:
 * - `update`: real `updateCard` path, increments `attempt`, records `lastWriter`.
 * - `lock`: raw `acquireFileLock` on the same card lock, reporting takeover.
 */

interface BaseArgs {
  mode: "update" | "lock";
  projectDir: string;
  stackRun: string;
  taskId: string;
  marker: string;
  readyPath: string;
  goPath: string;
  gateTimeoutMs?: number;
  waitMs?: number;
  pollMs?: number;
}

interface UpdateArgs extends BaseArgs {
  mode: "update";
  /** Overrides the pre-lock snapshot hash: simulates a stale caller. */
  expectedFileHash?: string;
}

interface LockArgs extends BaseArgs {
  mode: "lock";
  /** How long the winner holds the lock, so the loser sees it as live. */
  holdMs?: number;
}

type WorkerArgs = UpdateArgs | LockArgs;

interface ProbeOwner extends LockOwner {
  pid: number;
  runId: string;
  kind: "card";
  taskId: string;
  stackRun: string;
  acquiredAt: string;
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms: number): void {
  if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function waitFor(path: string, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${path}`);
    }
    sleep(5);
  }
}

function classifyProbeOwner(
  raw: Record<string, unknown>,
  stackRun: string,
  taskId: string,
): ProbeOwner | "ambiguous" {
  if (raw.kind !== "card" || raw.taskId !== taskId || raw.stackRun !== stackRun) {
    return "ambiguous";
  }
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) {
    return "ambiguous";
  }
  if (typeof raw.runId !== "string" || typeof raw.acquiredAt !== "string") {
    return "ambiguous";
  }
  return {
    ...raw,
    pid: raw.pid,
    runId: raw.runId,
    kind: "card",
    taskId,
    stackRun,
    acquiredAt: raw.acquiredAt,
  };
}

function sameProbeOwner(disk: ProbeOwner, mine: ProbeOwner): boolean {
  return (
    disk.pid === mine.pid &&
    disk.runId === mine.runId &&
    disk.kind === mine.kind &&
    disk.taskId === mine.taskId &&
    disk.stackRun === mine.stackRun
  );
}

function runUpdate(args: UpdateArgs): Record<string, unknown> {
  const snapshot = readCard(args.projectDir, args.stackRun, args.taskId);
  if (snapshot === undefined) {
    return { marker: args.marker, status: "error", message: "card is missing before lock" };
  }

  fs.writeFileSync(args.readyPath, `${process.pid}\n`, "utf-8");
  waitFor(args.goPath, args.gateTimeoutMs ?? 20_000);

  const expectedFileHash = args.expectedFileHash ?? snapshot.fileHash;
  try {
    const result = updateCard(
      args.projectDir,
      args.stackRun,
      args.taskId,
      (card) => ({ ...card, attempt: card.attempt + 1, lastWriter: args.marker }),
      {
        expectedFileHash,
        waitMs: args.waitMs ?? 3_000,
        pollMs: args.pollMs ?? 5,
      },
    );
    return {
      marker: args.marker,
      status: "win",
      attempt: result?.card.attempt,
      lastWriter: result?.card.lastWriter,
    };
  } catch (error) {
    if (error instanceof CardConflictError) {
      return { marker: args.marker, status: "conflict", message: error.message };
    }
    if (error instanceof CardBusyError) {
      return { marker: args.marker, status: "busy", message: error.message };
    }
    return {
      marker: args.marker,
      status: "error",
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function runLock(args: LockArgs): Record<string, unknown> {
  const file = cardLockPath(args.projectDir, args.stackRun, args.taskId);
  const owner: ProbeOwner = {
    pid: process.pid,
    runId: `probe-${process.pid}`,
    kind: "card",
    taskId: args.taskId,
    stackRun: args.stackRun,
    acquiredAt: new Date().toISOString(),
  };

  fs.writeFileSync(args.readyPath, `${process.pid}\n`, "utf-8");
  waitFor(args.goPath, args.gateTimeoutMs ?? 20_000);

  try {
    const lock = acquireFileLock<ProbeOwner>(file, owner, {
      waitMs: args.waitMs ?? 0,
      pollMs: args.pollMs ?? 5,
      unreadableGraceMs: 60_000,
      createBusyError: (held) => {
        const error = new Error(
          held === undefined
            ? "card lock has an owner this process cannot attribute"
            : `card lock held by pid ${held.pid}`,
        );
        error.name = "CardBusyError";
        return error;
      },
      classify: (raw) => classifyProbeOwner(raw, args.stackRun, args.taskId),
      sameOwner: sameProbeOwner,
      rejectImmediately: (held) => held.pid === process.pid,
    });
    const tookOverStale = lock.tookOverStale;
    try {
      sleep(args.holdMs ?? 0);
    } finally {
      lock.release();
    }
    return { marker: args.marker, status: "acquired", tookOverStale };
  } catch (error) {
    if (error instanceof Error && error.name === "CardBusyError") {
      return { marker: args.marker, status: "busy", message: error.message };
    }
    return {
      marker: args.marker,
      status: "error",
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function main(): void {
  const raw = process.argv[2];
  if (raw === undefined) {
    process.stdout.write(`${JSON.stringify({ status: "error", message: "missing args" })}\n`);
    process.exitCode = 1;
    return;
  }
  const args = JSON.parse(raw) as WorkerArgs;
  const result = args.mode === "lock" ? runLock(args) : runUpdate(args);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status === "error") process.exitCode = 1;
}

main();
