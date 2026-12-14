import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import Database from "better-sqlite3";

import { openBoard, type Board } from "../../v2/board.ts";
import {
  buildPruneSnapshot,
  deleteListedBranches,
  deleteListedWorktrees,
  pruneEntryKey,
  selectPruneCandidates,
  withPruneLock,
  type PruneEntry,
  type PruneKind,
  type PruneSnapshot,
  type SelectPruneCandidatesInput,
  type SelectPruneCandidatesResult,
} from "../../v2/prune.ts";
import { registerLeadSession } from "../../v2/wake.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;
const THRESHOLD = 30 * DAY_MS;
const OLD = NOW - THRESHOLD - 1000;
const YOUNG = NOW - 1000;

interface RunOverrides {
  thresholdMs?: number;
  nowTs?: number;
  liveKeys?: ReadonlySet<string>;
  mergedBranches?: ReadonlySet<string>;
  sourcesOk?: boolean;
}

function run(entries: readonly PruneEntry[], overrides: RunOverrides = {}): SelectPruneCandidatesResult {
  const input: SelectPruneCandidatesInput = {
    thresholdMs: THRESHOLD,
    nowTs: NOW,
    entries,
    liveKeys: overrides.liveKeys ?? new Set(),
    mergedBranches: overrides.mergedBranches ?? new Set(),
    sourcesOk: overrides.sourcesOk ?? true,
    ...overrides,
  };
  return selectPruneCandidates(input);
}

function worktree(id: string, basisTs?: number): PruneEntry {
  return { kind: "worktree", id, basisTs };
}

function branch(id: string, basisTs?: number): PruneEntry {
  return { kind: "branch", id, basisTs };
}

function liveKey(kind: PruneKind, id: string): string {
  return pruneEntryKey(kind, id);
}

void describe("prune selector: candidates and protected", () => {
  void it("old dead worktree is a candidate", () => {
    const result = run([worktree("/repo/.deus/worktrees/t-old", OLD)]);

    assert.deepEqual(result.candidates, [
      {
        kind: "worktree",
        id: "/repo/.deus/worktrees/t-old",
        basisTs: OLD,
        ageMs: NOW - OLD,
        reason: "old",
      },
    ]);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, []);
  });

  void it("old live worktree is protected, not a candidate", () => {
    const id = "/repo/.deus/worktrees/t-live";
    const result = run([worktree(id, OLD)], {
      liveKeys: new Set([liveKey("worktree", id)]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, [
      { kind: "worktree", id, basisTs: OLD, ageMs: NOW - OLD, reason: "live" },
    ]);
    assert.deepEqual(result.skipped, []);
  });

  void it("live key of one kind does not protect the other kind", () => {
    const result = run(
      [worktree("deus/shared", OLD), branch("deus/shared", OLD)],
      {
        liveKeys: new Set([liveKey("branch", "deus/shared")]),
        mergedBranches: new Set(["deus/shared"]),
      },
    );

    // The branch is live; the worktree with the same raw id is not.
    assert.deepEqual(
      result.candidates.map((c) => `${c.kind}:${c.id}`),
      ["worktree:deus/shared"],
    );
    assert.deepEqual(
      result.protected.map((p) => `${p.kind}:${p.id}`),
      ["branch:deus/shared"],
    );
    assert.deepEqual(result.skipped, []);
  });

  void it("old merged deus branch is a candidate", () => {
    const result = run([branch("deus/t-done", OLD)], {
      mergedBranches: new Set(["deus/t-done"]),
    });

    assert.deepEqual(result.candidates, [
      { kind: "branch", id: "deus/t-done", basisTs: OLD, ageMs: NOW - OLD, reason: "old" },
    ]);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, []);
  });

  void it("old live merged deus branch is protected", () => {
    const result = run([branch("deus/t-live", OLD)], {
      liveKeys: new Set([liveKey("branch", "deus/t-live")]),
      mergedBranches: new Set(["deus/t-live"]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, [
      { kind: "branch", id: "deus/t-live", basisTs: OLD, ageMs: NOW - OLD, reason: "live" },
    ]);
    assert.deepEqual(result.skipped, []);
  });
});

void describe("prune selector: skipped", () => {
  void it("old unmerged deus branch is skipped, never a candidate", () => {
    const result = run([branch("deus/t-wip", OLD)], {
      mergedBranches: new Set(),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, [
      { kind: "branch", id: "deus/t-wip", basisTs: OLD, ageMs: NOW - OLD, reason: "unmerged" },
    ]);
  });

  void it("non-deus branch is not a candidate, even when old, dead and merged", () => {
    const result = run([branch("feature/something", OLD)], {
      mergedBranches: new Set(["feature/something"]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, [
      {
        kind: "branch",
        id: "feature/something",
        basisTs: OLD,
        ageMs: NOW - OLD,
        reason: "not-deus-branch",
      },
    ]);
  });

  void it("future basis is skipped with invalid-basis", () => {
    const result = run([worktree("/repo/.deus/worktrees/t-future", NOW + 1)], {
      mergedBranches: new Set(),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]?.reason, "invalid-basis");
    assert.equal(result.skipped[0]?.basisTs, NOW + 1);
  });

  void it("NaN and missing bases are skipped with invalid-basis", () => {
    const result = run([
      worktree("/repo/.deus/worktrees/t-nan", Number.NaN),
      branch("deus/t-missing"),
    ]);

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(
      result.skipped.map((s) => `${s.id}:${s.reason}`),
      [
        "/repo/.deus/worktrees/t-nan:invalid-basis",
        "deus/t-missing:invalid-basis",
      ],
    );
  });

  void it("sourcesOk=false yields no candidates and every entry skipped(source-error)", () => {
    const entries: PruneEntry[] = [
      worktree("/repo/.deus/worktrees/t-old", OLD),
      worktree("/repo/.deus/worktrees/t-live", OLD),
      branch("deus/t-done", OLD),
      worktree("/repo/.deus/worktrees/t-young", YOUNG),
      branch("deus/t-nobasis"),
    ];
    const result = run(entries, {
      sourcesOk: false,
      liveKeys: new Set([liveKey("worktree", "/repo/.deus/worktrees/t-live")]),
      mergedBranches: new Set(["deus/t-done"]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.equal(result.skipped.length, entries.length);
    assert.deepEqual(
      result.skipped.map((s) => s.reason),
      entries.map(() => "source-error"),
    );
    assert.deepEqual(
      result.skipped.map((s) => s.id),
      entries.map((e) => e.id),
    );
  });
});

void describe("prune selector: age gate", () => {
  void it("young entries are absent from every bucket, live or not", () => {
    const result = run(
      [worktree("/repo/.deus/worktrees/t-young", YOUNG), branch("deus/t-young", YOUNG)],
      {
        liveKeys: new Set([liveKey("worktree", "/repo/.deus/worktrees/t-young")]),
        mergedBranches: new Set(["deus/t-young"]),
      },
    );

    assert.deepEqual(result, { candidates: [], protected: [], skipped: [] });
  });

  void it("age exactly at the threshold is not a candidate", () => {
    const basisTs = NOW - THRESHOLD;
    const result = run([worktree("/repo/.deus/worktrees/t-edge", basisTs)]);

    assert.deepEqual(result, { candidates: [], protected: [], skipped: [] });
  });

  void it("one millisecond past the threshold is a candidate", () => {
    const basisTs = NOW - THRESHOLD - 1;
    const result = run([worktree("/repo/.deus/worktrees/t-edge", basisTs)]);

    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0]?.ageMs, THRESHOLD + 1);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, []);
  });
});

void describe("prune selector: live key format", () => {
  void it("keys are kind-namespaced as <kind>:<id>", () => {
    assert.equal(pruneEntryKey("worktree", "/repo/.deus/worktrees/t-1"), "worktree:/repo/.deus/worktrees/t-1");
    assert.equal(pruneEntryKey("branch", "deus/t-1"), "branch:deus/t-1");
  });
});

// ---------------------------------------------------------------------------
// Snapshot enumeration (card I2): temp git fixtures, board seeded writable
// and closed before the readonly snapshot reads it.
// ---------------------------------------------------------------------------

const fixtureDirs: string[] = [];

after(() => {
  for (const dir of fixtureDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixtureDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fixtureDirs.push(dir);
  return dir;
}

function fixtureGit(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  }).trim();
}

function makeFixtureRepo(): string {
  const dir = fixtureDir("deus-prune-");
  fixtureGit(dir, ["init", "-q", "-b", "master"]);
  fixtureGit(dir, ["config", "user.name", "deus-test"]);
  fixtureGit(dir, ["config", "user.email", "deus@example.com"]);
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n", "utf-8");
  fixtureGit(dir, ["add", "-A"]);
  fixtureGit(dir, ["commit", "-qm", "init"]);
  return dir;
}

const OLD_COMMIT_DATE = "2020-01-02T00:00:00Z";
const OLD_MTIME = new Date("2020-02-01T00:00:00Z");

function commitOnBranch(repo: string, branch: string, fileName: string): void {
  fixtureGit(repo, ["checkout", "-q", "-b", branch, "master"]);
  fs.writeFileSync(path.join(repo, fileName), "x\n", "utf-8");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-qm", branch], {
    GIT_COMMITTER_DATE: OLD_COMMIT_DATE,
    GIT_AUTHOR_DATE: OLD_COMMIT_DATE,
  });
  fixtureGit(repo, ["checkout", "-q", "master"]);
}

function mergedOldBranch(repo: string, branch: string, fileName: string): void {
  commitOnBranch(repo, branch, fileName);
  fixtureGit(repo, ["merge", "-q", "--no-ff", branch, "-m", `merge ${branch}`]);
}

function addFixtureWorktree(repo: string, id: string, branch?: string): string {
  const wtPath = path.join(repo, ".deus", "worktrees", id);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  if (branch !== undefined) {
    fixtureGit(repo, ["worktree", "add", "-q", "-b", branch, wtPath]);
  } else {
    fixtureGit(repo, ["worktree", "add", "-q", "--detach", wtPath, "HEAD"]);
  }
  return wtPath;
}

function ageTree(root: string, when: Date): void {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.isSymbolicLink()) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      ageTree(full, when);
    } else if (entry.isFile()) {
      fs.utimesSync(full, when, when);
    }
  }
}

