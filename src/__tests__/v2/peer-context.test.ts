import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

import type { Board } from "../../v2/board.ts";
import { openBoard } from "../../v2/board.ts";
import {
  buildPeerContext,
  PEER_CONTEXT_MAX_CHARS,
  PEER_COOPERATION_RULES,
  shortRunId,
  type PeerContextArgs,
} from "../../v2/peer-context.ts";
import { writeTeamRecord, type TeamTaskRecord } from "../../v2/team-state.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-peer-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A repo with one baseline commit; the baseline head is what peer diffs use. */
function makeRepo(): { dir: string; baseline: string; start: string } {
  const dir = tempDir();
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "deus-test");
  git(dir, "config", "user.email", "deus@example.com");
  fs.writeFileSync(path.join(dir, "readme.md"), "base\n", "utf-8");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return {
    dir,
    baseline: git(dir, "rev-parse", "--short", "HEAD"),
    start: git(dir, "rev-parse", "--abbrev-ref", "HEAD"),
  };
}

function makeTeam(dir: string): { board: Board; teamId: string } {
  const board = openBoard(dir);
  const main = board.getTeamByName("main");
  assert.ok(main);
  return { board, teamId: main.teamId };
}

function addCard(board: Board, teamId: string, title: string): string {
  return board.createTask({ teamId, title, goal: `goal for ${title}`, actor: "lead" })
    .boardTaskId;
}

interface Commit {
  message: string;
  file: string;
  content: string;
}

/** A ~850-character path built from 20 nested directories (segments < 255). */
function longFilePath(index: number): string {
  const segments: string[] = [];
  for (let depth = 0; depth < 20; depth += 1) {
    segments.push(`seg${index}-${depth}-${"x".repeat(34)}`);
  }
  return `${segments.join("/")}/f.txt`;
}

/** Cuts `branch` at `base`, adds the commits, then returns to `start`. */
function addBranch(
  dir: string,
  base: string,
  start: string,
  branch: string,
  commits: Commit[],
): void {
  git(dir, "checkout", "-q", "-B", branch, base);
  for (const commit of commits) {
    fs.writeFileSync(path.join(dir, commit.file), commit.content, "utf-8");
    git(dir, "add", "-A", "--", commit.file);
    git(dir, "commit", "-qm", commit.message);
  }
  git(dir, "checkout", "-q", start);
}

it("summary block carries card, branch, commit, shortstat and note on one line", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-summary";
  const short = shortRunId(runId);

  const sib = addCard(board, teamId, "Sibling card");
  const branch = `deus/t-${sib}-a1-${short}`;
  addBranch(dir, baseline, start, branch, [
    { message: "feat: sibling work", file: "sibling.txt", content: "hello\n" },
  ]);
  board.addMessage(sib, "worker", "Found a race in the parser");
  const self = addCard(board, teamId, "Self card");

  // `off` is a team mode, not a peer mode: the module has no off branch.
  // @ts-expect-error "off" is not assignable to "summary" | "full".
  const offMode: "summary" | "full" = "off";
  assert.equal(offMode, "off");

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: self,
    mode: "summary",
    baselineHead: baseline,
    board,
  });

  assert.equal(
    text.split("\n")[0],
    "Соседние ветки этого прогона (тот же run, только чтение — пиши только в свою ветку):",
  );

  const entry = text.split("\n").find((line) => line.includes("«Sibling card»"));
  assert.ok(entry);
  assert.equal(entry.split("\n").length, 1);
  assert.ok(entry.startsWith(`- ${sib} «Sibling card» [backlog]: ветка ${branch}`));
  assert.ok(entry.includes(`; коммит ${git(dir, "log", "--format=%h %s", "-n", "1", branch)}`));
  assert.ok(entry.includes("; 1 file changed"));
  assert.ok(entry.includes("; заметка: «Found a race in the parser»"));

  assert.ok(!text.includes("«Self card»"));
  for (const rule of PEER_COOPERATION_RULES) assert.ok(text.includes(rule));
  assert.deepEqual(text.split("\n").slice(-4), [
    "Правила кооперации с соседями:",
    ...PEER_COOPERATION_RULES,
  ]);
});

