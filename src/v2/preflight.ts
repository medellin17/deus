import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CheckCommand, GateResult } from "./types.ts";

export interface PreflightMissing {
  executable: string;
  /** Names of the gate checks that need this executable. */
  checks: string[];
}

export type PreflightResult =
  | { ok: true }
  | { ok: false; missing: PreflightMissing[] };

const BUILTINS = new Set([":", "true", "false", "cd", "export", "set", "source", "."]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Splits a shell command into segments on `&&`, `||`, `;`, `|` and newlines.
 * Separators inside quotes, backslash escapes, `$(…)` and backticks do not
 * split, so `node -e "a; b"` stays one segment.
 */
function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let escape = false;
  // Stack of outer double-quote states for each open `$(…)`.
  const substitutions: boolean[] = [];

  const flush = (): void => {
    segments.push(current);
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escape = true;
      current += ch;
      continue;
    }
    if (!inSingle && !inBacktick && ch === "$" && command[i + 1] === "(") {
      substitutions.push(inDouble);
      inDouble = false;
      inSingle = false;
      current += "$(";
      i += 1;
      continue;
    }
    if (
      substitutions.length > 0 &&
      !inSingle &&
      !inDouble &&
      !inBacktick &&
      ch === ")"
    ) {
      inDouble = substitutions.pop() ?? false;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble && !inBacktick) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === "`" && !inSingle) {
      inBacktick = !inBacktick;
      current += ch;
      continue;
    }
    const atTopLevel = !inSingle && !inDouble && !inBacktick && substitutions.length === 0;
    if (atTopLevel) {
      if (ch === "&" && command[i + 1] === "&") {
        flush();
        i += 1;
        continue;
      }
      if (ch === "|") {
        flush();
        if (command[i + 1] === "|") i += 1;
        continue;
      }
      if (ch === ";" || ch === "\n") {
        flush();
        continue;
      }
    }
    current += ch;
  }
  flush();
  return segments;
}

/** Skips a `$(…)` body starting just after the opening `$(`; returns the index past `)`. */
function skipSubstitution(text: string, start: number): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let escape = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escape = true;
      continue;
    }
    if (ch === "'" && !inDouble && !inBacktick) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && !inBacktick) inDouble = !inDouble;
    else if (ch === "`" && !inSingle) inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick && ch === "(") depth += 1;
    else if (!inSingle && !inDouble && !inBacktick && ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/**
 * Tokenizes one segment, removing quotes and escapes. `$(…)` and backtick
 * bodies collapse to a placeholder so their inner commands are never resolved
 * (the accepted D11 blind spot).
 */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let has = false;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let escape = false;

  const push = (): void => {
    if (has) tokens.push(current);
    current = "";
    has = false;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escape) {
      current += ch;
      has = true;
      escape = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      has = true;
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      has = true;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      has = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      has = true;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      has = true;
      continue;
    }
    if (ch === "`" && !inDouble) {
      inBacktick = true;
      has = true;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      i = skipSubstitution(segment, i + 2) - 1;
      current += "\u0000";
      has = true;
      continue;
    }
    if (!inDouble && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
      push();
      continue;
    }
    current += ch;
    has = true;
  }
  push();
  return tokens;
}

const SUDO_ARG_FLAGS = new Set(["-u", "--user", "-g", "--group", "-h", "--host", "-p"]);
const TIMEOUT_ARG_FLAGS = new Set(["-k", "--kill-after", "-s", "--signal"]);

/** Tokens after `index`, skipping flags and (for the listed flags) their arguments. */
function skipFlags(tokens: readonly string[], index: number, argFlags: ReadonlySet<string>): number {
  let i = index;
  while (i < tokens.length && tokens[i].startsWith("-") && tokens[i] !== "-") {
    if (argFlags.has(tokens[i])) i += 1;
    i += 1;
  }
  return i;
}

/**
 * Executables of one segment.
 *
 * Wrapper rule (step-3 unit expectations are normative over the step-1 prose):
 * `env` is dropped with its assignments/flags, while `sudo`/`timeout` stay in
 * the list alongside the command they wrap; `command`/`exec`/`nice`/`nohup`
 * are dropped and only the wrapped command counts.
 */
