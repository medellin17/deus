import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { openBoard, type BoardTask } from "../../v2/board.ts";
import { acquireProjectLock } from "../../v2/lock.ts";
import { planHashOf } from "../../v2/plan-board-core.ts";
import type { StackPlan, StackPlanCard } from "../../v2/stack-plan.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-bfp-"));
  tempDirs.push(dir);
  return dir;
}

void after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/v2/cli.ts", ...args], {
    cwd: repoRoot,
    encoding: "utf-8",
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function cliAsync(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/v2/cli.ts", ...args], {
      cwd: repoRoot,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function card(partial: Partial<StackPlanCard> & { id: string }): StackPlanCard {
  return {
    title: `Title ${partial.id}`,
    why: `Why ${partial.id}`,
    what: `What ${partial.id}`,
    how: [`How ${partial.id} one`],
    dependsOn: [],
    degradation: `Degradation ${partial.id}`,
    checks: [`check ${partial.id}`],
    rollback: `Rollback ${partial.id}`,
    ...partial,
  };
}

/** A, B are disjoint layer-0 cards; C is layer 1 and depends on both. */
function fixturePlan(): StackPlan {
  return {
    goal: "Ship the thing",
    cards: [
      card({ id: "a", files: ["src/a.ts"] }),
      card({ id: "b", files: ["src/b.ts"] }),
      card({ id: "c", dependsOn: ["a", "b"], files: ["src/c.ts"], kind: "mechanical" }),
    ],
  };
}

const C1 = { fanout: { implement: { mode: "C1", maxParallel: 3 } } };

interface Setup {
  dir: string;
  planFile: string;
  planHash: string;
  teamId: string;
}

/** Temp project with `deus.json`, a board holding one team and a plan file. */
function setup(options: { deus?: Record<string, unknown>; team?: string } = {}): Setup {
  const dir = tempDir();
  if (options.deus !== undefined) {
    fs.writeFileSync(path.join(dir, "deus.json"), `${JSON.stringify(options.deus, null, 2)}\n`, "utf-8");
  }
  const teamName = options.team ?? "coding";
  const team = cli(["--team-add", "--team-name", teamName, "--team-goal", "coding team", "--cwd", dir]);
  assert.equal(team.code, 0, team.stderr);
  const teamId = team.stdout.match(/^team: (team-\S+)$/m)?.[1];
  assert.ok(teamId !== undefined, `no team id in ${JSON.stringify(team.stdout)}`);

  const planFile = path.join(dir, "plan.json");
  const bytes = Buffer.from(`${JSON.stringify(fixturePlan(), null, 2)}\n`, "utf8");
  fs.writeFileSync(planFile, bytes);
  return { dir, planFile, planHash: planHashOf(bytes), teamId };
}

function boardFromPlan(s: Setup, extra: string[] = []): { code: number; stdout: string; stderr: string } {
  return cli(["--board-from-plan", s.planFile, "--team-name", "coding", ...extra, "--cwd", s.dir]);
}

function listTasks(dir: string): BoardTask[] {
  const board = openBoard(dir, { readonly: true });
  try {
    return board.list({});
  } finally {
    board.close();
  }
}

void describe("cli --board-from-plan", () => {
  void it("creates tasks from an accepted plan and prints mapping", () => {
    const s = setup({ deus: C1 });

    const result = boardFromPlan(s);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^plan: ${s.planHash}$`, "m"));
    assert.match(result.stdout, /^team: coding \(team-\S+\)$/m);
    assert.match(result.stdout, /^  a -> bt-\S+ layer=0 /m);
    assert.match(result.stdout, /^  b -> bt-\S+ layer=0 /m);
    assert.match(result.stdout, /^  c -> bt-\S+ layer=1 /m);
    assert.match(result.stdout, /^mapping: \S+fanout\S+$/m);

    const taskIdByCard = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const match = /^  ([abc]) -> (bt-\S+) /.exec(line);
      if (match !== null) taskIdByCard.set(match[1], match[2]);
    }
    assert.equal(taskIdByCard.size, 3);

    const tasks = listTasks(s.dir);
    assert.equal(tasks.length, 3);
    assert.ok(tasks.every((task) => task.flow === "session"));
    const byId = new Map(tasks.map((task) => [task.boardTaskId, task]));
    const c = byId.get(taskIdByCard.get("c") as string);
    assert.ok(c, "card c must exist on the board");
    assert.deepEqual(
      [...c.dependsOn].sort(),
      [taskIdByCard.get("a"), taskIdByCard.get("b")].sort(),
    );

    const mappingFile = path.join(s.dir, ".deus", "fanout", s.teamId, `${s.planHash}.json`);
    assert.ok(fs.existsSync(mappingFile), `mapping file missing: ${mappingFile}`);

    // The existing board view shows the three tasks; board.ts stays untouched.
    const board = cli(["--board", "--cwd", s.dir]);
    assert.equal(board.code, 0, board.stderr);
    const taskLines = board.stdout.split("\n").filter((line) => /^\s{2}\[backlog\] bt-/.test(line));
    assert.equal(taskLines.length, 3);
  });

  void it("does nothing when the adapter is disabled", () => {
    for (const deus of [undefined, { fanout: { implement: { mode: "off", maxParallel: 3 } } }]) {
      const s = setup({ deus });
      const added = cli(["--board-task", "add", "--board-title", "existing", "--board-goal", "g", "--cwd", s.dir]);
      assert.equal(added.code, 0, added.stderr);

      const result = boardFromPlan(s);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /error: invalid_input: adapter is disabled; set fanout\.implement\.mode="C1"/);
      assert.equal(listTasks(s.dir).length, 1, "the disabled adapter must not touch the board");
    }
  });

  void it("refuses before writing on an invalid plan", () => {
    const broken = setup({ deus: C1 });
    fs.writeFileSync(broken.planFile, "{ not json", "utf-8");
    const r1 = boardFromPlan(broken);
    assert.equal(r1.code, 1);
    assert.match(r1.stderr, /error: invalid_input: invalid plan file/);
    assert.equal(listTasks(broken.dir).length, 0);

    const tooMany = setup({ deus: C1 });
    const cards: StackPlanCard[] = [];
    for (let i = 0; i < 9; i += 1) cards.push(card({ id: `c${i}`, files: [`src/c${i}.ts`] }));
    fs.writeFileSync(tooMany.planFile, `${JSON.stringify({ goal: "Ship the thing", cards }, null, 2)}\n`, "utf-8");
    const r2 = boardFromPlan(tooMany);
    assert.equal(r2.code, 1);
    assert.match(r2.stderr, /error: invalid_input: invalid plan file/);
    assert.equal(listTasks(tooMany.dir).length, 0);

    const dangling = setup({ deus: C1 });
    const plan = fixturePlan();
    plan.cards[2].dependsOn = ["z"];
    fs.writeFileSync(dangling.planFile, `${JSON.stringify(plan, null, 2)}\n`, "utf-8");
    const r3 = boardFromPlan(dangling);
    assert.equal(r3.code, 1);
    assert.match(r3.stderr, /error: invalid_input: invalid plan file/);
    assert.equal(listTasks(dangling.dir).length, 0);
  });

  void it("refuses a repeat with the same hash and a drift with live tasks", () => {
    const s = setup({ deus: C1 });
    const first = boardFromPlan(s);
    assert.equal(first.code, 0, first.stderr);

    const repeat = boardFromPlan(s);
    assert.equal(repeat.code, 1);
    assert.match(repeat.stderr, new RegExp(`error: invalid_input: plan ${s.planHash} was already created`));
    assert.equal(listTasks(s.dir).length, 3, "the refused repeat must not change the task count");

    const plan = fixturePlan();
    plan.cards[0].title = "Changed title";
    fs.writeFileSync(s.planFile, `${JSON.stringify(plan, null, 2)}\n`, "utf-8");
    const drift = boardFromPlan(s);
    assert.equal(drift.code, 1);
    assert.match(drift.stderr, new RegExp(`error: invalid_input: stale-live: plan ${s.planHash}`));
    const tasks = listTasks(s.dir);
    assert.equal(tasks.length, 3);
    assert.ok(tasks.every((task) => task.status === "backlog"), "the drift must not change the statuses");
  });

  void it("refuses while a team run holds the project lock", () => {
    const s = setup({ deus: C1 });
    const lock = acquireProjectLock(s.dir, "run-test", "team");
    try {
      const result = boardFromPlan(s);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /error: run_busy:/);
      assert.equal(listTasks(s.dir).length, 0);
    } finally {
      lock.release();
    }
  });

  void it("two concurrent adapters create exactly one set", async () => {
    const s = setup({ deus: C1 });
    const args = ["--board-from-plan", s.planFile, "--team-name", "coding", "--cwd", s.dir];
    const [first, second] = await Promise.all([cliAsync(args), cliAsync(args)]);
    const codes = [first.code, second.code].sort((a, b) => a - b);
    assert.deepEqual(codes, [0, 1], JSON.stringify({ first, second }));

    assert.equal(listTasks(s.dir).length, 3);
    const mappingDir = path.join(s.dir, ".deus", "fanout", s.teamId);
    const mappings = fs
      .readdirSync(mappingDir)
      .filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
    assert.equal(mappings.length, 1);
  });

  void it("requires an existing team and a team name", () => {
    const s = setup({ deus: C1, team: "other" });

    const noName = cli(["--board-from-plan", s.planFile, "--cwd", s.dir]);
    assert.equal(noName.code, 1);
    assert.match(noName.stderr, /error: invalid_input: --board-from-plan requires --team-name/);

    const noTeam = cli(["--board-from-plan", s.planFile, "--team-name", "coding", "--cwd", s.dir]);
    assert.equal(noTeam.code, 1);
    assert.match(noTeam.stderr, /error: not_found: team not found: coding/);
    assert.match(noTeam.stderr, /--team-add/);
    assert.equal(listTasks(s.dir).length, 0);
  });

  void it("rejects incompatible flags", () => {
    const s = setup({ deus: C1 });
    const withTeamRun = cli([
      "--board-from-plan",
      s.planFile,
      "--team-name",
      "coding",
      "--team-run",
      "--cwd",
      s.dir,
    ]);
    assert.equal(withTeamRun.code, 1);
    assert.match(
      withTeamRun.stderr,
      /error: invalid_input: --board-from-plan cannot be combined with --team-run/,
    );

    // The stray guard must not reject the required --team-name of
    // --board-from-plan: without deus.json the run reaches the config gate.
    const bare = setup();
    const guard = cli([
      "--board-from-plan",
      bare.planFile,
      "--team-name",
      "coding",
      "--cwd",
      bare.dir,
    ]);
    assert.equal(guard.code, 1);
    assert.match(guard.stderr, /error: invalid_input: adapter is disabled/);
    assert.doesNotMatch(guard.stderr, /--team-name is only valid/);
  });
});