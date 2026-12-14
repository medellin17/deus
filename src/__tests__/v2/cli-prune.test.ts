import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { openBoard } from "../../v2/board.ts";
import { acquireProjectLock } from "../../v2/lock.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_THRESHOLD_MS = 30 * DAY_MS;
const OLD_COMMIT_DATE = "2020-01-02T00:00:00Z";
const OLD_MTIME = new Date("2020-02-01T00:00:00Z");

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

/**
 * Temp git repo: master + a merged old `deus/old-merged` branch, an old
 * unmerged `deus/unmerged` branch, and an aged clean worktree `t-old`
 * attached to `deus/t-old-wt`, with an (empty) seeded board so every
 * liveness source reads clean.
 */
function makeFixture(): string {
  const repo = fixtureDir("deus-cli-prune-");
  fixtureGit(repo, ["init", "-q", "-b", "master"]);
  fixtureGit(repo, ["config", "user.name", "deus-test"]);
  fixtureGit(repo, ["config", "user.email", "deus@example.com"]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n", "utf-8");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-qm", "init"]);

  mergedOldBranch(repo, "deus/old-merged", "old.txt");
  commitOnBranch(repo, "deus/unmerged", "unmerged.txt");

  const wtPath = path.join(repo, ".deus", "worktrees", "t-old");
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  fixtureGit(repo, ["worktree", "add", "-q", "-b", "deus/t-old-wt", wtPath]);
  // Age only the tracked checkout files: a fresh untracked file would make
  // the worktree dirty and the delete recheck would (rightly) skip it.
  ageTree(wtPath, OLD_MTIME);

  const board = openBoard(repo);
  board.close();
  return repo;
}

function cli(fixture: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/v2/cli.ts", "--cwd", fixture, ...args],
    { cwd: repoRoot, encoding: "utf-8", timeout: 30_000 },
  );
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function tokenFromDryRun(stdout: string): string {
  const match = /prune-token: (\d+\.[0-9a-f]{64})/.exec(stdout);
  assert.ok(match, `expected a prune-token line in stdout:\n${stdout}`);
  return match[1] as string;
}

function candidateLines(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => /^(branch|worktree)\|[^|]+\|\d+\|old$/.test(line));
}