it("full block is richer than summary and carries no patch text", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-full";
  const short = shortRunId(runId);

  const sib = addCard(board, teamId, "Sibling card");
  const branch = `deus/t-${sib}-a1-${short}`;
  addBranch(dir, baseline, start, branch, [
    { message: "feat: first step", file: "sibling.txt", content: "MARKERPLUS one\n" },
    { message: "fix: second step", file: "sibling.txt", content: "MARKERPLUS one\ntwo\n" },
  ]);
  board.addMessage(sib, "worker", "first note");
  board.addMessage(sib, "worker", "second note");

  const args: PeerContextArgs = {
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "summary",
    baselineHead: baseline,
    board,
  };
  const summary = await buildPeerContext(args);
  const full = await buildPeerContext({ ...args, mode: "full" });

  assert.ok(full.length > summary.length);
  assert.ok(full.includes(`  коммиты: `));
  assert.ok(full.includes("feat: first step"));
  assert.ok(full.includes("fix: second step"));
  assert.ok(full.includes("  diffstat: 1 file changed"));
  assert.ok(full.includes("    sibling.txt |"));
  assert.ok(full.includes("  заметки: «second note»; «first note»"));

  assert.ok(!full.includes("@@"));
  assert.ok(!full.includes("diff --git"));
  assert.ok(!full.includes("MARKERPLUS"));
  assert.ok(!full.includes("+one"));

  assert.ok(summary.includes("коммит "));
  assert.ok(!summary.includes("  коммиты:"));
});

it("excludes self, other runs, other teams, baseline and scratch", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-exclusions";
  const short = shortRunId(runId);
  const otherShort = shortRunId("another-run");

  const self = addCard(board, teamId, "Self card");
  const sib = addCard(board, teamId, "Sibling card");
  const otherTeam = board.createTeam({ name: "other-team", goal: "other", leadAgent: "lead" });
  const otherCard = addCard(board, otherTeam.teamId, "Other team card");

  addBranch(dir, baseline, start, `deus/t-${self}-a1-${short}`, [
    { message: "self work", file: "self.txt", content: "self\n" },
  ]);
  addBranch(dir, baseline, start, `deus/t-${sib}-a1-${short}`, [
    { message: "sibling work", file: "sib.txt", content: "sib\n" },
  ]);
  addBranch(dir, baseline, start, `deus/t-${otherCard}-a1-${short}`, [
    { message: "other team work", file: "other.txt", content: "other\n" },
  ]);
  addBranch(dir, baseline, start, `deus/t-${sib}-a1-${otherShort}`, [
    { message: "other run work", file: "otherrun.txt", content: "other run\n" },
  ]);
  addBranch(dir, baseline, start, `deus/baseline-${short}`, [
    { message: "baseline branch work", file: "baseline.txt", content: "baseline\n" },
  ]);
  addBranch(dir, baseline, start, `deus/scratch-${short}-1`, [
    { message: "scratch work", file: "scratch.txt", content: "scratch\n" },
  ]);

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: self,
    mode: "summary",
    baselineHead: baseline,
    board,
  });

  assert.equal(text.split("\n").filter((line) => line.startsWith("- bt-")).length, 1);
  assert.ok(text.includes("«Sibling card»"));
  assert.ok(!text.includes("«Self card»"));
  assert.ok(!text.includes("«Other team card»"));
  assert.ok(!text.includes(`a1-${otherShort}`));
  assert.ok(!text.includes(`deus/baseline-${short}`));
  assert.ok(!text.includes(`deus/scratch-${short}-1`));
});

