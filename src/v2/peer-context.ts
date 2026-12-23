/**
 * Read-only snapshot of the neighboring branches of one run.
 *
 * A neighbor is the union of two sources (defect D-2): the live `deus/t-*`
 * branches of the current run (their name ends with `shortRunId(runId)`), and
 * the task records of the run's own team checkpoint (`team.json`), which keep
 * a merged task visible after the default merge removed its branch. In both
 * sources the card must belong to the caller's team. The module only reads
 * git, the board and the checkpoint: each source degrades independently on a
 * failed read, and a total failure reads as "no neighbors" instead of
 * throwing, because the peer block is an addition to a prompt, never a gate.
 */

import crypto from "node:crypto";

import type { Board } from "./board.ts";
import { branchHead, branchesMatching, listFiles } from "./gitflow.ts";
import { loadTeamRun, type TeamTaskRecord } from "./team-state.ts";

/** Hard ceiling of the assembled block: header and rules included. */
export const PEER_CONTEXT_MAX_CHARS = 6000;

/** Cooperation rules appended to every peer block, verbatim and in order. */
export const PEER_COOPERATION_RULES: readonly string[] = [
  "- share early: коротко фиксируй подход и находку в итоговом ответе — раннер опубликует его заметкой на карточке, соседи это увидят.",
  "- verify independently: проверяй чужую находку своим методом или тестом, прежде чем на неё опираться.",
  "- avoid blind agreement: не соглашайся и не копируй без конкретного доказательства; держи свой ответ, пока не покажут ошибку.",
];

const BLOCK_HEADER =
  "Соседние ветки этого прогона (тот же run, только чтение — пиши только в свою ветку):";
const RULES_HEADER = "Правила кооперации с соседями:";
const NO_PEERS = "Соседних веток пока нет.";

/** `deus/t-<taskId>-a<attempt>-<shortRunId>`; group 3 is checked against the run. */
const PEER_BRANCH = /^deus\/t-(.+)-a(\d+)-([0-9a-f]{10})$/;
/** The trailing summary line of `git diff --stat` (`2 files changed, ...`). */
const DIFF_SUMMARY_LINE = /^\d+ files? changed/;

/**
 * Length of the structural text that is never cut: the header line, the rules
 * header and the rules, plus the newlines joining them when no entry is shown.
 * Everything else (entry text) is what the ceiling may trim.
 */
const STRUCTURE_LENGTH =
  BLOCK_HEADER.length +
  RULES_HEADER.length +
  PEER_COOPERATION_RULES.reduce((total, rule) => total + rule.length, 0) +
  4;

const TITLE_LIMIT = 120;
const SUBJECT_LIMIT = 120;
const SUMMARY_NOTE_LIMIT = 200;
const FULL_NOTE_LIMIT = 400;
const SUMMARY_COMMITS = 1;
const FULL_COMMITS = 5;
const SUMMARY_NOTES = 1;
const FULL_NOTES = 2;
const DIFF_FILE_LINES = 8;

export interface PeerContextArgs {
  projectDir: string;
  runId: string;
  teamId: string;
  selfTaskId: string;
  mode: "summary" | "full";
  /** Run baseline head; without it the diffstat is dropped, commits stay. */
  baselineHead?: string;
  board: Board;
}

/** The 10 hex characters of `sha1(runId)`, as team worktree names are derived. */
export function shortRunId(runId: string): string {
  return crypto.createHash("sha1").update(runId).digest("hex").slice(0, 10);
}

/** The fields of a team card the block reads. */
interface TeamCard {
  boardTaskId: string;
  teamId: string;
  title: string;
  status: string;
}

/**
 * One candidate kept for a card: the highest attempt of the run wins. A live
 * branch reads git through its own name (`ref === branch`); a checkpoint
 * record may have lost its branch to the default merge, so `ref` is the
 * recorded commit (or the recorded branch as a last resort).
 */
interface PeerBranch {
  taskId: string;
  /** Display name in the block: the live branch or the record's branch. */
  branch: string;
  /** The git ref every read uses: `peer.ref ?? peer.branch`. */
  ref: string;
  attempt: number;
  /** True when the candidate came from a live branch, false from a record. */
  live: boolean;
}

/**
 * Builds the peer block. Never throws: unreadable branches and notes are
 * dropped, and a total failure reads as "no neighbors" with the rules intact.
 */
export async function buildPeerContext(args: PeerContextArgs): Promise<string> {
  const cards = readTeamCards(args);
  const peers = pickPeers(args, cards);
  const entries: string[] = [];
  for (const peer of peers) {
    const entry = peerEntry(peer, cards, args);
    if (entry !== undefined) entries.push(entry);
  }
  return assemble(entries.length > 0 ? entries : [NO_PEERS]);
}

function readTeamCards(args: PeerContextArgs): Map<string, TeamCard> {
  try {
    const tasks: TeamCard[] = args.board.list({ teamId: args.teamId });
    return new Map(tasks.map((task) => [task.boardTaskId, task]));
  } catch {
    return new Map();
  }
}

