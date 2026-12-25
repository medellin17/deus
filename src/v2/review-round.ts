import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { FindingSeverity, VerdictName } from "./verdict.ts";

/**
 * Round artifacts shared by the review-round commands (`freeze` now; `packet`,
 * `verify` and `record` reuse the same types and snapshot): pinned types,
 * canonical JSON + sha256, the canonical revision snapshot and `freeze`.
 * Fail-closed: every refusal is a `ReviewRoundError` with a machine-readable
 * `reason`.
 */

export class ReviewRoundError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "ReviewRoundError";
    this.reason = reason;
  }
}

/** `<task-dir>/review-rN/revision.json` (SPEC "Артефакты раунда"). */
export interface Revision {
  round: number;
  target: string;
  /** Non-git `--paths` mode: root the manifest paths are relative to. */
  manifestRoot?: string;
  /** Non-git `--paths` mode: explicitly pinned paths. */
  paths?: string[];
  /** Git mode: the pinned HEAD commit. */
  head?: string;
  scope: string[];
  diffSha256?: string;
  manifestSha256?: string;
  frozenAt: string;
  /** Owner decision, verbatim, required for rounds >= 5. */
  ownerContinue?: string;
}

export interface ManifestEntry {
  path: string;
  sha256: string;
  size: number;
}

/** `manifest.json` (non-git): regular files relative to `manifestRoot`. */
export type PacketManifest = ManifestEntry[];

export interface LaneFinding {
  file?: string;
  line?: number;
  severity: FindingSeverity;
  problem: string;
}

/** `<task-dir>/review-rN/<lane>.json`. */
export interface LaneResult {
  lane: string;
  packetSha256: string;
  revisionSha256: string;
  status: VerdictName;
  findings: LaneFinding[];
  evidence: string[];
  residual_risks: string[];
  withdrawnFindings?: string[];
  runRef?: string;
}

export type RoundStatus = "accepted" | "needs_changes" | "incomplete";

/** `<task-dir>/review-rN/receipt.json`. */
export interface Receipt {
  round: number;
  status: RoundStatus;
  packetSha256: string;
  revisionSha256: string;
  lanes: string[];
  openDisputed: string[];
  timestamps: Record<string, string>;
}

/** Deterministic JSON: object keys sorted, `undefined` members dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortCanonical(value));
}

function sortCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortCanonical);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) sorted[key] = sortCanonical(source[key]);
    }
    return sorted;
  }
  return value;
}

export function sha256(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function byUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function isGitRepository(cwd: string): boolean {
  try {
    git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

export function validateReviewRound(round: number): void {
  if (!Number.isInteger(round) || round < 1) {
    throw new ReviewRoundError("invalid_round", `round must be a positive integer, got ${round}`);
  }
}

/**
 * `--paths` entry normalized relative to `target` (posix separators). An
 * absolute entry outside `target` is refused `path_outside_root` (SPEC record:
 * a non-git `--paths` cannot leave the manifest root); relative entries that
 * still escape are refused by `manifestSnapshot` with the same reason.
 */
function normalizeSpecifiedPath(target: string, raw: string): string {
  let normalized = raw.trim().replace(/\\/g, "/");
  if (path.isAbsolute(normalized)) {
    const rel = path.relative(path.resolve(target), normalized);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ReviewRoundError("path_outside_root", `path ${raw} is outside target ${target}`);
    }
    normalized = rel.split(path.sep).join("/");
  }
  normalized = normalized.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized === ".") {
    throw new ReviewRoundError("invalid_path", `path ${raw} is empty or the target root`);
  }
  return normalized;
}

/** Repo-root-relative form of an already target-relative `--paths` entry. */
function toRepoRelative(top: string, target: string, repoRelative: string): string {
  const rel = path.relative(top, path.resolve(target, repoRelative));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ReviewRoundError("path_outside_target", `path ${repoRelative} is outside repository root ${top}`);
  }
  return rel.split(path.sep).join("/");
}

/**
 * Implicit-scope exclusions (SPEC "Канонический снимок ревизии и исключения"):
 * own round artifacts under `<task-dir>`, runner state and vendored dirs.
 */
