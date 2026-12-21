import { execFileSync } from "node:child_process";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pruneWorktrees } from "./gitflow.ts";

export interface PreparedWorkdir {
  workDir: string;
  worktree: boolean;
  repoRoot?: string;
  /** HEAD the worktree was created from. */
  baseCommit?: string;
  /** Branch the main worktree was on when the run started. */
  baseBranch?: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function isIgnored(cwd: string, relativePath: string): boolean {
  try {
    git(cwd, ["check-ignore", "-q", "--no-index", relativePath]);
    return true;
  } catch {
    return false;
  }
}

/**
 * A fresh worktree has no node_modules, so npm scripts fail there even though
 * they pass in the project. Link the project's dependencies when git ignores
 * them, which is the usual case. A non-ignored node_modules is left alone:
 * otherwise apply would commit the link.
 *
 * The entries are linked into a real directory instead of replacing
 * node_modules with a single symlink: git matches the `node_modules/` ignore
 * pattern only against a directory, so a symlink would be treated as a file,
 * staged by `git add -A`, and then block the auto-merge ("would overwrite
 * ignored files").
 */
function linkNodeModules(
  projectDir: string,
  workDir: string,
  onLog?: (message: string) => void,
): void {
  const source = path.join(projectDir, "node_modules");
  const target = path.join(workDir, "node_modules");

  if (!fs.existsSync(source) || fs.existsSync(target)) return;

  if (!isIgnored(workDir, "node_modules/")) {
    onLog?.(
      "node_modules exists but is not gitignored; not linking it into the worktree, checks may fail",
    );
    return;
  }

  try {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      fs.symlinkSync(
        path.join(source, entry.name),
        path.join(target, entry.name),
        entry.isDirectory() ? "dir" : "file",
      );
    }
    onLog?.("linked node_modules into the worktree");
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    onLog?.(
      `cannot link node_modules: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function prepareWorkdir(
  projectDir: string,
  runId: string,
  useWorktree: boolean,
  onLog?: (message: string) => void,
): PreparedWorkdir {
  if (!useWorktree) {
    return { workDir: projectDir, worktree: false };
  }

  // Ids come from the board and end up in a path. They are always plain names;
  // anything with a separator or `..` is an attempt to leave the directory.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId) || runId.includes("..")) {
    throw new Error(`invalid worktree id: ${runId}`);
  }

  try {
    git(projectDir, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    onLog?.("not a git repository: running in the project directory");
    return { workDir: projectDir, worktree: false };
  }

  const repoRoot = git(projectDir, ["rev-parse", "--show-toplevel"]);

  if (path.resolve(projectDir) !== path.resolve(repoRoot)) {
    throw new Error(
      `--cwd must be the git repository root (${repoRoot}), got ${projectDir}`,
    );
  }

  const workDir = path.join(projectDir, ".deus", "worktrees", runId);

  if (fs.existsSync(workDir)) {
    throw new Error(`worktree already exists: ${workDir}`);
  }

  fs.mkdirSync(path.dirname(workDir), { recursive: true });
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
  let baseBranch: string | undefined;
  try {
    baseBranch = git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    baseBranch = undefined;
  }

  try {
    // A directory removed by hand (or by a crash) leaves an administrative entry
    // that makes `worktree add` fail on an otherwise free path.
    try {
      pruneWorktrees(repoRoot);
    } catch {
      // best-effort; `add` below reports the real problem
    }
    git(repoRoot, ["worktree", "add", "--detach", workDir, "HEAD"]);
  } catch (error) {
    throw new Error(
      `failed to create git worktree from HEAD: ${
        error instanceof Error ? error.message : String(error)
      }. Commit your work first or pass --no-worktree.`,
    );
  }

  onLog?.(`worktree: ${workDir} (base ${baseCommit.slice(0, 7)})`);
  linkNodeModules(projectDir, workDir, onLog);
  return { workDir, worktree: true, repoRoot, baseCommit, baseBranch };
}

export interface ConductContextOptions {
  /** In-place run: workDir is the project itself and the runner never commits there. */
  inPlace: boolean;
  onLog?: (message: string) => void;
}

/** Worktree-local excludes file, kept next to the worktree's own git dir. */
const CONDUCT_EXCLUDES_FILE = "deus-exclude";
/** One entry excludes the whole notes directory. */
const CONDUCT_EXCLUDES_ENTRY = ".context/";

function gitValue(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args);
  } catch {
    return undefined;
  }
}

/**
 * Creates `<workDir>/.context` and proves it is a real directory.
 *
 * The runner owns creation: the model must not depend on `edit` creating
 * parent directories, and in `auto` a shell fallback is always rejected. A
 * symlink (or a file) is refused before any session: notes written through a
 * link would escape the allowed root. The check runs before `mkdir` too, so an
 * existing link is never followed.
 */
function ensureRealContextDir(workDir: string): void {
  const contextDir = path.join(workDir, ".context");
  const assertReal = (stat: fs.Stats): void => {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(
        `.context must be a real directory, not a symlink or file: ${contextDir}`,
      );
    }
  };

  let existing: fs.Stats | undefined;
  try {
    existing = fs.lstatSync(contextDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing !== undefined) {
    assertReal(existing);
    return;
  }

  fs.mkdirSync(contextDir, { recursive: true });
  // A link created between lstat and mkdir is caught here, not trusted.
  assertReal(fs.lstatSync(contextDir));
}

function trackedContextFiles(
  workDir: string,
): { files: string[] } | { error: string } {
  try {
    const output = git(workDir, ["ls-files", "--", ".context"]);
    return { files: output === "" ? [] : output.split("\n") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** `extensions.worktreeConfig` exists since git 2.20. */
function supportsWorktreeConfig(cwd: string): boolean {
  const match = /git version (\d+)\.(\d+)/.exec(gitValue(cwd, ["version"]) ?? "");
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 20);
}

function resolveExcludePath(value: string, workDir: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return path.isAbsolute(value) ? value : path.resolve(workDir, value);
}

function readExcludeEntries(file: string): string[] {
  try {
    return fs
      .readFileSync(file, "utf-8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
  } catch {
    return [];
  }
}

/**
 * Per-worktree exclude: `extensions.worktreeConfig` in the common config plus a
 * worktree-local `core.excludesFile`. The shared `.git/info/exclude` is not
 * touched, so the main worktree and other worktrees keep their behaviour. An
 * existing excludes file is merged, never overwritten. Idempotent.
 */
function configureWorktreeExcludes(workDir: string): void {
  if (!supportsWorktreeConfig(workDir)) {
    throw new Error(
      "per-worktree exclude is not supported by this git version; .context cannot be isolated",
    );
  }
  // With the extension enabled, core.bare/core.worktree may only live in the
  // worktree config; a repository that sets them commonly would break.
  for (const key of ["core.bare", "core.worktree"]) {
    const value = gitValue(workDir, ["config", "--get", key]);
    if (value !== undefined && value !== "" && value !== "false") {
      throw new Error(`cannot enable per-worktree config: ${key}=${value} is set`);
    }
  }
  git(workDir, ["config", "extensions.worktreeConfig", "true"]);

  const gitDir = git(workDir, ["rev-parse", "--absolute-git-dir"]);
  const excludeFile = path.join(gitDir, CONDUCT_EXCLUDES_FILE);
  const configured = gitValue(workDir, ["config", "--get", "core.excludesFile"]);
  const existing =
    configured === undefined
      ? []
      : readExcludeEntries(resolveExcludePath(configured, workDir));
  // Dedupe keeps the file stable across repeated preparations.
  const entries = [...new Set([...existing, CONDUCT_EXCLUDES_ENTRY])];
  fs.writeFileSync(excludeFile, `${entries.join("\n")}\n`, "utf-8");
  git(workDir, ["config", "--worktree", "core.excludesFile", excludeFile]);
}

/**
 * Prepares `<workDir>/.context` for the conductor before its first session.
 *
 * The directory is created by the runner and must be a real directory (see
 * `ensureRealContextDir`). In a worktree it is excluded per worktree so notes
 * never reach `git status`, `git add -A`, commit, apply or merge; a project
 * that tracks `.context` cannot be isolated that way and fails closed. In place
 * the runner never commits, so tracked notes only produce a warning and no
 * exclude is configured. Other pipelines never call this.
 */
export function prepareConductContext(
  workDir: string,
  options: ConductContextOptions,
): void {
  ensureRealContextDir(workDir);

  const tracked = trackedContextFiles(workDir);
  if (options.inPlace) {
    if ("error" in tracked) {
      options.onLog?.(
        `warning: cannot check .context tracking (${tracked.error}); notes stay untracked`,
      );
    } else if (tracked.files.length > 0) {
      options.onLog?.(
        `warning: project tracks .context (${tracked.files.length} file(s)); conductor notes there are tracked by git (the runner does not commit in-place)`,
      );
    }
    return;
  }

  if ("error" in tracked) {
    throw new Error(`cannot check .context tracking in the worktree: ${tracked.error}`);
  }
  if (tracked.files.length > 0) {
    throw new Error("project tracks .context; conductor notes cannot be isolated");
  }
  configureWorktreeExcludes(workDir);
}

export function removeWorkdir(projectDir: string, workDir: string): void {
  // `prepareWorkdir` falls back to the project itself when git is unreadable.
  // Removing that path would delete the repository.
  if (path.resolve(workDir) === path.resolve(projectDir)) return;

  // The fallback below removes a directory recursively, so it may only ever
  // touch our own worktree root.
  const root = path.resolve(projectDir, ".deus", "worktrees");
  const target = path.resolve(workDir);
  if (!target.startsWith(`${root}${path.sep}`)) return;

  try {
    const repoRoot = git(projectDir, ["rev-parse", "--show-toplevel"]);
    git(repoRoot, ["worktree", "remove", "--force", workDir]);
  } catch {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