function seedBoard(repo: string): Board {
  return openBoard(repo);
}

function mainTeamId(board: Board): string {
  const team = board.listTeams().find((item) => item.name === "main");
  assert.ok(team, "the main team should exist");
  return team.teamId;
}

function addTask(board: Board, overrides: { dependsOn?: string[] } = {}): string {
  return board.createTask({
    teamId: mainTeamId(board),
    title: "a task",
    goal: "do the thing",
    actor: "main",
    ...overrides,
  }).boardTaskId;
}

function driveToDone(board: Board, taskId: string, artifacts?: string[]): void {
  const claim = board.claim(taskId, "main");
  assert.ok(claim, "expected to claim the task");
  board.start(taskId, claim.claimToken, `run-t/${taskId}`);
  board.submit(
    taskId,
    claim.claimToken,
    { status: "passed" },
    artifacts === undefined ? { summary: "ok" } : { summary: "ok", artifacts },
  );
  board.accept(taskId, "main");
}

function selectFromSnapshot(snapshot: PruneSnapshot): SelectPruneCandidatesResult {
  return selectPruneCandidates({
    thresholdMs: THRESHOLD,
    nowTs: Date.now(),
    entries: snapshot.entries,
    liveKeys: snapshot.liveKeys,
    mergedBranches: snapshot.mergedBranches,
    sourcesOk: snapshot.sourcesOk,
  });
}

function entryKeys(snapshot: PruneSnapshot): string[] {
  return snapshot.entries.map((entry) => pruneEntryKey(entry.kind, entry.id));
}