function segmentExecutables(tokens: readonly string[]): string[] {
  let i = 0;
  for (;;) {
    while (i < tokens.length && tokens[i] === "!") i += 1;
    if (i < tokens.length && tokens[i].startsWith("!") && tokens[i].length > 1) {
      tokens = [...tokens];
      (tokens as string[])[i] = tokens[i].slice(1);
    }
    while (i < tokens.length && ASSIGNMENT.test(tokens[i])) i += 1;
    if (i < tokens.length && tokens[i] === "!") continue;
    break;
  }
  if (i >= tokens.length) return [];

  const first = tokens[i];
  if (first === "") return segmentExecutables(tokens.slice(i + 1));

  if (first === "env") {
    let j = i + 1;
    for (;;) {
      j = skipFlags(tokens, j, new Set(["-u", "--unset", "-C", "--chdir"]));
      if (j < tokens.length && ASSIGNMENT.test(tokens[j])) {
        j += 1;
        continue;
      }
      break;
    }
    return segmentExecutables(tokens.slice(j));
  }
  if (first === "sudo") {
    let j = skipFlags(tokens, i + 1, SUDO_ARG_FLAGS);
    while (j < tokens.length && ASSIGNMENT.test(tokens[j])) j += 1;
    return ["sudo", ...segmentExecutables(tokens.slice(j))];
  }
  if (first === "timeout") {
    let j = skipFlags(tokens, i + 1, TIMEOUT_ARG_FLAGS);
    // The token after the flags is the duration, not a command.
    if (j < tokens.length) j += 1;
    return ["timeout", ...segmentExecutables(tokens.slice(j))];
  }
  if (first === "command" || first === "exec" || first === "nice" || first === "nohup") {
    const argFlags = first === "nice" ? new Set(["-n"]) : new Set<string>();
    return segmentExecutables(tokens.slice(skipFlags(tokens, i + 1, argFlags)));
  }
  if (BUILTINS.has(first)) return [];
  const base = first.includes("/") ? first.slice(first.lastIndexOf("/") + 1) : first;
  if (SHELLS.has(base)) return [first];
  return [first];
}

/**
 * First executable of every segment of a shell command, deduplicated in
 * order of first appearance. Commands inside `$(…)`/backticks, `xargs` and
 * `find -exec` are intentionally not resolved (D11 blind spot).
 */
export function checkCommandExecutables(command: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const segment of splitSegments(command)) {
    for (const executable of segmentExecutables(tokenizeSegment(segment))) {
      if (!seen.has(executable)) {
        seen.add(executable);
        result.push(executable);
      }
    }
  }
  return result;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function executablePresent(name: string, cwd: string): boolean {
  if (name === "") return false;
  if (name === "~" || name.startsWith("~/")) {
    const resolved =
      name === "~" ? os.homedir() : path.join(os.homedir(), name.slice(2));
    return isExecutableFile(resolved);
  }
  if (name.includes("/")) {
    const resolved = path.isAbsolute(name) ? name : path.resolve(cwd, name);
    return isExecutableFile(resolved);
  }
  try {
    execFileSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", name], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/** Executables already proven by a passed gate or baseline in this run. */
export function confirmedExecutables(
  gates: Iterable<GateResult | undefined>,
): Set<string> {
  const confirmed = new Set<string>();
  for (const gate of gates) {
    if (gate?.status !== "passed") continue;
    for (const check of gate.checks ?? []) {
      if (check.status !== "passed") continue;
      for (const executable of checkCommandExecutables(check.command)) {
        confirmed.add(executable);
      }
    }
  }
  return confirmed;
}

export function resolveCheckPreflight(
  checks: readonly CheckCommand[],
  cwd: string,
  confirmed: ReadonlySet<string>,
): PreflightResult {
  const missing = new Map<string, PreflightMissing>();
  for (const check of checks) {
    for (const executable of checkCommandExecutables(check.command)) {
      if (confirmed.has(executable)) continue;
      if (executablePresent(executable, cwd)) continue;
      const entry = missing.get(executable) ?? { executable, checks: [] };
      if (!entry.checks.includes(check.name)) entry.checks.push(check.name);
      missing.set(executable, entry);
    }
  }
  if (missing.size === 0) return { ok: true };
  return { ok: false, missing: [...missing.values()] };
}