it("keeps only the highest attempt of a card", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-attempts";
  const short = shortRunId(runId);

  const sib = addCard(board, teamId, "Sibling card");
  const first = `deus/t-${sib}-a1-${short}`;
  const second = `deus/t-${sib}-a2-${short}`;
  addBranch(dir, baseline, start, first, [
    { message: "first attempt work", file: "sib.txt", content: "one\n" },
  ]);
  addBranch(dir, baseline, start, second, [
    { message: "second attempt work", file: "sib.txt", content: "one\ntwo\n" },
  ]);

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "summary",
    baselineHead: baseline,
    board,
  });

  assert.equal(text.split("\n").filter((line) => line.startsWith("- bt-")).length, 1);
  assert.ok(text.includes(`ветка ${second}`));
  assert.ok(!text.includes(`ветка ${first}`));
  assert.ok(text.includes("second attempt work"));
  assert.ok(!text.includes("first attempt work"));
});

it("is byte-identical across calls and ordered by taskId", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-determinism";
  const short = shortRunId(runId);

  // Created out of sorted order on purpose: the block must not follow it.
  const zeta = addCard(board, teamId, "Zeta card");
  const alpha = addCard(board, teamId, "Alpha card");
  const mid = addCard(board, teamId, "Mid card");
  addBranch(dir, baseline, start, `deus/t-${zeta}-a1-${short}`, [
    { message: "zeta work", file: "zeta.txt", content: "z\n" },
  ]);
  addBranch(dir, baseline, start, `deus/t-${alpha}-a1-${short}`, [
    { message: "alpha work", file: "alpha.txt", content: "a\n" },
  ]);
  addBranch(dir, baseline, start, `deus/t-${mid}-a1-${short}`, [
    { message: "mid work", file: "mid.txt", content: "m\n" },
  ]);

  const args: PeerContextArgs = {
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "full",
    baselineHead: baseline,
    board,
  };
  const first = await buildPeerContext(args);
  const second = await buildPeerContext(args);

  assert.equal(first, second);

  const positions = [zeta, alpha, mid]
    .sort()
    .map((taskId) => first.indexOf(`- ${taskId} «`));
  assert.ok(positions.every((position) => position > 0));
  assert.deepEqual(
    positions,
    [...positions].sort((a, b) => a - b),
  );
});

it("reports no neighbors with the rules intact", async () => {
  const { dir } = makeRepo();
  const { board, teamId } = makeTeam(dir);

  const text = await buildPeerContext({
    projectDir: dir,
    runId: "run-empty",
    teamId,
    selfTaskId: "self",
    mode: "summary",
    board,
  });

  assert.equal(
    text,
    [
      "Соседние ветки этого прогона (тот же run, только чтение — пиши только в свою ветку):",
      "Соседних веток пока нет.",
      "Правила кооперации с соседями:",
      ...PEER_COOPERATION_RULES,
    ].join("\n"),
  );
});

it("caps the block at the limit and keeps rules, marker and clipped fields", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-limit";
  const short = shortRunId(runId);

  const longTitle = "T".repeat(200);
  const longSubject = "S".repeat(200);
  const longNote = "N".repeat(500);

  for (let index = 0; index < 30; index += 1) {
    const card = addCard(board, teamId, `${longTitle} ${index}`);
    addBranch(dir, baseline, start, `deus/t-${card}-a1-${short}`, [
      { message: `feat: ${longSubject} ${index}`, file: `f${index}.txt`, content: `${index}\n` },
    ]);
    board.addMessage(card, "worker", `${longNote} ${index}`);
  }

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "full",
    baselineHead: baseline,
    board,
  });

  assert.ok(text.length <= PEER_CONTEXT_MAX_CHARS, `length ${text.length}`);
  assert.match(
    text,
    /… ещё \d+ сосед\(ов\) сводки не показано \(лимит символов\)/,
  );
  assert.deepEqual(text.split("\n").slice(-4), [
    "Правила кооперации с соседями:",
    ...PEER_COOPERATION_RULES,
  ]);

  // title 200 -> 120, note 500 -> 400, subject 200 -> 120, all cut with `…`.
  assert.ok(text.includes(`${"T".repeat(119)}…`));
  assert.ok(!text.includes("T".repeat(120)));
  assert.ok(text.includes(`${"N".repeat(399)}…`));
  assert.ok(!text.includes("N".repeat(400)));
  assert.ok(!text.includes("S".repeat(120)));
});

