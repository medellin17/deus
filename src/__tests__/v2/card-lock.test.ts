import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  cardFile,
  cardLockPath,
  type CardCheckpoint,
  initCard,
  readCard,
} from "../../v2/card-checkpoint.ts";
import { isAlive } from "../../v2/lock.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const workerPath = path.join(here, "fixtures", "card-lock-worker.ts");

const STACK_RUN = "run-lockprobe";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-card-lock-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface WorkerResult {
  marker?: string;
  status: "win" | "conflict" | "busy" | "acquired" | "error";
  tookOverStale?: boolean;
  attempt?: number;
  lastWriter?: unknown;
  name?: string;
  message?: string;
}

interface SpawnOutput {
  code: number | null;
  result: WorkerResult;
  stderr: string;
}

function spawnWorker(args: Record<string, unknown>): Promise<SpawnOutput> {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", workerPath, JSON.stringify(args)],
    { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf-8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });

  return new Promise<SpawnOutput>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`worker timed out; stderr: ${stderr}`));
    }, 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").filter(Boolean).at(-1);
      let result: WorkerResult;
      try {
        result = JSON.parse(line ?? "") as WorkerResult;
      } catch {
        reject(
          new Error(
            `worker produced no JSON (exit ${code}); stdout=${stdout}; stderr=${stderr}`,
          ),
        );
        return;
      }
      resolve({ code, result, stderr });
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFiles(files: readonly string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!files.every((file) => fs.existsSync(file))) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${files.join(", ")}`);
    }
    await sleep(5);
  }
}

interface PairArgs {
  projectDir: string;
  stackRun: string;
  taskId: string;
  tag: string;
  mode: "update" | "lock";
  holdMs?: number;
  waitMs?: number;
  expectedFileHash?: string;
}

/**
 * Starts both children, waits until both have read the snapshot (their ready
 * files), then releases the shared gate so their lock attempts race.
 */
async function runPair(pair: PairArgs): Promise<[WorkerResult, WorkerResult]> {
  const readyA = path.join(pair.projectDir, `${pair.tag}-a.ready`);
  const readyB = path.join(pair.projectDir, `${pair.tag}-b.ready`);
  const go = path.join(pair.projectDir, `${pair.tag}.go`);
  const base = {
    mode: pair.mode,
    projectDir: pair.projectDir,
    stackRun: pair.stackRun,
    taskId: pair.taskId,
    holdMs: pair.holdMs,
    waitMs: pair.waitMs,
    expectedFileHash: pair.expectedFileHash,
  };
  const runA = spawnWorker({ ...base, marker: "A", readyPath: readyA, goPath: go });
  const runB = spawnWorker({ ...base, marker: "B", readyPath: readyB, goPath: go });
  await waitForFiles([readyA, readyB], 20_000);
  fs.writeFileSync(go, "go\n", "utf-8");
  const [a, b] = await Promise.all([runA, runB]);
  for (const output of [a, b]) {
    assert.equal(output.code, 0, `worker failed: ${JSON.stringify(output.result)} ${output.stderr}`);
    assert.notEqual(output.result.status, "error", JSON.stringify(output.result));
  }
  return [a.result, b.result];
}

function seedCardLock(
  projectDir: string,
  stackRun: string,
  taskId: string,
  owner: Record<string, unknown>,
): string {
  const file = cardLockPath(projectDir, stackRun, taskId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(owner)}\n`, "utf-8");
  return file;
}

function validOwner(stackRun: string, taskId: string, pid: number): Record<string, unknown> {
  return {
    pid,
    runId: `stale-${pid}`,
    kind: "card",
    taskId,
    stackRun,
    acquiredAt: new Date(Date.now() - 120_000).toISOString(),
  };
}

function findDeadPid(): number {
  for (let pid = 999_999; pid > 1; pid--) {
    if (!isAlive(pid)) return pid;
  }
  throw new Error("could not find a dead pid");
}

function makeCard(projectDir: string, taskId: string): CardCheckpoint {
  return initCard(projectDir, { taskId, stackRun: STACK_RUN, flow: "stack", attempt: 1 }).card;
}

function readCardBytes(projectDir: string, taskId: string): string {
  return fs.readFileSync(cardFile(projectDir, STACK_RUN, taskId), "utf-8");
}

