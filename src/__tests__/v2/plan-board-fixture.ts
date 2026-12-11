import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type Board } from "../../v2/board.ts";
import type { OpenCodeClient } from "../../v2/client.ts";
import type { LeadAdvisor } from "../../v2/lead.ts";
import { runPlanBoardAdapter } from "../../v2/plan-board.ts";
import type { PlanBoardMapping } from "../../v2/plan-board-core.ts";
import type { StackPlan, StackPlanCard } from "../../v2/stack-plan.ts";
import {
  runCodingTeam,
  type CodingTeamOptions,
  type TeamRunResult,
} from "../../v2/team.ts";
import type { Executor, ExecutorInput, StepExecution } from "../../v2/types.ts";

// Test-only fixture for PLAN C6 (fan-out C1, team-run seam). Helpers are this
// module's own copies, modelled on team.test.ts (`makeRepo`, `fakeExecutor`,
// `teamOptions`); team.test.ts itself is not touched or imported here.

const tempDirs: string[] = [];

export function cleanupFanoutTemps(): void {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
}

export function fanoutTempDir(prefix = "deus-fanout-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function fanoutGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Git repo with one committed readme.md (pattern: team.test.ts makeRepo). */
export function makeFanoutRepo(): string {
  const dir = fanoutTempDir();
  fanoutGit(dir, "init", "-q");
  fanoutGit(dir, "config", "user.name", "deus-test");
  fanoutGit(dir, "config", "user.email", "deus@example.com");
  fs.writeFileSync(path.join(dir, "readme.md"), "base\n", "utf-8");
  fanoutGit(dir, "add", "-A");
  fanoutGit(dir, "commit", "-qm", "init");
  return dir;
}

export const FANOUT_TEAM_NAME = "main";

/** Open board and return the seeded `main` team (pattern: team.test.ts makeBoard). */
export function fanoutBoard(repo: string): { board: Board; teamId: string; teamName: string } {
  const board = openBoard(repo);
  const main = board.getTeamByName(FANOUT_TEAM_NAME);
  assert.ok(main, `seeded team ${FANOUT_TEAM_NAME} must exist`);
  return { board, teamId: main.teamId, teamName: FANOUT_TEAM_NAME };
}

/** StackPlanCard with the same defaults the plan-board tests use. */
export function fanoutCard(partial: Partial<StackPlanCard> & { id: string }): StackPlanCard {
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

/**
 * Write the plan file outside the repo (a tracked temp dir): an untracked
 * plan.json in the repo root would make the team run refuse the dirty tree.
 */
export function writeFanoutPlan(repo: string, plan: StackPlan, name = "plan.json"): string {
  void repo;
  const planFile = path.join(fanoutTempDir("deus-fanout-plan-"), name);
  fs.writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`, "utf-8");
  return planFile;
}

/**
 * Run the adapter over `repo`. No writable board handle may be open:
 * the adapter opens its own (pattern: plan-board.test.ts setup).
 */
export function applyFanoutPlan(
  repo: string,
  planFile: string,
  maxParallel = 2,
): PlanBoardMapping {
  const { mapping } = runPlanBoardAdapter({
    projectDir: repo,
    teamName: FANOUT_TEAM_NAME,
    planFile,
    maxParallel,
  });
  return mapping;
}

export function taskIdByCard(mapping: PlanBoardMapping): Map<string, string> {
  return new Map(mapping.tasks.map((task) => [task.cardId, task.taskId]));
}

export function filesByCard(mapping: PlanBoardMapping): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const task of mapping.tasks) {
    if (task.files !== undefined) out.set(task.cardId, [...task.files]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// journalExecutor
// ---------------------------------------------------------------------------

export interface JournalEntry {
  /** Card id parsed from the adapter marker in the prompt. */
  cardId: string;
  /** Board task id when the caller supplies a card→task map, else undefined. */
  taskId?: string;
  prompt: string;
  files: string[];
  start: number;
  finish?: number;
  startSeq: number;
  finishSeq?: number;
}

/** Virtual clock for C7 metric runs: `start` reads it, only finish mutates it. */
export interface VirtualClock {
  now: number;
}

export interface JournalExecutorOptions {
  /** When set, journal intervals use virtual time instead of `Date.now()`. */
  clock?: VirtualClock;
  /** Declared files per card; undeclared cards get `src/<cardId>.ts`. */
  files?: ReadonlyMap<string, readonly string[]>;
  /** Extra files written on top of the declared ones, per card. */
  extraFiles?: ReadonlyMap<string, readonly string[]>;
  /** cardId → boardTaskId, recorded into the journal. */
  taskIds?: ReadonlyMap<string, string>;
  /**
   * Barrier: sessions of these cards wait until every barrier card has
   * started, then all proceed. Fails explicitly after `barrierTimeoutMs`.
   */
  barrierCards?: readonly string[];
  barrierTimeoutMs?: number;
  /** Small delay after writing files, inside the session interval. */
  delayMs?: number;
}

export interface JournalExecutorHandle {
  executor: Executor;
  journal: JournalEntry[];
}

const MARKER_RE = /\[fanout-c1 card=([^\s[\]]+) plan=[0-9a-f]{16} kind=(?:mechanical|exploratory) layer=\d+\]/;

/** Extract the plan card id from the adapter marker embedded in the prompt goal. */
export function cardIdFromPrompt(prompt: string): string {
  const match = MARKER_RE.exec(prompt);
  assert.ok(match, `prompt has no fanout marker:\n${prompt.slice(0, 400)}`);
  return match[1];
}

function succeeded(input: ExecutorInput): StepExecution {
  const now = new Date().toISOString();
  return {
    stepId: input.step.id,
    agent: input.step.agent,
    sessionID: `ses-${input.step.id}`,
    status: "succeeded",
    text: "done",
    transcript: "done",
    cost: 0.001,
    startedAt: now,
    endedAt: now,
    durationMs: 1,
    permissionDecisions: [],
  };
}

/**
 * Fake session executor (pattern: team.test.ts fakeExecutor/run). Journals
 * `{cardId, taskId, start, finish, prompt, files}` plus sequence numbers,
 * writes the card's declared files into the worktree (so merge is a real
 * `--no-ff`, not `skipped`), and can hold barrier cards until all started.
 */
export function journalExecutor(options: JournalExecutorOptions = {}): JournalExecutorHandle {
  const journal: JournalEntry[] = [];
  let seq = 0;
  // Single mutation point for the journal (and the virtual clock): every
  // start/finish recording is queued here in arrival order.
  let journalTail: Promise<void> = Promise.resolve();
  const enqueueJournalMutation = <T>(mutation: () => T): Promise<T> => {
    const result = journalTail.then(mutation);
    journalTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const barrierCards = options.barrierCards ?? [];
  const barrierTimeoutMs = options.barrierTimeoutMs ?? 3_000;
  let arrived = 0;
  let releaseBarrier: (() => void) | undefined;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  if (barrierCards.length === 0) releaseBarrier?.();

  const executor: Executor = {
    async run(input: ExecutorInput): Promise<StepExecution> {
      const cardId = cardIdFromPrompt(input.prompt);
      const declared =
        options.files?.get(cardId) ?? [`src/${cardId}.ts`];
      const files = [
        ...declared,
        ...(options.extraFiles?.get(cardId) ?? []),
      ];
      const taskId = options.taskIds?.get(cardId);
      // Virtual-clock start is read-only: `now` is not mutated until finish.
      const entry = await enqueueJournalMutation((): JournalEntry => {
        const created: JournalEntry = {
          cardId,
          ...(taskId !== undefined ? { taskId } : {}),
          prompt: input.prompt,
          files,
          start: options.clock ? options.clock.now : Date.now(),
          startSeq: seq++,
        };
        journal.push(created);
        return created;
      });
      try {
        for (const file of files) {
          const target = path.join(input.workDir, file);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, `${cardId}: ${file}\n`, "utf-8");
        }
        if (barrierCards.includes(cardId)) {
          arrived += 1;
          if (arrived >= barrierCards.length) releaseBarrier?.();
          let timer: NodeJS.Timeout | undefined;
          const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `journal barrier timeout after ${barrierTimeoutMs}ms: ` +
                      `arrived ${arrived}/${barrierCards.length} (cards: ${barrierCards.join(",")}) — параллель не наблюдена`,
                  ),
                ),
              barrierTimeoutMs,
            );
          });
          try {
            await Promise.race([barrier, timeout]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
        if (options.delayMs !== undefined && options.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        return succeeded(input);
      } finally {
        await enqueueJournalMutation(() => {
          entry.finish = options.clock ? entry.start + 1 : Date.now();
          if (options.clock) {
            options.clock.now = Math.max(options.clock.now, entry.finish);
          }
          entry.finishSeq = seq++;
        });
      }
    },
  };

  return { executor, journal };
}

// ---------------------------------------------------------------------------
// runFanoutTeam
// ---------------------------------------------------------------------------

export const FANOUT_OK_CHECKS = [{ name: "readme", command: "test -f readme.md" }];

/**
 * Fake advisor (pattern: team.test.ts fakeAdvisor): escalates anything it is
 * asked about. Only review tasks reach it; merged tasks take the next round.
 */
export const fanoutAdvisor: LeadAdvisor = async () => ({
  decision: { decision: "escalate", reason: "fanout fixture: no advisor decisions" },
  cost: 0.0001,
});

/**
 * Run the coding team over the adapter-created board (pattern: team.test.ts
 * teamOptions). `autoLead` + the fake advisor are the documented seam for a
 * dependent chain to ride the same run (`src/v2/docs/team.md`: without
 * `--team-auto-lead` the set is fixed at start and `B depends A` arrives on a
 * second run); overrides can replace both.
 */
export async function runFanoutTeam(
  board: Board,
  repo: string,
  teamId: string,
  runId: string,
  executor: Executor,
  overrides: Partial<CodingTeamOptions> = {},
): Promise<TeamRunResult> {
  return runCodingTeam({} as OpenCodeClient, board, {
    projectDir: repo,
    teamId,
    runId,
    model: "opencode-go/deepseek-v4.1-flash",
    checks: FANOUT_OK_CHECKS,
    timeoutMs: 10_000,
    executor,
    autoLead: true,
    advisor: fanoutAdvisor,
    maxRounds: 5,
    ...overrides,
  });
}