it("drops the diffstat without a baseline and keeps commits", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-no-baseline";
  const short = shortRunId(runId);

  const sib = addCard(board, teamId, "Sibling card");
  const branch = `deus/t-${sib}-a1-${short}`;
  addBranch(dir, baseline, start, branch, [
    { message: "feat: sibling work", file: "sibling.txt", content: "hello\n" },
  ]);

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "full",
    board,
  });

  assert.ok(text.includes(`ветка ${branch}`));
  assert.ok(text.includes("  коммиты: "));
  assert.ok(text.includes("feat: sibling work"));
  assert.ok(!text.includes("diffstat:"));
  assert.deepEqual(text.split("\n").slice(-4), [
    "Правила кооперации с соседями:",
    ...PEER_COOPERATION_RULES,
  ]);

  const empty = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "full",
    baselineHead: "",
    board,
  });
  assert.ok(!empty.includes("diffstat:"));
});

it("clips one oversized entry so the header and the rules survive whole", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-oversized-entry";
  const short = shortRunId(runId);

  const sib = addCard(board, teamId, "Sibling card");
  const branch = `deus/t-${sib}-a1-${short}`;

  // 12 files with ~850-character paths. Non-tty git truncates `diff --stat`
  // lines to ~80 columns, so the wide COLUMNS is what makes the single entry
  // exceed the ceiling (the verifier's D-1 reproduction).
  const commits: Commit[] = [];
  for (let index = 0; index < 12; index += 1) {
    const file = longFilePath(index);
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    commits.push({ message: `feat: long path ${index}`, file, content: `${index}\n` });
  }

  const previousColumns = process.env.COLUMNS;
  process.env.COLUMNS = "5000";
  let text: string;
  try {
    addBranch(dir, baseline, start, branch, commits);
    board.addMessage(sib, "worker", "first note");
    board.addMessage(sib, "worker", "second note");

    text = await buildPeerContext({
      projectDir: dir,
      runId,
      teamId,
      selfTaskId: "self",
      mode: "full",
      baselineHead: baseline,
      board,
    });
  } finally {
    if (previousColumns === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = previousColumns;
  }

  assert.ok(text.length <= PEER_CONTEXT_MAX_CHARS, `length ${text.length}`);
  assert.equal(
    text.split("\n")[0],
    "Соседние ветки этого прогона (тот же run, только чтение — пиши только в свою ветку):",
  );
  assert.deepEqual(text.split("\n").slice(-4), [
    "Правила кооперации с соседями:",
    ...PEER_COOPERATION_RULES,
  ]);
  for (const rule of PEER_COOPERATION_RULES) assert.ok(text.includes(rule));

  // The single entry is shown clipped, not dropped: its header line survives
  // and the cut is marked with `…`; one entry means no overflow marker.
  assert.ok(text.includes(`- ${sib} «Sibling card»`));
  assert.ok(text.includes("…"));
  assert.ok(!text.includes("не показано"));
});