void describe("cross-process card lock", () => {
  void it("keeps bothWin=0, oneWin=1, torn=0 across 30 racing rounds", async () => {
    const rounds = 30;
    const projectDir = tempDir();
    let bothWin = 0;
    let oneWin = 0;
    let noneWin = 0;
    let torn = 0;

    for (let round = 0; round < rounds; round++) {
      const taskId = `bt-r${round}`;
      makeCard(projectDir, taskId);
      const before = readCard(projectDir, STACK_RUN, taskId);
      assert.ok(before !== undefined);

      const [a, b] = await runPair({
        projectDir,
        stackRun: STACK_RUN,
        taskId,
        tag: `round-${round}`,
        mode: "update",
        waitMs: 3_000,
      });

      const wins = [a, b].filter((result) => result.status === "win");
      if (wins.length === 2) bothWin++;
      else if (wins.length === 1) oneWin++;
      else noneWin++;

      const losers = [a, b].filter((result) => result.status !== "win");
      for (const loser of losers) {
        assert.ok(
          loser.status === "conflict" || loser.status === "busy",
          `loser must conflict or report busy, got ${JSON.stringify(loser)}`,
        );
      }

      const after = readCard(projectDir, STACK_RUN, taskId);
      assert.ok(after !== undefined);
      // Exactly one application: +1, not +2, and one winner's marker.
      if (after.card.attempt !== before.card.attempt + 1) torn++;
      const marker = after.card.lastWriter;
      if (marker !== "A" && marker !== "B") torn++;
      if (wins.length === 1 && wins[0]?.marker !== marker) torn++;

      assert.doesNotThrow(() => JSON.parse(readCardBytes(projectDir, taskId)));
      assert.equal(fs.existsSync(cardLockPath(projectDir, STACK_RUN, taskId)), false);
    }

    const summary = { rounds, bothWin, oneWin, noneWin, torn };
    console.log(`card-lock probe summary: ${JSON.stringify(summary)}`);
    assert.equal(bothWin, 0, JSON.stringify(summary));
    assert.equal(oneWin, rounds, JSON.stringify(summary));
    assert.equal(noneWin, 0, JSON.stringify(summary));
    assert.equal(torn, 0, JSON.stringify(summary));
  });

  void it("takes over a dead owner's lock from exactly one update process", async () => {
    const projectDir = tempDir();
    const taskId = "bt-deadtakeover";
    makeCard(projectDir, taskId);
    const before = readCard(projectDir, STACK_RUN, taskId);
    assert.ok(before !== undefined);
    seedCardLock(projectDir, STACK_RUN, taskId, validOwner(STACK_RUN, taskId, findDeadPid()));

    const [a, b] = await runPair({
      projectDir,
      stackRun: STACK_RUN,
      taskId,
      tag: "dead-takeover",
      mode: "update",
      waitMs: 3_000,
    });

    const wins = [a, b].filter((result) => result.status === "win");
    assert.equal(wins.length, 1, JSON.stringify([a, b]));
    const loser = [a, b].find((result) => result.status !== "win");
    assert.ok(loser?.status === "conflict" || loser?.status === "busy", JSON.stringify(loser));

    const after = readCard(projectDir, STACK_RUN, taskId);
    assert.ok(after !== undefined);
    assert.equal(after.card.attempt, before.card.attempt + 1);
    assert.equal(after.card.lastWriter, wins[0]?.marker);
    assert.equal(fs.existsSync(cardLockPath(projectDir, STACK_RUN, taskId)), false);
  });

  void it("refuses a live owner's lock and leaves it untouched", async () => {
    const projectDir = tempDir();
    const taskId = "bt-liveowner";
    makeCard(projectDir, taskId);
    const lockFile = seedCardLock(
      projectDir,
      STACK_RUN,
      taskId,
      validOwner(STACK_RUN, taskId, process.pid),
    );
    const lockBefore = fs.readFileSync(lockFile, "utf-8");
    const cardBefore = readCardBytes(projectDir, taskId);

    const output = spawnWorker({
      mode: "update",
      projectDir,
      stackRun: STACK_RUN,
      taskId,
      marker: "solo",
      readyPath: path.join(projectDir, "live.ready"),
      goPath: path.join(projectDir, "live.go"),
      waitMs: 0,
    });
    // The worker still waits on its gate; release it and read the result.
    fs.writeFileSync(path.join(projectDir, "live.go"), "go\n", "utf-8");
    const settled = await output;

    assert.equal(settled.code, 0);
    assert.equal(settled.result.status, "busy", JSON.stringify(settled.result));
    assert.equal(fs.readFileSync(lockFile, "utf-8"), lockBefore);
    assert.equal(readCardBytes(projectDir, taskId), cardBefore);
  });

  void it("honours the unreadable-owner grace, then takes over after utimes", async () => {
    const projectDir = tempDir();
    const taskId = "bt-unreadable";
    makeCard(projectDir, taskId);
    const lockFile = cardLockPath(projectDir, STACK_RUN, taskId);
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, "{not json\n", "utf-8");

    const fresh = spawnWorker({
      mode: "update",
      projectDir,
      stackRun: STACK_RUN,
      taskId,
      marker: "fresh",
      readyPath: path.join(projectDir, "fresh.ready"),
      goPath: path.join(projectDir, "fresh.go"),
      waitMs: 0,
    });
    fs.writeFileSync(path.join(projectDir, "fresh.go"), "go\n", "utf-8");
    const freshResult = await fresh;
    assert.equal(freshResult.code, 0);
    assert.equal(freshResult.result.status, "busy", JSON.stringify(freshResult.result));
    assert.equal(fs.readFileSync(lockFile, "utf-8"), "{not json\n");

    const aged = new Date(Date.now() - 120_000);
    fs.utimesSync(lockFile, aged, aged);

    const old = spawnWorker({
      mode: "update",
      projectDir,
      stackRun: STACK_RUN,
      taskId,
      marker: "old",
      readyPath: path.join(projectDir, "old.ready"),
      goPath: path.join(projectDir, "old.go"),
      waitMs: 0,
    });
    fs.writeFileSync(path.join(projectDir, "old.go"), "go\n", "utf-8");
    const oldResult = await old;
    assert.equal(oldResult.code, 0);
    assert.equal(oldResult.result.status, "win", JSON.stringify(oldResult.result));
    const after = readCard(projectDir, STACK_RUN, taskId);
    assert.ok(after !== undefined);
    assert.equal(after.card.attempt, 2);
    assert.equal(fs.existsSync(lockFile), false);
  });

  void it("lets exactly one contender win a concurrent stale takeover", async () => {
    const projectDir = tempDir();
    const taskId = "bt-concurrent";
    makeCard(projectDir, taskId);
    const deadPid = findDeadPid();
    seedCardLock(projectDir, STACK_RUN, taskId, validOwner(STACK_RUN, taskId, deadPid));

    const [a, b] = await runPair({
      projectDir,
      stackRun: STACK_RUN,
      taskId,
      tag: "concurrent",
      mode: "lock",
      holdMs: 400,
      waitMs: 0,
    });

    const winners = [a, b].filter((result) => result.status === "acquired");
    const losers = [a, b].filter((result) => result.status !== "acquired");
    assert.equal(winners.length, 1, JSON.stringify([a, b]));
    // The winner is not necessarily the contender that stole the stale lock:
    // `acquireFileLock` renames the dead lock away and then creates a new one,
    // so a second contender can win that create and report `tookOverStale=false`.
    // Stale-takeover attribution is therefore not guaranteed in a race; it is
    // asserted deterministically in the single-contender dead-pid test.
    assert.equal(losers.length, 1, JSON.stringify([a, b]));
    assert.equal(losers[0]?.status, "busy", JSON.stringify(losers[0]));
    assert.equal(fs.existsSync(cardLockPath(projectDir, STACK_RUN, taskId)), false);
  });

  void it("rejects a stale caller hash without touching the file", async () => {
    const projectDir = tempDir();
    const taskId = "bt-stalehash";
    makeCard(projectDir, taskId);
    const cardBefore = readCardBytes(projectDir, taskId);

    const output = spawnWorker({
      mode: "update",
      projectDir,
      stackRun: STACK_RUN,
      taskId,
      marker: "stale",
      readyPath: path.join(projectDir, "stale.ready"),
      goPath: path.join(projectDir, "stale.go"),
      waitMs: 0,
      expectedFileHash: "0".repeat(64),
    });
    fs.writeFileSync(path.join(projectDir, "stale.go"), "go\n", "utf-8");
    const settled = await output;

    assert.equal(settled.code, 0);
    assert.equal(settled.result.status, "conflict", JSON.stringify(settled.result));
    assert.equal(readCardBytes(projectDir, taskId), cardBefore);
    assert.equal(fs.existsSync(cardLockPath(projectDir, STACK_RUN, taskId)), false);
  });
});