function branchExists(repo: string, name: string): boolean {
  const result = spawnSync("git", [
    "-C",
    repo,
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${name}`,
  ]);
  return result.status === 0;
}

function worktreePath(repo: string): string {
  return path.join(repo, ".deus", "worktrees", "t-old");
}

function assertFixtureIntact(repo: string): void {
  assert.ok(fs.existsSync(worktreePath(repo)), "worktree t-old should still exist");
  for (const branch of ["master", "deus/old-merged", "deus/unmerged", "deus/t-old-wt"]) {
    assert.ok(branchExists(repo, branch), `branch ${branch} should still exist`);
  }
}

function snapshotText(repo: string): string {
  return (
    fixtureGit(repo, ["worktree", "list", "--porcelain"]) +
    "\n" +
    fixtureGit(repo, ["branch", "--format=%(refname)"])
  );
}

function deleteArgs(token?: string): string[] {
  const args = ["--prune", "--older-than", "30d"];
  if (token !== undefined) args.push("--prune-token", token);
  return args;
}

void describe("cli --prune", () => {
  void it("dry-run prints the listed candidates plus a token and mutates nothing", () => {
    const repo = makeFixture();
    const before = snapshotText(repo);

    const result = cli(repo, ["--prune"]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^branch\|deus\/old-merged\|\d+\|old$/m);
    assert.match(result.stdout, /^worktree\|t-old\|\d+\|old$/m);
    assert.match(result.stdout, /^skipped\|branch\|deus\/unmerged\|unmerged$/m);
    assert.match(result.stdout, /^skipped\|branch\|deus\/t-old-wt\|checked-out$/m);
    tokenFromDryRun(result.stdout);
    assert.equal(snapshotText(repo), before);
    assertFixtureIntact(repo);
  });

  void it("delete without a token exits 1 and deletes nothing", () => {
    const repo = makeFixture();

    const result = cli(repo, deleteArgs());

    assert.equal(result.code, 1);
    assert.match(result.stderr, /prune-token/);
    assert.match(result.stderr, /dry-run/);
    assertFixtureIntact(repo);
  });

  void it("delete with a foreign token hash exits 1 and deletes nothing", () => {
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    const [issued, hash] = token.split(".") as [string, string];
    const foreign = `${issued}.${hash.startsWith("0") ? "1" : "0"}${hash.slice(1)}`;

    const result = cli(repo, deleteArgs(foreign));

    assert.equal(result.code, 1);
    assert.match(result.stderr, /dry-run/);
    assertFixtureIntact(repo);
  });

  void it("delete with a token issued for another threshold exits 1", () => {
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);

    const result = cli(repo, [
      "--prune",
      "--older-than",
      "31d",
      "--prune-token",
      token,
    ]);

    assert.equal(result.code, 1);
    assertFixtureIntact(repo);
  });

  void it("delete with a stale (3601s) but otherwise correct token exits 1", () => {
    const repo = makeFixture();
    const dry = cli(repo, ["--prune"]);
    assert.equal(dry.code, 0, dry.stderr);
    const lines = candidateLines(dry.stdout);
    assert.equal(lines.length, 2);
    // Independent recomputation of the pinned payload (PLAN §1.2).
    const payload = `${lines.join("\n")}\nthreshold=${DEFAULT_THRESHOLD_MS}`;
    const hash = createHash("sha256").update(payload, "utf-8").digest("hex");
    const stale = `${Math.floor(Date.now() / 1000) - 3601}.${hash}`;

    const result = cli(repo, deleteArgs(stale));

    assert.equal(result.code, 1);
    assert.match(result.stderr, /dry-run/);
    assertFixtureIntact(repo);
  });

  void it("a valid token deletes exactly the listed objects; repeat and fresh-empty cycles follow §1.2", () => {
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);

    const deleted = cli(repo, deleteArgs(token));

    assert.equal(deleted.code, 0, deleted.stderr);
    assert.match(deleted.stdout, /^deleted\|worktree\|t-old$/m);
    assert.match(deleted.stdout, /^deleted\|branch\|deus\/old-merged$/m);
    assert.ok(!fs.existsSync(worktreePath(repo)), "listed worktree should be gone");
    assert.ok(!branchExists(repo, "deus/old-merged"), "listed branch should be gone");
    assert.ok(branchExists(repo, "deus/unmerged"), "unmerged branch stays");
    assert.ok(branchExists(repo, "deus/t-old-wt"), "unlisted worktree branch stays");
    assert.ok(branchExists(repo, "master"), "master stays");

    const repeat = cli(repo, deleteArgs(token));
    assert.equal(repeat.code, 1, "the same token must mismatch after a successful delete");

    const freshDry = cli(repo, ["--prune"]);
    assert.equal(freshDry.code, 0, freshDry.stderr);
    assert.deepEqual(candidateLines(freshDry.stdout), []);
    const freshDelete = cli(repo, deleteArgs(tokenFromDryRun(freshDry.stdout)));
    assert.equal(freshDelete.code, 0, freshDelete.stderr);
    assert.ok(branchExists(repo, "deus/unmerged"));
  });

  void it("--dry-run with --older-than only lists, never deletes", () => {
    const repo = makeFixture();

    const result = cli(repo, ["--prune", "--dry-run", "--older-than", "30d"]);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(candidateLines(result.stdout).length, 2);
    tokenFromDryRun(result.stdout);
    assertFixtureIntact(repo);
  });

  void it("a snapshot that changed after the dry-run mismatches the token", () => {
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    mergedOldBranch(repo, "deus/new-merged", "new.txt");

    const result = cli(repo, deleteArgs(token));

    assert.equal(result.code, 1);
    assertFixtureIntact(repo);
    assert.ok(branchExists(repo, "deus/new-merged"), "new unlisted branch stays");
  });

  void it("a broken board aborts delete before the token check, with zero deletions", () => {
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    fs.writeFileSync(path.join(repo, ".deus", "board.db"), "not-a-sqlite-db\n", "utf-8");
    for (const suffix of ["-wal", "-shm"]) {
      fs.rmSync(path.join(repo, `.deus/board.db${suffix}`), { force: true });
    }

    const result = cli(repo, deleteArgs(token));

    assert.equal(result.code, 1);
    assert.match(result.stderr, /source/);
    assertFixtureIntact(repo);
  });

  void it("threshold grammar rejects garbage values", () => {
    const repo = makeFixture();
    for (const bad of ["0d", "-5d", "1.5d", "30", "abc", ""]) {
      const result = cli(repo, ["--prune", "--older-than", bad]);
      assert.equal(result.code, 1, `--older-than ${JSON.stringify(bad)} must exit 1`);
      assert.match(result.stderr, /--older-than/);
    }
    assertFixtureIntact(repo);
  });

  void it("--older-than=30d equals-form is an unknown option", () => {
    const repo = makeFixture();

    const result = cli(repo, ["--prune", "--older-than=30d"]);

    assert.equal(result.code, 1);
    assertFixtureIntact(repo);
  });

  void it("--prune --help and --prune -h print help, exit 0, delete nothing", () => {
    const repo = makeFixture();
    for (const helpFlag of ["--help", "-h"]) {
      const result = cli(repo, ["--prune", helpFlag]);
      assert.equal(result.code, 0, `${helpFlag}: ${result.stderr}`);
      assert.match(result.stdout, /--prune/);
    }
    assertFixtureIntact(repo);
  });

  void it("allowlist: every other explicit flag combined with --prune exits 1", () => {
    const repo = makeFixture();
    const cases: string[][] = [
      ["--pipeline", "build"],
      ["--resume", "run-1"],
      ["--mission", "mission.json"],
      ["--approve-mission"],
      ["--approve-spec"],
      ["--direct"],
      ["--from-plan", "plan.json"],
      ["--plan-only"],
      ["--baseline"],
      ["--no-baseline"],
      ["--worktree"],
      ["--no-worktree"],
      ["--no-gate"],
      ["--merge"],
      ["--no-merge"],
      ["--cleanup"],
      ["--json"],
      ["--max-cost", "1"],
      ["--no-max-cost"],
      ["--timeout", "5"],
      ["--policy", "policy.json"],
      ["--model", "provider/model"],
      ["--agent", "build"],
      ["--smoke"],
      ["--swarm"],
      ["--swarm-agents", "build"],
      ["--swarm-max-handoffs", "2"],
      ["--swarm-max-iterations", "2"],
      ["--swarm-execution-timeout", "5"],
      ["--swarm-node-timeout", "5"],
      ["--wake"],
      ["--wake-status"],
      ["--wake-register", "lead"],
      ["--wake-max-cost", "1"],
      ["--wake-max-steps", "1"],
      ["--wake-max-wall-ms", "1000"],
      ["--wake-coalesce-ms", "0"],
      ["--board"],
      ["--board-graph"],
      ["--board-task", "add"],
      ["--board-message", "hello"],
      ["--board-from-plan", "plan.json"],
      ["--board-status", "backlog"],
      ["--board-id", "bt-1"],
      ["--board-actor", "main"],
      ["--board-assignee", "main"],
      ["--board-model", "provider/model"],
      ["--board-title", "title"],
      ["--board-goal", "goal"],
      ["--board-done-when", "done"],
      ["--board-team", "main"],
      ["--board-token", "tok"],
      ["--board-reason", "reason"],
      ["--board-note", "note"],
      ["--board-summary", "summary"],
      ["--board-gate", "passed"],
      ["--board-execution-ref", "run-1/step-1"],
      ["--board-priority", "1"],
      ["--board-depends-on", "bt-1"],
      ["--board-flow", "stack"],
      ["--team-run"],
      ["--team-add"],
      ["--team-name", "team"],
      ["--team-goal", "goal"],
      ["--team-lead", "main"],
      ["--team-parallel", "2"],
      ["--team-tasks", "bt-1"],
      ["--team-max-attempts", "2"],
      ["--team-auto-lead"],
      ["--team-max-rounds", "2"],
      ["--team-keep-worktrees"],
      ["some-task"],
    ];
    for (const args of cases) {
      const result = cli(repo, ["--prune", ...args]);
      assert.equal(
        result.code,
        1,
        `--prune ${args.join(" ")} must exit 1 (stdout: ${result.stdout}; stderr: ${result.stderr})`,
      );
    }
    assertFixtureIntact(repo);
  });

  void it("prune-only flags without --prune exit 1", () => {
    const repo = makeFixture();
    const cases: string[][] = [
      ["--older-than", "30d"],
      ["--dry-run"],
      ["--prune-token", `1.${"0".repeat(64)}`],
    ];
    for (const args of cases) {
      const result = cli(repo, args);
      assert.equal(
        result.code,
        1,
        `${args.join(" ")} without --prune must exit 1 (stderr: ${result.stderr})`,
      );
    }
    assertFixtureIntact(repo);
  });

  void it("--service-url is not implemented (ADR pin 1): unknown option with and without --prune", () => {
    const repo = makeFixture();
    for (const args of [
      ["--prune", "--service-url", "http://127.0.0.1:9"],
      ["--service-url", "http://127.0.0.1:9"],
    ]) {
      const result = cli(repo, args);
      assert.equal(result.code, 1, `${args.join(" ")} must exit 1`);
      assert.match(result.stderr, /unknown option/);
    }
    assertFixtureIntact(repo);
  });
});

// ---------------------------------------------------------------------------
// Full contract (card I7): CLI threshold edge, dry-run no-op by filesystem
// snapshot, empty run, dead-source gates, became-live race, token classes,
// lock contention and the cross-kind source abort. Temp fixtures only.
// ---------------------------------------------------------------------------

function makeMinimalRepo(withBoard: boolean): string {
  const repo = fixtureDir("deus-cli-prune-min-");
  fixtureGit(repo, ["init", "-q", "-b", "master"]);
  fixtureGit(repo, ["config", "user.name", "deus-test"]);
  fixtureGit(repo, ["config", "user.email", "deus@example.com"]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n", "utf-8");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-qm", "init"]);
  if (withBoard) {
    const board = openBoard(repo);
    board.close();
  }
  return repo;
}

function addAgedWorktree(repo: string, id: string, when: Date): string {
  const wtPath = path.join(repo, ".deus", "worktrees", id);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  fixtureGit(repo, ["worktree", "add", "-q", "--detach", wtPath, "HEAD"]);
  ageTree(wtPath, when);
  return wtPath;
}

function treeDigest(root: string): string {
  const lines: string[] = [];
  const walk = (rel: string): void => {
    const dir = rel.length > 0 ? path.join(root, rel) : root;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const relPath = rel.length > 0 ? `${rel}/${entry.name}` : entry.name;
      if (relPath === ".git") continue;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        lines.push(`dir ${relPath}`);
        walk(relPath);
      } else if (entry.isFile() && !entry.isSymbolicLink()) {
        const hash = createHash("sha256").update(fs.readFileSync(path.join(root, relPath))).digest("hex");
        lines.push(`file ${relPath} ${hash}`);
      } else {
        lines.push(`other ${relPath}`);
      }
    }
  };
  walk("");
  return lines.join("\n");
}

function corruptBoardFile(repo: string): void {
  const dbPath = path.join(repo, ".deus", "board.db");
  fs.writeFileSync(dbPath, "not-a-sqlite-db\n", "utf-8");
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function addLiveReviewTask(repo: string, artifacts: string[]): void {
  const board = openBoard(repo);
  try {
    const team = board.listTeams().find((item) => item.name === "main");
    assert.ok(team, "the main team should exist");
    const taskId = board.createTask({
      teamId: team.teamId,
      title: "live holder",
      goal: "hold the candidate",
      actor: "main",
    }).boardTaskId;
    const claim = board.claim(taskId, "main");
    assert.ok(claim, "expected to claim the task");
    board.start(taskId, claim.claimToken, `run-i7/${taskId}`);
    board.submit(taskId, claim.claimToken, { status: "passed" }, { summary: "ok", artifacts });
    assert.equal(board.getTask(taskId)?.status, "review");
  } finally {
    board.close();
  }
}

void describe("cli --prune I7: threshold, dry-run snapshot, empty and dead-source gates", () => {
  void it("CLI threshold edge: 60s short of 30d is unlisted, 60s past is a candidate", () => {
    // Invariant: candidate iff age strictly greater than the threshold; the
    // exact 1ms boundary is pinned at module level, here the CLI gate itself.
    const repo = makeMinimalRepo(true);
    const now = Date.now();
    addAgedWorktree(repo, "t-edge-young", new Date(now - DEFAULT_THRESHOLD_MS + 60_000));
    addAgedWorktree(repo, "t-edge-old", new Date(now - DEFAULT_THRESHOLD_MS - 60_000));

    const result = cli(repo, ["--prune"]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^worktree\|t-edge-old\|\d+\|old$/m);
    assert.ok(
      !candidateLines(result.stdout).some((line) => line.includes("t-edge-young")),
      "the 60s-short worktree must not be listed",
    );
  });

  void it("dry-run on a repo without .deus leaves the tree identical and creates no .deus", () => {
    // Invariant M-15: enumeration is read-only, including no .deus creation.
    const repo = makeMinimalRepo(false);
    mergedOldBranch(repo, "deus/old-merged", "old.txt");
    const before = treeDigest(repo);

    const result = cli(repo, ["--prune"]);

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(candidateLines(result.stdout), [], "a missing board fails closed: no candidates");
    assert.equal(fs.existsSync(path.join(repo, ".deus")), false, "dry-run created no .deus");
    assert.equal(treeDigest(repo), before, "the whole tree (outside .git) is identical");
    assert.ok(branchExists(repo, "deus/old-merged"));
  });

  void it("dry-run with a board leaves board.db bytes and mtime unchanged", () => {
    // Invariant M-15: the readonly board open must not write the database.
    const repo = makeFixture();
    const dbPath = path.join(repo, ".deus", "board.db");
    const hashBefore = createHash("sha256").update(fs.readFileSync(dbPath)).digest("hex");
    const mtimeBefore = fs.statSync(dbPath).mtimeMs;

    const result = cli(repo, ["--prune"]);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(candidateLines(result.stdout).length, 2);
    assert.equal(
      createHash("sha256").update(fs.readFileSync(dbPath)).digest("hex"),
      hashBefore,
      "board.db content unchanged",
    );
    assert.equal(fs.statSync(dbPath).mtimeMs, mtimeBefore, "board.db mtime unchanged");
    assertFixtureIntact(repo);
  });

  void it("empty run: dry prints a token with no candidates, delete with it exits 0 deleting nothing", () => {
    // Invariant: an empty listing is a successful no-op in both steps (S2).
    const repo = makeMinimalRepo(true);

    const dry = cli(repo, ["--prune"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.deepEqual(candidateLines(dry.stdout), []);
    const token = tokenFromDryRun(dry.stdout);

    const result = cli(repo, deleteArgs(token));
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!/^deleted\|/m.test(result.stdout), "nothing was deleted");
    assert.ok(branchExists(repo, "master"));
  });

  void it("empty snapshot plus dead board: delete hits the source gate before the token, exit 1", () => {
    // Invariant R3-2: sourcesOk=false aborts before token comparison, even
    // for an empty listing whose hash would otherwise match.
    const repo = makeMinimalRepo(true);
    const dry = cli(repo, ["--prune"]);
    assert.equal(dry.code, 0, dry.stderr);
    const token = tokenFromDryRun(dry.stdout);
    corruptBoardFile(repo);

    const result = cli(repo, deleteArgs(token));

    assert.equal(result.code, 1);
    assert.match(result.stderr, /source/);
    assert.ok(!/^deleted\|/m.test(result.stdout), "nothing was deleted");
    assert.ok(branchExists(repo, "master"));
  });

  void it("broken board on dry-run fails closed: exit 0, zero candidates, source-error skips", () => {
    // Invariant: a dead liveness source yields no candidates in dry-run too.
    const repo = makeFixture();
    corruptBoardFile(repo);

    const result = cli(repo, ["--prune"]);

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(candidateLines(result.stdout), []);
    assert.match(result.stdout, /^skipped\|worktree\|t-old\|[^|]*source-error$/m);
    assertFixtureIntact(repo);
  });

  void it("false-old worktree at CLI level: a fresh file in a subdirectory unlists an aged worktree", () => {
    // Invariant M-14: the newest mtime anywhere in the tree is the basis.
    const repo = makeFixture();
    const wtPath = worktreePath(repo);
    fs.mkdirSync(path.join(wtPath, "sub"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "sub", "fresh.txt"), "fresh\n", "utf-8");

    const result = cli(repo, ["--prune"]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^branch\|deus\/old-merged\|\d+\|old$/m);
    assert.ok(
      !candidateLines(result.stdout).some((line) => line.includes("t-old")),
      "the fresh subdirectory file makes the worktree young at CLI level too",
    );
  });

  void it("became live between dry-run and delete: token mismatch exit 1, everything intact", () => {
    // Invariant: the candidate set changed (live now), so the old token no
    // longer matches the recomputed listing and nothing is deleted.
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    addLiveReviewTask(repo, ["deus/old-merged", worktreePath(repo)]);

    const result = cli(repo, deleteArgs(token));

    assert.equal(result.code, 1);
    assert.match(result.stderr, /dry-run/);
    assert.ok(!/^deleted\|/m.test(result.stdout));
    assertFixtureIntact(repo);
  });
});

void describe("cli --prune I7: token classes and lock contention", () => {
  void it("token classes: future, abc.<hash>, hash-only, empty hash, dotless and 3601s all exit 1 intact", () => {
    // Invariant: only `<issued>.<sha256>` with 0 <= age <= 3600 and a hash
    // equal to the recomputed listing may delete. (3601s recomputed in the
    // dedicated stale test above; here the dry hash is reused.)
    const repo = makeFixture();
    const dryToken = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    const [issued, hash] = dryToken.split(".") as [string, string];
    const nowSec = Math.floor(Date.now() / 1000);
    const cases: Array<[string, string]> = [
      ["future issued", `${nowSec + 3600}.${hash}`],
      ["non-numeric issued", `abc.${hash}`],
      ["hash without issued", hash],
      ["empty hash", `${issued}.`],
      ["issued without dot", issued],
      ["malformed without dot", "not-a-token"],
      ["stale 3601s", `${nowSec - 3601}.${hash}`],
    ];
    for (const [label, token] of cases) {
      const result = cli(repo, deleteArgs(token));
      assert.equal(result.code, 1, `${label} token must exit 1 (stderr: ${result.stderr})`);
      assertFixtureIntact(repo);
    }
  });

  void it("a boundary-adjacent token (issued 3595s ago, correct hash) is valid and deletes the listed", () => {
    // Exact 3600 equality cannot be spawned reliably (process startup ticks
    // the clock); it is pinned by code reading instead: TTL 3600 at
    // cli.ts PRUNE_TOKEN_TTL_SEC and the inclusive `ageSec <= TTL` check.
    // A live 3601s token is rejected by the class test above, so the live
    // boundary is bracketed at 3595/3601 with code-pinned equality at 3600.
    const repo = makeFixture();
    const dryToken = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    const hash = dryToken.split(".")[1] as string;
    const nearBoundary = `${Math.floor(Date.now() / 1000) - 3595}.${hash}`;

    const result = cli(repo, deleteArgs(nearBoundary));

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^deleted\|worktree\|t-old$/m);
    assert.match(result.stdout, /^deleted\|branch\|deus\/old-merged$/m);
    assert.ok(!fs.existsSync(worktreePath(repo)));
    assert.ok(!branchExists(repo, "deus/old-merged"));
  });

  void it("lock-busy delete: a held prune lock exits 1 with the fixture intact, releases cleanly", () => {
    // Invariant: deletion runs only under the project lock; a busy lock
    // aborts before any recompute or deletion.
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    const lock = acquireProjectLock(repo, "prune-i7-holder", "prune");
    try {
      const result = cli(repo, deleteArgs(token));
      assert.equal(result.code, 1);
      assert.match(result.stderr, /lock is busy/);
      assertFixtureIntact(repo);
    } finally {
      lock.release();
    }
    assert.equal(fs.existsSync(path.join(repo, ".deus", "run.lock")), false, "lock released");
  });
});

function installFsmonitorBoardBreaker(repo: string): void {
  // The worktree delete phase runs `git status` in the worktree before its
  // liveness recheck. Pointing core.fsmonitor at a hook that corrupts the
  // board makes the source die deterministically inside that phase: the
  // token-check snapshot (no status) still passes, the recheck aborts.
  const dbPath = path.join(repo, ".deus", "board.db");
  const scriptPath = path.join(repo, ".git", "fsmonitor-board-breaker.sh");
  const script = [
    "#!/bin/sh",
    `printf 'garbage-not-sqlite\\n' > '${dbPath}'`,
    `rm -f '${dbPath}-wal' '${dbPath}-shm'`,
    "printf 'tok1\\0'",
    "",
  ].join("\n");
  fs.writeFileSync(scriptPath, script, "utf-8");
  fs.chmodSync(scriptPath, 0o755);
  fixtureGit(repo, ["config", "core.fsmonitor", scriptPath]);
}

void describe("cli --prune I7: cross-kind source abort", () => {
  void it("worktree-phase source death aborts the branch phase itself: exit 1, zero deletions", () => {
    // Invariant: source-error in the worktree recheck sets the CLI abort;
    // the branch phase rechecks, meets the same broken source and deletes
    // nothing on its own. Exit 1, fixture fully intact.
    const repo = makeFixture();
    const token = tokenFromDryRun(cli(repo, ["--prune"]).stdout);
    installFsmonitorBoardBreaker(repo);

    const result = cli(repo, deleteArgs(token));

    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stdout, /^skipped\|worktree\|t-old\|source-error$/m);
    assert.match(result.stdout, /^skipped\|branch\|deus\/old-merged\|source-error$/m);
    assert.ok(!/^deleted\|/m.test(result.stdout), "no object of either kind was deleted");
    assertFixtureIntact(repo);
  });
});
