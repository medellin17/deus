import fs from "node:fs";
import path from "node:path";

import type { AgentWorkspace } from "./registry.ts";
import type { PipelineStepDef } from "./types.ts";

/**
 * A step whose overlay does not deny every write is treated as write-enabled.
 * Only a full read-only overlay (`edit * deny` with no wider `edit`/`shell`
 * rule) counts as read-only, so `deny *` plus a narrow `allow` stays write.
 */
export function isWriteStep(step: PipelineStepDef): boolean {
  const rules = step.permissions;
  if (rules === undefined) return true;

  const deniesAllEdits = rules.some(
    (rule) => rule.action === "edit" && rule.resource === "*" && rule.effect === "deny",
  );
  const widens = rules.some(
    (rule) =>
      (rule.action === "edit" || rule.action === "shell") &&
      (rule.effect === "allow" || rule.effect === "ask"),
  );
  return !deniesAllEdits || widens;
}

export class WorkspaceError extends Error {}

/**
 * Resolves the session working directory for an agent policy.
 *
 * `inherit` and `read-only` return the caller's workDir unchanged so artifacts
 * do not start printing a path just because workDir has a symlink in it.
 * A `path` policy must exist, be a directory and stay inside the real workDir.
 */
export function resolveSessionDirectory(
  workDir: string,
  workspace: AgentWorkspace | undefined,
  agent = "agent",
): string {
  let realWorkDir: string;
  try {
    realWorkDir = fs.realpathSync(workDir);
  } catch {
    throw new WorkspaceError(`${agent}: work dir does not exist: ${workDir}`);
  }
  if (!fs.statSync(realWorkDir).isDirectory()) {
    throw new WorkspaceError(`${agent}: work dir is not a directory: ${workDir}`);
  }

  if (workspace === undefined || workspace.kind !== "path") return workDir;

  const candidate = path.resolve(workDir, workspace.path);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new WorkspaceError(
      `${agent}: workspace does not exist: ${workspace.path} (resolved to ${candidate})`,
    );
  }
  if (!stat.isDirectory()) {
    throw new WorkspaceError(`${agent}: workspace is not a directory: ${workspace.path}`);
  }

  const realCandidate = fs.realpathSync(candidate);
  if (realCandidate !== realWorkDir && !realCandidate.startsWith(realWorkDir + path.sep)) {
    throw new WorkspaceError(
      `${agent}: workspace escapes the run directory: ${workspace.path}`,
    );
  }
  return candidate;
}