function isExcludedFromImplicitScope(relPath: string, top: string, taskDir: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (normalized === ".git" || normalized.startsWith(".git/")) return true;
  if (normalized === ".deus/runs" || normalized.startsWith(".deus/runs/")) return true;
  if (normalized === ".context" || normalized.startsWith(".context/")) return true;
  if (normalized.split("/").includes("node_modules")) return true;
  const rel = path.relative(taskDir, path.resolve(top, normalized));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export interface RevisionSnapshotInput {
  taskDir: string;
  round: number;
  target: string;
  paths?: string[];
  ownerContinue?: string;
}

export interface RevisionSnapshot {
  round: number;
  target: string;
  manifestRoot?: string;
  paths?: string[];
  head?: string;
  scope: string[];
  diffSha256?: string;
  manifestSha256?: string;
  ownerContinue?: string;
  /** Canonical `diff.txt` bytes (git mode); `freeze` persists them. */
  diffText?: string;
  /** `manifest.json` entries (non-git `--paths` mode); `freeze` persists them. */
  manifest?: PacketManifest;
}

/**
 * Canonical revision snapshot shared by `freeze` and `verify`. Git mode pins
 * HEAD + the canonical diff including untracked files; non-git `--paths` mode
 * pins a file manifest relative to `manifestRoot`. Exclusions apply only to
 * the implicit git scope; an explicit `--paths` scope is taken verbatim.
 */
export function snapshotRevision(input: RevisionSnapshotInput): RevisionSnapshot {
  validateReviewRound(input.round);
  const target = path.resolve(input.target);
  if (!fs.existsSync(target)) {
    throw new ReviewRoundError("target_not_found", `target ${input.target} does not exist`);
  }
  const taskDir = path.resolve(input.taskDir);
  const ownerContinue = input.ownerContinue;

  const explicitPaths =
    input.paths !== undefined && input.paths.length > 0
      ? [...new Set(input.paths.map((p) => normalizeSpecifiedPath(input.target, p)))].sort(byUtf8Bytes)
      : undefined;

  if (!isGitRepository(target)) {
    if (!explicitPaths) {
      throw new ReviewRoundError("paths_required", `non-git target ${input.target} requires --paths`);
    }
    return manifestSnapshot(input.round, target, explicitPaths, ownerContinue);
  }

  const top = git(target, ["rev-parse", "--show-toplevel"]).trim();
  return gitSnapshot(input.round, target, top, taskDir, explicitPaths, ownerContinue);
}

function gitSnapshot(
  round: number,
  target: string,
  top: string,
  taskDir: string,
  explicitPaths: string[] | undefined,
  ownerContinue: string | undefined,
): RevisionSnapshot {
  let head: string;
  try {
    head = git(top, ["rev-parse", "HEAD"]).trim();
  } catch {
    throw new ReviewRoundError("no_head", `no HEAD commit in ${target}`);
  }
  const status = git(top, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const records: StatusEntry[] = status
    .split("\0")
    .filter(Boolean)
    .map((record) => ({ xy: record.slice(0, 2), path: record.slice(3) }));

  let scope: string[];
  if (explicitPaths) {
    scope = explicitPaths.map((p) => toRepoRelative(top, target, p));
  } else {
    scope = records
      .map((record) => record.path)
      .filter((p) => !isExcludedFromImplicitScope(p, top, taskDir))
      .sort(byUtf8Bytes);
  }

  const scopeSet = new Set(scope);
  const entries = records.filter((record) => scopeSet.has(record.path));
  const diffText = buildCanonicalDiff(top, head, entries);
  return {
    round,
    target,
    head,
    scope,
    diffSha256: sha256(diffText),
    diffText,
    ownerContinue,
  };
}

interface StatusEntry {
  xy: string;
  path: string;
}

/**
 * Canonical `diff.txt` (SPEC): first line `HEAD <sha>`, then one block per
 * sorted path: `=== <XY> <path> ===` followed by the tracked diff, the
 * untracked bytes (`BINARY <sha256> <size>` when binary), or `DELETED`.
 */
function buildCanonicalDiff(top: string, head: string, entries: StatusEntry[]): string {
  let out = `HEAD ${head}\n`;
  for (const entry of entries) {
    out += `=== ${entry.xy} ${entry.path} ===\n`;
    if (entry.xy === "??") {
      const bytes = fs.readFileSync(path.resolve(top, entry.path));
      if (bytes.includes(0)) {
        out += `BINARY ${sha256(bytes)} ${bytes.length}\n`;
      } else {
        out += bytes.toString("utf8");
        if (!out.endsWith("\n")) out += "\n";
      }
      continue;
    }
    if (entry.xy.includes("D")) {
      out += "DELETED\n";
      continue;
    }
    const diff = git(top, ["diff", "HEAD", "--", entry.path]);
    out += diff;
    if (diff.length > 0 && !diff.endsWith("\n")) out += "\n";
  }
  return out;
}

function manifestSnapshot(
  round: number,
  target: string,
  paths: string[],
  ownerContinue: string | undefined,
): RevisionSnapshot {
  const manifestRoot = target;
  const entries: ManifestEntry[] = [];
  for (const p of paths) {
    const abs = path.resolve(manifestRoot, p);
    // SPEC record (F1): a non-git `--paths` entry cannot leave `manifestRoot`
    // (relative `../...` or absolute); fail-closed `path_outside_root`.
    const rel = path.relative(manifestRoot, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ReviewRoundError(
        "path_outside_root",
        `path ${p} resolves outside manifest root ${manifestRoot}`,
      );
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      throw new ReviewRoundError("path_not_found", `manifest path ${p} does not exist under ${manifestRoot}`);
    }
    if (stat.isDirectory()) collectDirectoryEntries(abs, p, entries);
    else if (stat.isFile()) entries.push(manifestEntry(abs, p));
    else {
      throw new ReviewRoundError("symlink_not_allowed", `manifest path ${p} is neither a file nor a directory`);
    }
  }
  entries.sort((a, b) => byUtf8Bytes(a.path, b.path));
  const manifest: PacketManifest = entries;
  return {
    round,
    target,
    manifestRoot,
    paths: [...paths],
    scope: [...paths],
    manifest,
    manifestSha256: sha256(canonicalJson(manifest)),
    ownerContinue,
  };
}

function manifestEntry(abs: string, rel: string): ManifestEntry {
  const bytes = fs.readFileSync(abs);
  return { path: rel, sha256: sha256(bytes), size: bytes.length };
}

function collectDirectoryEntries(dir: string, rel: string, entries: ManifestEntry[]): void {
  const names = fs.readdirSync(dir, { withFileTypes: true }).map((item) => item.name).sort(byUtf8Bytes);
  for (const name of names) {
    const childRel = `${rel}/${name}`;
    const childAbs = path.join(dir, name);
    const stat = fs.lstatSync(childAbs);
    if (stat.isDirectory()) collectDirectoryEntries(childAbs, childRel, entries);
    else if (stat.isFile()) entries.push(manifestEntry(childAbs, childRel));
    else {
      throw new ReviewRoundError("symlink_not_allowed", `manifest path ${childRel} is neither a file nor a directory`);
    }
  }
}

export interface FreezeOptions {
  taskDir: string;
  round: number;
  target: string;
  paths?: string[];
  ownerContinue?: string;
}

/**
 * Pins the revision for `<task-dir>/review-rN/`: computes the canonical
 * snapshot, then persists `revision.json` plus `diff.txt` (git) or
 * `manifest.json` (non-git `--paths`). A round >= 5 refuses without a
 * non-empty `ownerContinue`; the decision is stored verbatim. Refreezing with
 * an existing `revision.json` that differs in any field except `frozenAt`
 * refuses (`revision_changed`); an identical revision is idempotent.
 */
export function freeze(options: FreezeOptions): Revision {
  validateReviewRound(options.round);
  const ownerContinue =
    typeof options.ownerContinue === "string" && options.ownerContinue.trim().length > 0
      ? options.ownerContinue
      : undefined;
  if (options.round >= 5 && ownerContinue === undefined) {
    throw new ReviewRoundError(
      "owner_continue_required",
      `round ${options.round} requires a non-empty --owner-continue`,
    );
  }

  const snapshot = snapshotRevision({
    taskDir: options.taskDir,
    round: options.round,
    target: options.target,
    paths: options.paths,
    ownerContinue,
  });

  const reviewDir = path.join(path.resolve(options.taskDir), `review-r${options.round}`);
  const revisionFile = path.join(reviewDir, "revision.json");

  const candidate: Omit<Revision, "frozenAt"> = {
    round: snapshot.round,
    target: snapshot.target,
    scope: snapshot.scope,
  };
  if (snapshot.manifestRoot !== undefined) candidate.manifestRoot = snapshot.manifestRoot;
  if (snapshot.paths !== undefined) candidate.paths = snapshot.paths;
  if (snapshot.head !== undefined) candidate.head = snapshot.head;
  if (snapshot.diffSha256 !== undefined) candidate.diffSha256 = snapshot.diffSha256;
  if (snapshot.manifestSha256 !== undefined) candidate.manifestSha256 = snapshot.manifestSha256;
  if (snapshot.ownerContinue !== undefined) candidate.ownerContinue = snapshot.ownerContinue;

  if (fs.existsSync(revisionFile)) {
    let existing: Revision;
    try {
      existing = JSON.parse(fs.readFileSync(revisionFile, "utf-8")) as Revision;
    } catch {
      throw new ReviewRoundError("invalid_revision_file", `${revisionFile} is not valid JSON`);
    }
    const { frozenAt: _frozenAt, ...rest } = existing;
    if (canonicalJson(rest) === canonicalJson(candidate)) {
      return existing;
    }
    throw new ReviewRoundError(
      "revision_changed",
      `${revisionFile} differs from the recomputed revision (all fields except frozenAt)`,
    );
  }

  const revision: Revision = { ...candidate, frozenAt: new Date().toISOString() };
  fs.mkdirSync(reviewDir, { recursive: true });
  fs.writeFileSync(revisionFile, canonicalJson(revision));
  if (snapshot.diffText !== undefined) {
    fs.writeFileSync(path.join(reviewDir, "diff.txt"), snapshot.diffText);
  }
  if (snapshot.manifest !== undefined) {
    fs.writeFileSync(path.join(reviewDir, "manifest.json"), canonicalJson(snapshot.manifest));
  }
  return revision;
}