it("keeps header, rules and the marker while hiding the overflow tail", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-many-peers";
  const short = shortRunId(runId);

  for (let index = 0; index < 35; index += 1) {
    const card = addCard(board, teamId, `Peer card ${index} ${"T".repeat(150)}`);
    addBranch(dir, baseline, start, `deus/t-${card}-a1-${short}`, [
      { message: `feat: peer ${index} ${"S".repeat(150)}`, file: `f${index}.txt`, content: `${index}\n` },
    ]);
    board.addMessage(card, "worker", `${"N".repeat(250)} ${index}`);
  }

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "summary",
    baselineHead: baseline,
    board,
  });

  assert.ok(text.length <= PEER_CONTEXT_MAX_CHARS, `length ${text.length}`);
  assert.equal(
    text.split("\n")[0],
    "Соседние ветки этого прогона (тот же run, только чтение — пиши только в свою ветку):",
  );
  assert.ok(text.includes("Правила кооперации с соседями:"));
  for (const rule of PEER_COOPERATION_RULES) assert.ok(text.includes(rule));
  assert.match(text, /… ещё \d+ сосед\(ов\) сводки не показано \(лимит символов\)/);
  assert.deepEqual(text.split("\n").slice(-4), [
    "Правила кооперации с соседями:",
    ...PEER_COOPERATION_RULES,
  ]);

  // Shown entries stay whole one-line entries; only the hidden tail is marked.
  const entryLines = text.split("\n").filter((line) => line.startsWith("- bt-"));
  assert.ok(entryLines.length >= 1);
  for (const line of entryLines) {
    assert.ok(line.includes("[backlog]"));
    assert.ok(line.includes("ветка deus/t-"));
  }
});

it("never leaves a lone surrogate when clipping fields at the boundary", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-surrogate-boundary";
  const short = shortRunId(runId);

  const sib = addCard(board, teamId, "Emoji card");
  const branch = `deus/t-${sib}-a1-${short}`;
  addBranch(dir, baseline, start, branch, [
    { message: "feat: emoji work", file: "sibling.txt", content: "hello\n" },
  ]);
  // Older note (450 chars): the 400-char full limit cuts between the halves of
  // the emoji. Newer note (300 chars): the 200-char summary limit does the same.
  board.addMessage(sib, "worker", `${"a".repeat(398)}\u{1F600}${"b".repeat(50)}`);
  board.addMessage(sib, "worker", `${"c".repeat(198)}\u{1F600}${"d".repeat(100)}`);

  const args: PeerContextArgs = {
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: "self",
    mode: "summary",
    baselineHead: baseline,
    board,
  };
  const summary = await buildPeerContext(args);
  const full = await buildPeerContext({ ...args, mode: "full" });

  const loneSurrogate =
    /(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF]($|[^\uDC00-\uDFFF])/;
  assert.ok(!loneSurrogate.test(summary), "summary keeps paired surrogates");
  assert.ok(!loneSurrogate.test(full), "full keeps paired surrogates");

  // summary: newest note (300) clipped at 200 — the pair is dropped whole.
  assert.ok(summary.includes(`${"c".repeat(198)}…`));
  assert.ok(!summary.includes("d".repeat(100)));
  // full: older note (450) clipped at 400 — same guarantee on the other limit.
  assert.ok(full.includes(`${"a".repeat(398)}…`));
  assert.ok(!full.includes("b".repeat(50)));
});

/** A valid team checkpoint for `runId` carrying the given task records. */
function writeRunRecord(dir: string, runId: string, teamId: string, tasks: TeamTaskRecord[]): void {
  const now = new Date().toISOString();
  writeTeamRecord(dir, {
    version: 1,
    kind: "team",
    runId,
    teamId,
    model: "opencode-go/deepseek-v4.1-flash",
    checks: [],
    createdAt: now,
    updatedAt: now,
    status: "waiting",
    tasks,
    summary: {
      merged: tasks.filter((task) => task.status === "merged").length,
      review: 0,
      blocked: 0,
      errors: 0,
      skipped: 0,
      waiting: 0,
      rounds: 1,
      cost: 0,
      costKnown: true,
      leadCost: 0,
      leadCostKnown: true,
      costCapped: false,
    },
  });
}