void describe("prune snapshot: candidates", () => {
  void it("old worktree with aged subdirectory files and an old merged branch are candidates", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-old");
    fs.mkdirSync(path.join(wtPath, "sub"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "sub", "work.txt"), "work\n", "utf-8");
    ageTree(wtPath, OLD_MTIME);
    mergedOldBranch(repo, "deus/old-merged", "feat.txt");

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.deepEqual(entryKeys(snapshot), ["branch:deus/old-merged", "worktree:t-old"]);
    assert.ok(snapshot.mergedBranches.has("deus/old-merged"));
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(
      result.candidates.map((c) => pruneEntryKey(c.kind, c.id)).sort(),
      ["branch:deus/old-merged", "worktree:t-old"],
    );
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, []);
  });

  void it("a fresh file in a subdirectory makes an old-looking worktree young", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-falsely-old");
    fs.mkdirSync(path.join(wtPath, "sub"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "sub", "work.txt"), "work\n", "utf-8");
    ageTree(wtPath, OLD_MTIME);
    const before = Date.now();
    fs.writeFileSync(path.join(wtPath, "sub", "fresh.txt"), "fresh\n", "utf-8");

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    const entry = snapshot.entries.find((e) => e.id === "t-falsely-old");
    assert.ok(entry, "the worktree is enumerated");
    assert.ok(
      entry.basisTs !== undefined && entry.basisTs >= before - 1000,
      `fresh subdirectory file is the basis, got ${entry.basisTs}`,
    );
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result, { candidates: [], protected: [], skipped: [] });
  });

  void it("a branch merged only into a pilot branch is not a candidate", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    commitOnBranch(repo, "deus/pilot-only", "pilot.txt");
    fixtureGit(repo, ["checkout", "-q", "-b", "pilot-x", "master"]);
    fixtureGit(repo, ["merge", "-q", "--no-ff", "deus/pilot-only", "-m", "pilot merge"]);
    fixtureGit(repo, ["checkout", "-q", "master"]);

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.ok(entryKeys(snapshot).includes("branch:deus/pilot-only"));
    assert.equal(snapshot.mergedBranches.has("deus/pilot-only"), false);
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.skipped.map((s) => `${s.id}:${s.reason}`), [
      "deus/pilot-only:unmerged",
    ]);
  });
});