function pickPeers(args: PeerContextArgs, cards: Map<string, TeamCard>): PeerBranch[] {
  const short = shortRunId(args.runId);

  let branches: string[];
  try {
    branches = branchesMatching(args.projectDir, `deus/t-*-${short}`);
  } catch {
    branches = [];
  }

  const best = new Map<string, PeerBranch>();
  const consider = (candidate: PeerBranch): void => {
    if (candidate.taskId === args.selfTaskId) return;
    const card = cards.get(candidate.taskId);
    if (card === undefined || card.teamId !== args.teamId) return;
    const kept = best.get(candidate.taskId);
    if (kept === undefined || isBetterPeer(candidate, kept)) best.set(candidate.taskId, candidate);
  };

  for (const branch of branches) {
    const match = PEER_BRANCH.exec(branch);
    if (match === null || match[3] !== short) continue;
    consider({
      taskId: match[1],
      branch,
      ref: branch,
      attempt: Number(match[2]),
      live: true,
    });
  }

  // The run's own checkpoint keeps merged tasks after the default merge
  // removed their branch (defect D-2): the recorded commit is the git ref and
  // the recorded branch the display name. A record without either is skipped.
  for (const task of readRunTaskRecords(args)) {
    const name = task.branch ?? task.commit;
    if (name === undefined || name.length === 0) continue;
    const match = task.branch === undefined ? null : PEER_BRANCH.exec(task.branch);
    consider({
      taskId: task.boardTaskId,
      branch: name,
      ref: task.commit ?? task.branch ?? name,
      attempt: match === null ? 0 : Number(match[2]),
      live: false,
    });
  }

  return [...best.values()].sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
}

/**
 * The highest attempt of a card wins; a tie prefers the live branch over the
 * checkpoint record, and two candidates of the same kind break by the
 * lexicographically larger branch name (as before).
 */
function isBetterPeer(candidate: PeerBranch, kept: PeerBranch): boolean {
  if (candidate.attempt !== kept.attempt) return candidate.attempt > kept.attempt;
  if (candidate.live !== kept.live) return candidate.live;
  return candidate.branch > kept.branch;
}

/**
 * The task records of this run's team checkpoint. A missing file, a broken
 * record or another team's record degrades to no record candidates, so the
 * block still shows the live branches.
 */
function readRunTaskRecords(args: PeerContextArgs): TeamTaskRecord[] {
  try {
    const record = loadTeamRun(args.projectDir, args.runId);
    if (record === undefined || record.teamId !== args.teamId) return [];
    return record.tasks;
  } catch {
    return [];
  }
}

function peerEntry(peer: PeerBranch, cards: Map<string, TeamCard>, args: PeerContextArgs): string | undefined {
  try {
    const card = cards.get(peer.taskId);
    if (card === undefined) return undefined;

    const full = args.mode === "full";
    // Git reads go through `ref`: the live branch, or the checkpoint record's
    // commit when the default merge removed the branch (defect D-2). The
    // block text still shows the branch name.
    const ref = peer.ref ?? peer.branch;
    const head = readHead(args.projectDir, ref);
    const commits = readCommits(args.projectDir, ref, full ? FULL_COMMITS : SUMMARY_COMMITS);
    const baseline = baselineOf(args);
    const shortstat =
      head !== undefined && baseline !== undefined
        ? readShortstat(args.projectDir, baseline, head)
        : undefined;
    const notes = readNotes(args, peer.taskId, full ? FULL_NOTES : SUMMARY_NOTES, full ? FULL_NOTE_LIMIT : SUMMARY_NOTE_LIMIT);

    const header = `- ${peer.taskId} «${clip(card.title, TITLE_LIMIT)}» [${card.status}]: ветка ${peer.branch}`;
    if (!full) {
      const parts = [header];
      if (commits.length > 0) parts.push(`коммит ${commits[0]}`);
      if (shortstat !== undefined) parts.push(shortstat);
      if (notes.length > 0) parts.push(`заметка: «${notes[0]}»`);
      return parts.join("; ");
    }

    const lines = [header];
    if (commits.length > 0) lines.push(`  коммиты: ${commits.join("; ")}`);
    if (shortstat !== undefined) lines.push(`  diffstat: ${shortstat}`);
    lines.push(...readDiffstatLines(args.projectDir, baseline, head));
    if (notes.length > 0) {
      lines.push(`  заметки: ${notes.map((note) => `«${note}»`).join("; ")}`);
    }
    return lines.join("\n");
  } catch {
    return undefined;
  }
}

/** The baseline to diff against: defined only when it is a non-empty string. */
function baselineOf(args: PeerContextArgs): string | undefined {
  return args.baselineHead !== undefined && args.baselineHead.length > 0
    ? args.baselineHead
    : undefined;
}

function readHead(projectDir: string, branch: string): string | undefined {
  try {
    return branchHead(projectDir, branch);
  } catch {
    return undefined;
  }
}