it("keeps a merged neighbor from the run record after its branch was removed", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-recordonly";
  const short = shortRunId(runId);

  const sib = addCard(board, teamId, "Merged sibling");
  const branch = `deus/t-${sib}-a1-${short}`;
  addBranch(dir, baseline, start, branch, [
    { message: "feat: merged work", file: "merged.txt", content: "done\n" },
  ]);
  const commit = git(dir, "rev-parse", branch);
  git(dir, "branch", "-D", branch);
  board.addMessage(sib, "worker", "Merged neighbor found the shared trap");
  const self = addCard(board, teamId, "Self card");

  writeRunRecord(dir, runId, teamId, [
    {
      boardTaskId: sib,
      title: "Merged sibling",
      status: "merged",
      boardStatus: "done",
      branch,
      commit,
    },
  ]);

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: self,
    mode: "summary",
    baselineHead: baseline,
    board,
  });

  const entry = text.split("\n").find((line) => line.includes("«Merged sibling»"));
  assert.ok(entry);
  assert.ok(
    entry.startsWith(
      `- ${sib} «Merged sibling» [${board.getTask(sib)?.status}]: ветка ${branch}`,
    ),
    entry,
  );
  assert.ok(
    entry.includes(`; коммит ${git(dir, "log", "--format=%h %s", "-n", "1", commit)}`),
    "the commit is read through the recorded sha",
  );
  assert.ok(entry.includes("; 1 file changed"), "the diffstat is computed against the baseline");
  assert.ok(entry.includes("; заметка: «Merged neighbor found the shared trap»"));
  assert.ok(text.length <= PEER_CONTEXT_MAX_CHARS);
});

it("ignores a foreign record, excludes self and skips records without branch or commit", async () => {
  const { dir, baseline, start } = makeRepo();
  const { board, teamId } = makeTeam(dir);
  const runId = "run-recordfilters";
  const short = shortRunId(runId);

  const self = addCard(board, teamId, "Self card");
  const sib = addCard(board, teamId, "Sibling card");
  const bare = addCard(board, teamId, "Bare record card");

  // The sibling's commit lives in the repo, but its branch is gone (merged).
  const sibBranch = `deus/t-${sib}-a1-${short}`;
  addBranch(dir, baseline, start, sibBranch, [
    { message: "feat: sibling work", file: "sib.txt", content: "sib\n" },
  ]);
  const sibCommit = git(dir, "rev-parse", sibBranch);
  git(dir, "branch", "-D", sibBranch);

  // A record of another team is ignored as a whole.
  writeRunRecord(dir, runId, "foreign-team", [
    {
      boardTaskId: sib,
      title: "Sibling card",
      status: "merged",
      branch: sibBranch,
      commit: sibCommit,
    },
  ]);
  const foreign = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: self,
    mode: "summary",
    baselineHead: baseline,
    board,
  });
  assert.ok(foreign.includes("Соседних веток пока нет"), "a foreign record leaks not");

  // The own record: self is excluded, the bare record (no branch, no commit)
  // is skipped, and only the sibling survives.
  writeRunRecord(dir, runId, teamId, [
    {
      boardTaskId: sib,
      title: "Sibling card",
      status: "merged",
      branch: sibBranch,
      commit: sibCommit,
    },
    {
      boardTaskId: self,
      title: "Self card",
      status: "merged",
      branch: `deus/t-${self}-a1-${short}`,
      commit: sibCommit,
    },
    { boardTaskId: bare, title: "Bare record card", status: "merged" },
  ]);

  const text = await buildPeerContext({
    projectDir: dir,
    runId,
    teamId,
    selfTaskId: self,
    mode: "summary",
    baselineHead: baseline,
    board,
  });

  const entries = text.split("\n").filter((line) => line.startsWith("- bt-"));
  assert.equal(entries.length, 1, "only the sibling survives");
  assert.ok(entries[0].startsWith(`- ${sib} «Sibling card»`));
  assert.ok(entries[0].includes(`ветка ${sibBranch}`));
  assert.ok(entries[0].includes(`; коммит ${git(dir, "log", "--format=%h %s", "-n", "1", sibCommit)}`));
  assert.ok(!text.includes("«Self card»"), "self is excluded");
  assert.ok(!text.includes("«Bare record card»"), "a record without branch or commit is skipped");
});