void describe("prune snapshot: live protection", () => {
  void it("board artifacts protect a merged branch", () => {
    const repo = makeFixtureRepo();
    mergedOldBranch(repo, "deus/live-art", "live.txt");
    const board = seedBoard(repo);
    const taskId = addTask(board);
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-t/${taskId}`);
    board.submit(
      taskId,
      claim.claimToken,
      { status: "passed" },
      { summary: "ok", artifacts: ["deus/live-art"] },
    );
    board.close();

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.ok(snapshot.liveKeys.has(pruneEntryKey("branch", "deus/live-art")));
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(
      result.protected.map((p) => pruneEntryKey(p.kind, p.id)),
      ["branch:deus/live-art"],
    );
  });

  void it("a running task protects the worktree named by its execution reference", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    const taskId = addTask(board);
    const claim = board.claim(taskId, "main");
    assert.ok(claim);
    board.start(taskId, claim.claimToken, `run-exec/${taskId}`);
    board.close();
    const wtPath = addFixtureWorktree(repo, "run-exec");
    ageTree(wtPath, OLD_MTIME);

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.ok(snapshot.liveKeys.has(pruneEntryKey("worktree", "run-exec")));
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(
      result.protected.map((p) => pruneEntryKey(p.kind, p.id)),
      ["worktree:run-exec"],
    );
  });

  void it("a non-final task protects its done dependency's branch", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    const depId = addTask(board);
    const depBranch = `deus/t-${depId}-a1-ff00`;
    driveToDone(board, depId, [depBranch]);
    addTask(board, { dependsOn: [depId] });
    board.close();
    mergedOldBranch(repo, depBranch, "dep.txt");

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(
      result.protected.map((p) => pruneEntryKey(p.kind, p.id)),
      [pruneEntryKey("branch", depBranch)],
    );
  });

  void it("a done task with broken stored dependencies is live (unresolved)", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    const taskId = addTask(board);
    const branch = `deus/t-${taskId}-a1-bad0`;
    driveToDone(board, taskId);
    board.close();
    mergedOldBranch(repo, branch, "bad.txt");
    const db = new Database(path.join(repo, ".deus", "board.db"));
    db.prepare(
      "UPDATE board_tasks SET depends_on_json = 'broken{' WHERE board_task_id = ?",
    ).run(taskId);
    db.close();

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(
      result.protected.map((p) => pruneEntryKey(p.kind, p.id)),
      [pruneEntryKey("branch", branch)],
    );
  });

  void it("a running stack card protects its worktree and branch", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-card");
    ageTree(wtPath, OLD_MTIME);
    const cardDir = path.join(repo, ".deus", "runs", "run-card", "bt-card");
    fs.mkdirSync(cardDir, { recursive: true });
    fs.writeFileSync(
      path.join(cardDir, "card.json"),
      `${JSON.stringify({
        status: "running",
        taskId: "bt-card",
        worktree: wtPath,
        worktreeBranch: "deus/t-card",
      })}\n`,
      "utf-8",
    );

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.ok(snapshot.liveKeys.has(pruneEntryKey("worktree", "t-card")));
    assert.ok(snapshot.liveKeys.has(pruneEntryKey("branch", "deus/t-card")));
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(
      result.protected.map((p) => pruneEntryKey(p.kind, p.id)),
      ["worktree:t-card"],
    );
    assert.deepEqual(result.candidates, []);
  });

  void it("a lead wake file is auxiliary only: flagged, candidates unaffected", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-old");
    ageTree(wtPath, OLD_MTIME);
    registerLeadSession(repo, "wk-main-1");

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.equal(snapshot.leadWakePresent, true);
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(
      result.candidates.map((c) => pruneEntryKey(c.kind, c.id)),
      ["worktree:t-old"],
    );
  });
});

void describe("prune snapshot: exclusions", () => {
  void it("main, external and symlink-escape worktrees are not entries", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    addFixtureWorktree(repo, "t-inside");
    const extBase = fixtureDir("deus-prune-ext-");
    fixtureGit(repo, ["worktree", "add", "-q", "-b", "deus/external-1", path.join(extBase, "ext-wt")]);
    const outsideDir = fixtureDir("deus-prune-out-");
    fs.symlinkSync(outsideDir, path.join(repo, ".deus", "worktrees", "escape"));
    fixtureGit(repo, [
      "worktree",
      "add",
      "-q",
      "-b",
      "deus/escape-1",
      path.join(repo, ".deus", "worktrees", "escape", "wt"),
    ]);

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    const keys = entryKeys(snapshot);
    assert.ok(keys.includes("worktree:t-inside"), "control worktree is enumerated");
    assert.ok(!keys.some((key) => key.endsWith(":ext-wt")), "external worktree excluded");
    assert.ok(!keys.some((key) => key === "worktree:wt"), "symlink-escape worktree excluded");
    assert.ok(
      !snapshot.entries.some((entry) => entry.id === path.basename(repo)),
      "main worktree excluded",
    );
    assert.ok(
      snapshot.skippedExtra.some(
        (s) => s.kind === "worktree" && s.id === "ext-wt" && s.reason === "outside-worktree-root",
      ),
    );
    assert.ok(
      snapshot.skippedExtra.some(
        (s) => s.kind === "worktree" && s.id === "wt" && s.reason === "outside-worktree-root",
      ),
    );
  });

  void it("a bare main worktree is not an entry", () => {
    const base = fixtureDir("deus-prune-bare-");
    fixtureGit(base, ["init", "-q", "--bare", "-b", "master", "bare.git"]);
    const bareDir = path.join(base, "bare.git");
    fixtureGit(base, ["clone", "-q", "bare.git", "seed"]);
    const seed = path.join(base, "seed");
    fixtureGit(seed, ["config", "user.name", "deus-test"]);
    fixtureGit(seed, ["config", "user.email", "deus@example.com"]);
    fs.writeFileSync(path.join(seed, "seed.txt"), "seed\n", "utf-8");
    fixtureGit(seed, ["add", "-A"]);
    fixtureGit(seed, ["commit", "-qm", "init"]);
    fixtureGit(seed, ["push", "-q", "origin", "master"]);
    const linked = path.join(base, "linked");
    fixtureGit(bareDir, ["worktree", "add", "-q", linked, "master"]);
    const board = seedBoard(linked);
    board.close();

    const snapshot = buildPruneSnapshot(linked);

    assert.equal(snapshot.sourcesOk, true);
    assert.deepEqual(snapshot.entries, []);
    assert.ok(!snapshot.skippedExtra.some((s) => s.id !== undefined && s.id.includes("bare.git")));
  });

  void it("a checked-out branch lands in skippedExtra, not in entries", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    addFixtureWorktree(repo, "wt-checked", "deus/checked-out");

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.ok(entryKeys(snapshot).includes("worktree:wt-checked"));
    assert.ok(!entryKeys(snapshot).includes("branch:deus/checked-out"));
    assert.ok(
      snapshot.skippedExtra.some(
        (s) => s.kind === "branch" && s.id === "deus/checked-out" && s.reason === "checked-out",
      ),
    );
  });

  void it("a cwd below the toplevel yields a cwd-not-toplevel marker and no entries", () => {
    const repo = makeFixtureRepo();
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub, { recursive: true });

    const snapshot = buildPruneSnapshot(sub);

    assert.equal(snapshot.sourcesOk, false);
    assert.deepEqual(snapshot.entries, []);
    assert.deepEqual(snapshot.skippedExtra, [{ reason: "cwd-not-toplevel" }]);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "board.db")), false);
  });
});

void describe("prune snapshot: fail-closed sources", () => {
  void it("a corrupted card.json fails the source and yields no candidates", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-old");
    ageTree(wtPath, OLD_MTIME);
    const cardDir = path.join(repo, ".deus", "runs", "run-bad", "bt-bad");
    fs.mkdirSync(cardDir, { recursive: true });
    fs.writeFileSync(path.join(cardDir, "card.json"), "not json{\n", "utf-8");

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, false);
    assert.ok(entryKeys(snapshot).includes("worktree:t-old"));
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result.candidates, []);
    assert.ok(result.skipped.length >= 1);
    assert.ok(result.skipped.every((s) => s.reason === "source-error"));
  });

  void it("a missing board fails closed and creates neither board.db nor a lock", () => {
    const repo = makeFixtureRepo();

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, false);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "board.db")), false);
    assert.equal(fs.existsSync(path.join(repo, ".deus", "run.lock")), false);
    assert.equal(fs.existsSync(path.join(repo, ".deus")), false);
  });

  void it("a corrupted board file fails closed", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    fs.writeFileSync(path.join(repo, ".deus", "board.db"), "garbage-not-sqlite", "utf-8");

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, false);
  });
});

void describe("prune lock helper", () => {
  void it("withPruneLock holds a prune lock and releases it on success and error", () => {
    const repo = makeFixtureRepo();
    const lockFile = path.join(repo, ".deus", "run.lock");

    const result = withPruneLock(repo, "prune-test-run", () => {
      const owner = JSON.parse(fs.readFileSync(lockFile, "utf-8")) as Record<string, unknown>;
      assert.equal(owner.kind, "prune");
      assert.equal(owner.runId, "prune-test-run");
      return 42;
    });

    assert.equal(result, 42);
    assert.equal(fs.existsSync(lockFile), false);
    assert.throws(
      () =>
        withPruneLock(repo, "prune-test-run", () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(fs.existsSync(lockFile), false);
  });
});

void describe("prune snapshot: transitive reverse dependencies (I2 rework)", () => {
  void it("a non-final task protects a done leaf two hops down the chain", () => {
    const repo = makeFixtureRepo();
    const leafBranch = "deus/c-old-branch";
    mergedOldBranch(repo, leafBranch, "c.txt");
    const board = seedBoard(repo);
    const leafId = addTask(board);
    driveToDone(board, leafId, [leafBranch]);
    const midId = addTask(board, { dependsOn: [leafId] });
    driveToDone(board, midId);
    addTask(board, { dependsOn: [midId] });
    board.close();

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.ok(snapshot.liveKeys.has(pruneEntryKey("branch", leafBranch)));
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(
      result.protected.map((p) => pruneEntryKey(p.kind, p.id)),
      [pruneEntryKey("branch", leafBranch)],
    );
  });

  void it("a done chain without a non-final root leaves its leaf a candidate", () => {
    const repo = makeFixtureRepo();
    const leafBranch = "deus/control-old-branch";
    mergedOldBranch(repo, leafBranch, "control.txt");
    const board = seedBoard(repo);
    const leafId = addTask(board);
    driveToDone(board, leafId, [leafBranch]);
    const midId = addTask(board, { dependsOn: [leafId] });
    driveToDone(board, midId);
    board.close();

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    assert.equal(snapshot.liveKeys.has(pruneEntryKey("branch", leafBranch)), false);
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(
      result.candidates.map((c) => pruneEntryKey(c.kind, c.id)),
      [pruneEntryKey("branch", leafBranch)],
    );
    assert.deepEqual(result.protected, []);
  });
});

// ---------------------------------------------------------------------------
// Worktree deletion (card I3): temp git fixtures only. Deletions happen
// exclusively inside those fixtures, never in this repository.
// ---------------------------------------------------------------------------

function listedWorktrees(snapshot: PruneSnapshot): PruneEntry[] {
  return snapshot.entries.filter((entry) => entry.kind === "worktree");
}

void describe("prune deletion: listed worktrees", () => {
  void it("a clean old dead attached worktree is deleted and its branch remains", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-del", "deus/t-del");
    ageTree(wtPath, OLD_MTIME);

    const snapshot = buildPruneSnapshot(repo);
    assert.equal(snapshot.sourcesOk, true);
    const listed = listedWorktrees(snapshot);
    assert.deepEqual(listed.map((e) => e.id), ["t-del"]);

    const result = deleteListedWorktrees(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, ["t-del"]);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.sourceError, false);
    assert.equal(fs.existsSync(wtPath), false, "the worktree directory is gone");
    const ref = fixtureGit(repo, ["show-ref", "--verify", "refs/heads/deus/t-del"]);
    assert.ok(ref.includes("refs/heads/deus/t-del"), "the branch remains");
  });

  void it("a dirty worktree is skipped and left in place", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-dirty", "deus/t-dirty");
    ageTree(wtPath, OLD_MTIME);

    const listed = listedWorktrees(buildPruneSnapshot(repo));
    // Dirty the tree after listing, then re-age so only cleanliness blocks.
    fs.appendFileSync(path.join(wtPath, "seed.txt"), "dirty\n", "utf-8");
    ageTree(wtPath, OLD_MTIME);

    const result = deleteListedWorktrees(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "t-dirty", reason: "dirty" }]);
    assert.equal(result.sourceError, false);
    assert.equal(fs.existsSync(wtPath), true);
  });

  void it("a detached worktree is skipped and left in place", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-detached");
    ageTree(wtPath, OLD_MTIME);

    const listed = listedWorktrees(buildPruneSnapshot(repo));
    const result = deleteListedWorktrees(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "t-detached", reason: "detached" }]);
    assert.equal(result.sourceError, false);
    assert.equal(fs.existsSync(wtPath), true);
  });

  void it("a locked worktree is skipped and left in place", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-locked", "deus/t-locked");
    ageTree(wtPath, OLD_MTIME);
    fixtureGit(repo, ["worktree", "lock", wtPath]);

    const listed = listedWorktrees(buildPruneSnapshot(repo));
    const result = deleteListedWorktrees(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "t-locked", reason: "locked" }]);
    assert.equal(result.sourceError, false);
    assert.equal(fs.existsSync(wtPath), true);
  });

  void it("a symlink escape outside the worktree root is skipped(outside) and the target stays intact", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const outsideDir = fixtureDir("deus-prune-out-");
    fs.mkdirSync(path.join(repo, ".deus", "worktrees"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(repo, ".deus", "worktrees", "escape"));
    const viaSymlink = path.join(repo, ".deus", "worktrees", "escape", "wt");
    fixtureGit(repo, ["worktree", "add", "-q", "-b", "deus/escape-1", viaSymlink]);
    const realWt = path.join(outsideDir, "wt");
    assert.equal(fs.existsSync(path.join(realWt, "seed.txt")), true);

    const result = deleteListedWorktrees(
      repo,
      [{ kind: "worktree", id: viaSymlink }],
      { thresholdMs: THRESHOLD },
    );

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: viaSymlink, reason: "outside" }]);
    assert.equal(result.sourceError, false);
    assert.equal(fs.existsSync(realWt), true, "the external directory is untouched");
    assert.equal(fs.existsSync(path.join(realWt, "seed.txt")), true);
  });

  void it("a worktree that became live after listing is skipped(live) by the recheck", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-became-live", "deus/t-became-live");
    ageTree(wtPath, OLD_MTIME);

    const listed = listedWorktrees(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["t-became-live"]);

    // Real liveness change after the listing: a submitted (non-final) board
    // task binds the worktree through its artifacts.
    const live = seedBoard(repo);
    const taskId = addTask(live);
    const claim = live.claim(taskId, "main");
    assert.ok(claim);
    live.start(taskId, claim.claimToken, `run-live/${taskId}`);
    live.submit(
      taskId,
      claim.claimToken,
      { status: "passed" },
      { summary: "ok", artifacts: [wtPath] },
    );
    live.close();

    const fresh = buildPruneSnapshot(repo);
    assert.equal(fresh.sourcesOk, true);
    assert.ok(
      fresh.liveKeys.has(pruneEntryKey("worktree", "t-became-live")),
      "the fresh snapshot really sees the worktree as live",
    );

    const result = deleteListedWorktrees(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "t-became-live", reason: "live" }]);
    assert.equal(result.sourceError, false);
    assert.equal(fs.existsSync(wtPath), true);
  });

  void it("a broken source at recheck aborts: sourceError=true and nothing is deleted", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const first = addFixtureWorktree(repo, "t-first", "deus/t-first");
    const second = addFixtureWorktree(repo, "t-second", "deus/t-second");
    ageTree(first, OLD_MTIME);
    ageTree(second, OLD_MTIME);

    const listed = listedWorktrees(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["t-first", "t-second"]);

    // Break the liveness source before the call: the recheck must abort
    // before the first deletion, not skip-and-continue.
    fs.writeFileSync(path.join(repo, ".deus", "board.db"), "garbage-not-sqlite", "utf-8");

    const result = deleteListedWorktrees(repo, listed, { thresholdMs: THRESHOLD });

    assert.equal(result.sourceError, true);
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [
      { id: "t-first", reason: "source-error" },
      { id: "t-second", reason: "source-error" },
    ]);
    assert.equal(fs.existsSync(first), true);
    assert.equal(fs.existsSync(second), true);
  });

  void it("an object-level failure skips only that item and later items are still deleted", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const dirtyWt = addFixtureWorktree(repo, "t-a-dirty", "deus/t-a-dirty");
    const cleanWt = addFixtureWorktree(repo, "t-b-clean", "deus/t-b-clean");
    ageTree(dirtyWt, OLD_MTIME);
    ageTree(cleanWt, OLD_MTIME);

    const listed = listedWorktrees(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["t-a-dirty", "t-b-clean"]);

    fs.appendFileSync(path.join(dirtyWt, "seed.txt"), "dirty\n", "utf-8");
    ageTree(dirtyWt, OLD_MTIME);

    const result = deleteListedWorktrees(repo, listed, { thresholdMs: THRESHOLD });

    assert.equal(result.sourceError, false);
    assert.deepEqual(result.skipped, [{ id: "t-a-dirty", reason: "dirty" }]);
    assert.deepEqual(result.deleted, ["t-b-clean"]);
    assert.equal(fs.existsSync(dirtyWt), true);
    assert.equal(fs.existsSync(cleanWt), false);
  });
});

// ---------------------------------------------------------------------------
// Branch deletion (card I4): temp git fixtures only, including a bare
// remote for the remote-ref check. Deletions happen exclusively inside
// those fixtures, never in this repository.
// ---------------------------------------------------------------------------

function listedBranches(snapshot: PruneSnapshot): PruneEntry[] {
  return snapshot.entries.filter((entry) => entry.kind === "branch");
}

function branchRefExists(repo: string, name: string): boolean {
  try {
    fixtureGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

void describe("prune deletion: listed branches", () => {
  void it("a branch merged into master is deleted; an unlisted merged branch stays", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    mergedOldBranch(repo, "deus/del-merged", "feat.txt");
    mergedOldBranch(repo, "deus/keep-unlisted", "keep.txt");

    const snapshot = buildPruneSnapshot(repo);
    assert.equal(snapshot.sourcesOk, true);
    const listed = listedBranches(snapshot).filter(
      (entry) => entry.id === "deus/del-merged",
    );
    assert.deepEqual(listed.map((e) => e.id), ["deus/del-merged"]);

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, ["deus/del-merged"]);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.sourceError, false);
    assert.equal(branchRefExists(repo, "deus/del-merged"), false, "local ref is gone");
    assert.equal(
      branchRefExists(repo, "deus/keep-unlisted"),
      true,
      "only listed branches are deleted, even when merged",
    );
  });

  void it("a branch merged only into a pilot branch is skipped(unmerged) and stays", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    commitOnBranch(repo, "deus/pilot-only-del", "pilot.txt");
    fixtureGit(repo, ["checkout", "-q", "-b", "pilot-side", "master"]);
    fixtureGit(repo, ["merge", "-q", "--no-ff", "deus/pilot-only-del", "-m", "pilot merge"]);
    fixtureGit(repo, ["checkout", "-q", "master"]);

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/pilot-only-del"]);

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "deus/pilot-only-del", reason: "unmerged" }]);
    assert.equal(result.sourceError, false);
    assert.equal(branchRefExists(repo, "deus/pilot-only-del"), true);
  });

  void it("an unmerged branch is skipped(unmerged) and stays", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    commitOnBranch(repo, "deus/unmerged-del", "u.txt");

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/unmerged-del"]);

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "deus/unmerged-del", reason: "unmerged" }]);
    assert.equal(result.sourceError, false);
    assert.equal(branchRefExists(repo, "deus/unmerged-del"), true);
  });

  void it("a branch checked out in a live worktree is skipped(checked-out) without an attempt", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    mergedOldBranch(repo, "deus/checked-del", "c.txt");

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/checked-del"]);

    // Really hold the branch in a registered worktree at call time.
    const wtPath = path.join(repo, ".deus", "worktrees", "wt-holds");
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    fixtureGit(repo, ["worktree", "add", "-q", wtPath, "deus/checked-del"]);
    assert.ok(
      fixtureGit(repo, ["worktree", "list", "--porcelain"]).includes(
        "branch refs/heads/deus/checked-del",
      ),
      "the fresh porcelain really shows the branch checked out",
    );

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "deus/checked-del", reason: "checked-out" }]);
    assert.equal(result.sourceError, false);
    assert.equal(branchRefExists(repo, "deus/checked-del"), true, "the branch stays");
    assert.equal(fs.existsSync(wtPath), true, "the holding worktree stays");
  });

  void it("the remote ref and remote-tracking ref of the deleted branch are untouched", () => {
    const repo = makeFixtureRepo();
    const remoteBase = fixtureDir("deus-prune-bare-");
    fixtureGit(remoteBase, ["init", "-q", "--bare", "-b", "master", "remote.git"]);
    const remote = path.join(remoteBase, "remote.git");
    fixtureGit(repo, ["remote", "add", "origin", remote]);
    mergedOldBranch(repo, "deus/remote-br", "remote.txt");
    fixtureGit(repo, ["push", "-q", "origin", "deus/remote-br"]);
    const board = seedBoard(repo);
    board.close();

    const beforeRemote = fixtureGit(remote, ["show-ref"]);
    const beforeTracking = fixtureGit(repo, [
      "show-ref",
      "--verify",
      "refs/remotes/origin/deus/remote-br",
    ]);
    assert.ok(beforeRemote.includes("refs/heads/deus/remote-br"));
    assert.ok(beforeTracking.includes("refs/remotes/origin/deus/remote-br"));

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/remote-br"]);

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, ["deus/remote-br"]);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.sourceError, false);
    assert.equal(branchRefExists(repo, "deus/remote-br"), false, "local ref is gone");
    assert.equal(
      fixtureGit(remote, ["show-ref"]),
      beforeRemote,
      "the bare remote refs are unchanged",
    );
    assert.equal(
      fixtureGit(repo, ["show-ref", "--verify", "refs/remotes/origin/deus/remote-br"]),
      beforeTracking,
      "the remote-tracking ref is unchanged",
    );
  });

  void it("a branch that became live after listing is skipped(live) by the recheck", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    mergedOldBranch(repo, "deus/become-live", "live.txt");

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/become-live"]);

    // Real liveness change after the listing: a submitted (non-final) board
    // task binds the branch through its artifacts.
    const live = seedBoard(repo);
    const taskId = addTask(live);
    const claim = live.claim(taskId, "main");
    assert.ok(claim);
    live.start(taskId, claim.claimToken, `run-live/${taskId}`);
    live.submit(
      taskId,
      claim.claimToken,
      { status: "passed" },
      { summary: "ok", artifacts: ["deus/become-live"] },
    );
    live.close();

    const fresh = buildPruneSnapshot(repo);
    assert.equal(fresh.sourcesOk, true);
    assert.ok(
      fresh.liveKeys.has(pruneEntryKey("branch", "deus/become-live")),
      "the fresh snapshot really sees the branch as live",
    );

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "deus/become-live", reason: "live" }]);
    assert.equal(result.sourceError, false);
    assert.equal(branchRefExists(repo, "deus/become-live"), true);
  });

  void it("a broken source at recheck aborts: sourceError=true and nothing is deleted", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    mergedOldBranch(repo, "deus/broken-a", "a.txt");
    mergedOldBranch(repo, "deus/broken-b", "b.txt");

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/broken-a", "deus/broken-b"]);

    // Break the liveness source before the call: the recheck must abort
    // before the first deletion, not skip-and-continue.
    fs.writeFileSync(path.join(repo, ".deus", "board.db"), "garbage-not-sqlite", "utf-8");

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.equal(result.sourceError, true);
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [
      { id: "deus/broken-a", reason: "source-error" },
      { id: "deus/broken-b", reason: "source-error" },
    ]);
    assert.equal(branchRefExists(repo, "deus/broken-a"), true);
    assert.equal(branchRefExists(repo, "deus/broken-b"), true);
  });

  void it("a branch deleted after listing is skipped(not-found)", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    mergedOldBranch(repo, "deus/gone", "gone.txt");

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/gone"]);

    fixtureGit(repo, ["update-ref", "-d", "refs/heads/deus/gone"]);

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.skipped, [{ id: "deus/gone", reason: "not-found" }]);
    assert.equal(result.sourceError, false);
  });
});

// ---------------------------------------------------------------------------
// Full contract (card I7): age-basis pinning, live protection by every
// non-final board status, walk failures, mid-loop source death and the
// cross-kind source abort. Temp fixtures only; invariants named per test.
// ---------------------------------------------------------------------------

function commitOnBranchWithDates(
  repo: string,
  branchName: string,
  fileName: string,
  authorDate: string,
  committerDate: string,
): void {
  fixtureGit(repo, ["checkout", "-q", "-b", branchName, "master"]);
  fs.writeFileSync(path.join(repo, fileName), "x\n", "utf-8");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-qm", branchName], {
    GIT_COMMITTER_DATE: committerDate,
    GIT_AUTHOR_DATE: authorDate,
  });
  fixtureGit(repo, ["checkout", "-q", "master"]);
}

function mergedBranchWithDates(
  repo: string,
  branchName: string,
  fileName: string,
  authorDate: string,
  committerDate: string,
): void {
  commitOnBranchWithDates(repo, branchName, fileName, authorDate, committerDate);
  fixtureGit(repo, ["merge", "-q", "--no-ff", branchName, "-m", `merge ${branchName}`]);
}

function corruptBoardDb(repo: string): void {
  const dbPath = path.join(repo, ".deus", "board.db");
  fs.writeFileSync(dbPath, "garbage-not-sqlite\n", "utf-8");
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
}

void describe("prune I7: branch age basis is the committer date, never the author date", () => {
  void it("author-old/committer-fresh merged branch is young; author-fresh/committer-old is a candidate", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const freshIso = new Date().toISOString();
    mergedBranchWithDates(repo, "deus/author-old", "ao.txt", OLD_COMMIT_DATE, freshIso);
    mergedBranchWithDates(repo, "deus/author-fresh", "af.txt", freshIso, OLD_COMMIT_DATE);

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    const authorOld = snapshot.entries.find((e) => e.id === "deus/author-old");
    assert.ok(authorOld, "author-old branch is enumerated");
    assert.ok(
      authorOld.basisTs !== undefined && authorOld.basisTs >= Date.now() - 120_000,
      `committer date (fresh) is the basis, got ${authorOld.basisTs}`,
    );
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(
      result.candidates.map((c) => pruneEntryKey(c.kind, c.id)),
      ["branch:deus/author-fresh"],
    );
    const everyBucket = [...result.candidates, ...result.protected, ...result.skipped];
    assert.ok(
      !everyBucket.some((e) => e.id === "deus/author-old"),
      "the fresh committer date makes author-old young (absent from every bucket)",
    );
  });
});

type I7LiveStatus =
  | "backlog"
  | "claimed"
  | "running"
  | "review"
  | "blocked"
  | "awaiting_spec"
  | "done"
  | "cancelled";

function driveTaskToStatus(
  board: Board,
  taskId: string,
  status: I7LiveStatus,
  artifacts: string[],
): void {
  const claimAndStart = (): string => {
    const claim = board.claim(taskId, "main");
    assert.ok(claim, "expected to claim the task");
    board.start(taskId, claim.claimToken, `run-i7/${taskId}`);
    return claim.claimToken;
  };
  switch (status) {
    case "backlog":
      return;
    case "claimed": {
      const claim = board.claim(taskId, "main");
      assert.ok(claim, "expected to claim the task");
      return;
    }
    case "running":
      claimAndStart();
      return;
    case "review": {
      const token = claimAndStart();
      board.submit(taskId, token, { status: "passed" }, { summary: "ok", artifacts });
      return;
    }
    case "blocked":
      board.block(taskId, "main", "waiting for a human decision");
      return;
    case "awaiting_spec":
      board.awaitSpec(taskId, "main", { reason: "spec pending" });
      return;
    case "done":
      driveToDone(board, taskId, artifacts);
      return;
    case "cancelled":
      board.cancel(taskId, "main");
      return;
  }
}

void describe("prune I7: live protection by board status (both kinds)", () => {
  const cases: readonly I7LiveStatus[] = [
    "backlog",
    "claimed",
    "running",
    "review",
    "blocked",
    "awaiting_spec",
    "done",
    "cancelled",
  ];
  for (const status of cases) {
    const terminal = status === "done" || status === "cancelled";
    void it(`${status} task ${terminal ? "does not protect" : "protects"} its branch and worktree`, () => {
      const repo = makeFixtureRepo();
      const board = seedBoard(repo);
      const taskId = addTask(board);
      const branchName = `deus/t-${taskId}-i7`;
      const wtId = `wt-${taskId}`;
      mergedOldBranch(repo, branchName, "live.txt");
      const wtPath = addFixtureWorktree(repo, wtId);
      ageTree(wtPath, OLD_MTIME);
      driveTaskToStatus(board, taskId, status, [branchName, wtPath]);
      assert.equal(board.getTask(taskId)?.status, status, "fixture really reached the status");
      board.close();

      const snapshot = buildPruneSnapshot(repo);
      assert.equal(snapshot.sourcesOk, true);
      const branchKey = pruneEntryKey("branch", branchName);
      const worktreeKey = pruneEntryKey("worktree", wtId);
      const result = selectFromSnapshot(snapshot);
      if (terminal) {
        assert.deepEqual(
          result.candidates.map((c) => pruneEntryKey(c.kind, c.id)).sort(),
          [branchKey, worktreeKey].sort(),
          "a terminal task leaves both artifacts deletable",
        );
        assert.deepEqual(result.protected, []);
      } else {
        assert.deepEqual(result.candidates, []);
        assert.deepEqual(
          result.protected.map((p) => pruneEntryKey(p.kind, p.id)).sort(),
          [branchKey, worktreeKey].sort(),
          "a non-final task protects both kinds",
        );
      }
    });
  }
});

void describe("prune I7: worktree walk failures", () => {
  void it("dangling and loop symlinks do not break the basis (walk never follows links)", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-links");
    ageTree(wtPath, OLD_MTIME);
    fs.symlinkSync(path.join(repo, "no-such-target-xyz"), path.join(wtPath, "dangling-link"));
    fs.symlinkSync(wtPath, path.join(wtPath, "loop-link"));

    const snapshot = buildPruneSnapshot(repo);

    assert.equal(snapshot.sourcesOk, true);
    const entry = snapshot.entries.find((e) => e.id === "t-links");
    assert.ok(entry, "the worktree is enumerated");
    assert.equal(entry.basisTs, OLD_MTIME.getTime(), "basis is still the aged regular file");
    const result = selectFromSnapshot(snapshot);
    assert.deepEqual(
      result.candidates.map((c) => pruneEntryKey(c.kind, c.id)),
      ["worktree:t-links"],
    );
  });

  void it("an unreadable subdirectory invalidates the basis (skipped invalid-basis, never a candidate)", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-locked-dir");
    const subDir = path.join(wtPath, "sub-locked");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "work.txt"), "work\n", "utf-8");
    ageTree(wtPath, OLD_MTIME);
    fs.chmodSync(subDir, 0o000);
    let readable = true;
    try {
      fs.readdirSync(subDir);
    } catch {
      readable = false;
    }
    let snapshot: PruneSnapshot;
    try {
      snapshot = buildPruneSnapshot(repo);
    } finally {
      fs.chmodSync(subDir, 0o755);
    }

    const entry = snapshot.entries.find((e) => e.id === "t-locked-dir");
    assert.ok(entry, "the worktree is enumerated");
    const result = selectFromSnapshot(snapshot);
    if (readable) {
      // A privileged runner ignores mode bits: the subdir stays readable and
      // the aged basis stands. The invalid-basis pin below needs readable=false.
      assert.equal(entry.basisTs, OLD_MTIME.getTime());
      assert.deepEqual(
        result.candidates.map((c) => pruneEntryKey(c.kind, c.id)),
        ["worktree:t-locked-dir"],
      );
      return;
    }
    assert.equal(entry.basisTs, undefined, "a partial walk maximum must not be trusted");
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(
      result.skipped.filter((s) => s.id === "t-locked-dir").map((s) => s.reason),
      ["invalid-basis"],
    );
  });
});

function installRefTransactionBoardBreaker(repo: string, branchName: string): void {
  const dbPath = path.join(repo, ".deus", "board.db");
  const hookPath = path.join(repo, ".git", "hooks", "reference-transaction");
  const script = [
    "#!/bin/sh",
    'if [ "$1" = "committed" ]; then',
    "  while read -r _old _new refname; do",
    `    if [ "$refname" = "refs/heads/${branchName}" ]; then`,
    `      printf 'garbage-not-sqlite\\n' > '${dbPath}'`,
    `      rm -f '${dbPath}-wal' '${dbPath}-shm'`,
    "    fi",
    "  done",
    "else",
    "  cat >/dev/null",
    "fi",
    "",
  ].join("\n");
  fs.writeFileSync(hookPath, script, "utf-8");
  fs.chmodSync(hookPath, 0o755);
}

void describe("prune I7: source death mid-loop and cross-kind abort", () => {
  void it("board dying after the first branch deletion aborts the rest of the loop (source-error)", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    mergedOldBranch(repo, "deus/hook-a", "a.txt");
    mergedOldBranch(repo, "deus/hook-b", "b.txt");

    const listed = listedBranches(buildPruneSnapshot(repo));
    assert.deepEqual(listed.map((e) => e.id), ["deus/hook-a", "deus/hook-b"]);

    // Deterministic mid-loop death: the ref-transaction hook corrupts the
    // board inside the `git branch -d` of the first listed branch, so the
    // fresh recheck of the second one meets a broken source.
    installRefTransactionBoardBreaker(repo, "deus/hook-a");

    const result = deleteListedBranches(repo, listed, { thresholdMs: THRESHOLD });

    assert.deepEqual(result.deleted, ["deus/hook-a"], "the first branch is already gone");
    assert.equal(result.sourceError, true);
    assert.deepEqual(result.skipped, [{ id: "deus/hook-b", reason: "source-error" }]);
    assert.equal(branchRefExists(repo, "deus/hook-a"), false);
    assert.equal(branchRefExists(repo, "deus/hook-b"), true, "the second branch stays");
  });

  void it("a worktree-phase source error leaves the branch phase to abort itself (cross-kind)", () => {
    const repo = makeFixtureRepo();
    const board = seedBoard(repo);
    board.close();
    const wtPath = addFixtureWorktree(repo, "t-cross", "deus/t-cross");
    ageTree(wtPath, OLD_MTIME);
    mergedOldBranch(repo, "deus/cross-branch", "cross.txt");

    const listing = buildPruneSnapshot(repo);
    assert.equal(listing.sourcesOk, true);
    const listedWorktreesOnly = listedWorktrees(listing);
    const listedBranchesOnly = listedBranches(listing);
    assert.deepEqual(listedWorktreesOnly.map((e) => e.id), ["t-cross"]);
    assert.deepEqual(listedBranchesOnly.map((e) => e.id), ["deus/cross-branch"]);

    // Same broken environment for both phases, as the CLI runs them in order.
    corruptBoardDb(repo);

    const worktreeResult = deleteListedWorktrees(repo, listedWorktreesOnly, {
      thresholdMs: THRESHOLD,
    });
    assert.equal(worktreeResult.sourceError, true);
    assert.deepEqual(worktreeResult.deleted, []);
    assert.equal(fs.existsSync(wtPath), true, "worktree stays after its source abort");

    const branchResult = deleteListedBranches(repo, listedBranchesOnly, {
      thresholdMs: THRESHOLD,
    });
    assert.equal(branchResult.sourceError, true, "the branch phase rechecks and aborts itself");
    assert.deepEqual(branchResult.deleted, []);
    assert.deepEqual(branchResult.skipped, [{ id: "deus/cross-branch", reason: "source-error" }]);
    assert.equal(branchRefExists(repo, "deus/cross-branch"), true, "no branch was deleted");
  });
});