function readCommits(projectDir: string, branch: string, limit: number): string[] {
  try {
    return listFiles(projectDir, ["log", "--format=%h %s", "-n", String(limit), branch]).map(
      (line) => clip(line, SUBJECT_LIMIT),
    );
  } catch {
    return [];
  }
}

function readShortstat(projectDir: string, baseline: string, head: string): string | undefined {
  try {
    const lines = listFiles(projectDir, ["diff", "--shortstat", `${baseline}..${head}`]);
    const text = lines.join(" ").trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Per-file `git diff --stat` lines, summary line dropped, capped at 8. */
function readDiffstatLines(projectDir: string, baseline: string | undefined, head: string | undefined): string[] {
  if (baseline === undefined || head === undefined) return [];
  try {
    const lines = listFiles(projectDir, ["diff", "--stat", `${baseline}..${head}`]).filter(
      (line) => !DIFF_SUMMARY_LINE.test(line),
    );
    const shown = lines.slice(0, DIFF_FILE_LINES);
    const rest = lines.length - shown.length;
    if (rest > 0) shown.push(`    … ещё ${rest} файлов`);
    return shown.map((line) => `    ${line}`);
  } catch {
    return [];
  }
}

function readNotes(args: PeerContextArgs, taskId: string, count: number, limit: number): string[] {
  try {
    const events = args.board.events({ taskId, order: "desc" });
    return events
      .filter((event) => event.type === "task/message")
      .sort((a, b) => b.id - a.id)
      .map((event) => messageText(event.payload))
      .filter((text): text is string => text !== undefined)
      .slice(0, count)
      .map((text) => clip(text, limit));
  } catch {
    return [];
  }
}

function messageText(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const text = (payload as { text?: unknown }).text;
  return typeof text === "string" && text.trim().length > 0 ? text : undefined;
}

/** Whitespace runs collapse to one space; the result is trimmed. */
function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Normalized and capped at `max`, `…` marking the cut. */
function clip(value: string, max: number): string {
  const text = normalize(value);
  return text.length <= max ? text : clipUnits(text, max);
}

/**
 * Capped at `max` code units without normalizing; `…` marks the cut. The cut
 * never splits a surrogate pair: when the boundary lands between a high and a
 * low surrogate, the pair is dropped whole (plain strings cut as before).
 */
function clipUnits(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = Math.max(0, max - 1);
  if (end > 0 && isHighSurrogate(value.charCodeAt(end - 1)) && isLowSurrogate(value.charCodeAt(end))) {
    end -= 1;
  }
  return `${value.slice(0, end).trimEnd()}…`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Header, entries, the overflow marker and the rules — the rules never shrink.
 *
 * The structural text is reserved first (defect D-1): entries are added as
 * whole lines while the remainder fits, the marker is counted against the
 * budget whenever entries stay hidden, and a single oversized entry is clipped
 * to the remainder instead of letting an insurance slice eat the tail of the
 * block. The result always fits the ceiling and always keeps the header and
 * the rules whole.
 */
function assemble(entries: string[]): string {
  // Everything fits without the marker — the common case.
  const totalLength = entries.reduce((sum, entry) => sum + entry.length, 0);
  if (STRUCTURE_LENGTH + totalLength + entries.length <= PEER_CONTEXT_MAX_CHARS) {
    return render(entries, 0);
  }

  // Otherwise the tail is hidden: show the largest whole-entry prefix that
  // still leaves room for the marker line. `shownLength` tracks the sum of the
  // first `shown` entries while `shown` walks down from the full list.
  let shownLength = entries.reduce((sum, entry) => sum + entry.length, 0);
  for (let shown = entries.length - 1; shown >= 1; shown -= 1) {
    shownLength -= entries[shown].length;
    const cost =
      STRUCTURE_LENGTH +
      shownLength +
      shown +
      overflowMarker(entries.length - shown).length +
      1;
    if (cost <= PEER_CONTEXT_MAX_CHARS) {
      return render(entries.slice(0, shown), entries.length - shown);
    }
  }

  // Not even the first entry fits next to the marker: clip the entry itself to
  // the remaining budget, keeping the marker whenever entries stay hidden.
  const hidden = entries.length - 1;
  const markerCost = hidden > 0 ? overflowMarker(hidden).length + 1 : 0;
  const room = Math.max(0, PEER_CONTEXT_MAX_CHARS - STRUCTURE_LENGTH - 1 - markerCost);
  return render([clipUnits(entries[0], room)], hidden);
}

/** The line telling how many entries stayed hidden because of the ceiling. */
function overflowMarker(hidden: number): string {
  return `… ещё ${hidden} сосед(ов) сводки не показано (лимит символов)`;
}

function render(shown: string[], hidden: number): string {
  const lines = [BLOCK_HEADER, ...shown];
  if (hidden > 0) {
    lines.push(overflowMarker(hidden));
  }
  lines.push(RULES_HEADER, ...PEER_COOPERATION_RULES);
  return lines.join("\n");
}