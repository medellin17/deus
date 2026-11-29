import fs from "node:fs";
import path from "node:path";

import { isModelRef, type ModelProfile } from "./model.ts";
import type { CheckCommand } from "./types.ts";

export const CONFIG_FILE = "deus.json";

/** Limits of one bounded read-only swarm run. */
export interface SwarmSettings {
  maxHandoffs?: number;
  maxIterations?: number;
  executionTimeoutMs?: number;
  nodeTimeoutMs?: number;
}

export interface DeusConfig {
  model?: string;
  modelProfile?: ModelProfile;
  /** Per-step model overrides for static pipelines, keyed by step id. */
  stepModels?: Record<string, string>;
  /** Opt-in agent binding for static pipeline steps, keyed by step id. */
  pipelineAgents?: Record<string, string>;
  /** Bounded swarm limits; CLI flags take precedence. */
  swarm?: SwarmSettings;
  timeoutSeconds?: number;
  maxCost?: number;
  pipeline?: string;
  worktree?: boolean;
  merge?: boolean;
  /** Compare checks with the untouched worktree; defaults to true. */
  baseline?: boolean;
  /** Path to a permission policy, relative to the project root. */
  policy?: string;
  /** Named checks; a value may be a single command or a chain of commands. */
  checks?: CheckCommand[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(file: string, key: string, value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${file}: "${key}" must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(file: string, key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(file, key, value);
}

function optionalNumber(file: string, key: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${file}: "${key}" must be a non-negative number`);
  }
  return value;
}

function optionalPositiveNumber(
  file: string,
  key: string,
  value: unknown,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${file}: "${key}" must be a positive number`);
  }
  return value;
}

function optionalBoolean(file: string, key: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`${file}: "${key}" must be true or false`);
  }
  return value;
}

function parseModelProfile(file: string, value: unknown): ModelProfile | undefined {
  if (value === undefined) return undefined;
  if (value !== "default" && value !== "local") {
    throw new Error(`${file}: "modelProfile" must be "default" or "local"`);
  }
  return value;
}

function parseStepModels(file: string, value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${file}: "stepModels" must be an object of step id → model`);
  }

  const entries: Array<[string, string]> = [];
  for (const [stepId, raw] of Object.entries(value)) {
    if (stepId.trim().length === 0) {
      throw new Error(`${file}: "stepModels" keys must be non-empty step ids`);
    }
    const model = requiredString(file, `stepModels.${stepId}`, raw);
    if (!isModelRef(model)) {
      throw new Error(`${file}: "stepModels.${stepId}" has an invalid model reference`);
    }
    entries.push([stepId, model]);
  }
  return Object.fromEntries(entries);
}

function parsePipelineAgents(
  file: string,
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${file}: "pipelineAgents" must be an object of step id → agent id`);
  }

  const entries: Array<[string, string]> = [];
  for (const [stepId, raw] of Object.entries(value)) {
    if (stepId.trim().length === 0) {
      throw new Error(`${file}: "pipelineAgents" keys must be non-empty step ids`);
    }
    entries.push([stepId, requiredString(file, `pipelineAgents.${stepId}`, raw)]);
  }
  return Object.fromEntries(entries);
}

function optionalPositiveInteger(
  file: string,
  key: string,
  value: unknown,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${file}: "${key}" must be a positive integer`);
  }
  return value;
}

const SWARM_KEYS = [
  "maxHandoffs",
  "maxIterations",
  "executionTimeoutMs",
  "nodeTimeoutMs",
] as const;

function parseSwarm(file: string, value: unknown): SwarmSettings | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${file}: "swarm" must be an object`);
  }

  for (const key of Object.keys(value)) {
    if (!(SWARM_KEYS as readonly string[]).includes(key)) {
      throw new Error(`${file}: "swarm.${key}" is not a known limit`);
    }
  }

  const settings: SwarmSettings = {};
  for (const key of SWARM_KEYS) {
    const parsed = optionalPositiveInteger(file, `swarm.${key}`, value[key]);
    if (parsed !== undefined) settings[key] = parsed;
  }
  return settings;
}

function parseChecks(file: string, value: unknown): CheckCommand[] | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${file}: "checks" must be an object of name → command`);
  }

  const checks: CheckCommand[] = [];
  for (const [name, raw] of Object.entries(value)) {
    const commands = Array.isArray(raw) ? raw : [raw];
    if (commands.length === 0) {
      throw new Error(`${file}: check "${name}" must contain at least one command`);
    }
    for (const command of commands) {
      if (typeof command !== "string" || command.trim().length === 0) {
        throw new Error(`${file}: check "${name}" must be a non-empty string`);
      }
    }
    checks.push({ name, command: commands.map((command) => command.trim()).join(" && ") });
  }

  return checks;
}

/**
 * Reads `deus.json` from the project root. A missing file is not an error:
 * the runner falls back to built-in defaults and auto-detected checks.
 */
export function loadConfig(projectDir: string): DeusConfig {
  const file = path.join(projectDir, CONFIG_FILE);
  if (!fs.existsSync(file)) return {};

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    throw new Error(
      `${CONFIG_FILE}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isRecord(raw)) {
    throw new Error(`${CONFIG_FILE}: expected a JSON object`);
  }

  const model = optionalString(CONFIG_FILE, "model", raw.model);
  if (model !== undefined && !isModelRef(model)) {
    throw new Error(`${CONFIG_FILE}: "model" has an invalid model reference`);
  }

  return {
    model,
    modelProfile: parseModelProfile(CONFIG_FILE, raw.modelProfile),
    stepModels: parseStepModels(CONFIG_FILE, raw.stepModels),
    pipelineAgents: parsePipelineAgents(CONFIG_FILE, raw.pipelineAgents),
    swarm: parseSwarm(CONFIG_FILE, raw.swarm),
    timeoutSeconds: optionalPositiveNumber(CONFIG_FILE, "timeoutSeconds", raw.timeoutSeconds),
    maxCost: optionalNumber(CONFIG_FILE, "maxCost", raw.maxCost),
    pipeline: optionalString(CONFIG_FILE, "pipeline", raw.pipeline),
    worktree: optionalBoolean(CONFIG_FILE, "worktree", raw.worktree),
    merge: optionalBoolean(CONFIG_FILE, "merge", raw.merge),
    baseline: optionalBoolean(CONFIG_FILE, "baseline", raw.baseline),
    policy: optionalString(CONFIG_FILE, "policy", raw.policy),
    checks: parseChecks(CONFIG_FILE, raw.checks),
  };
}

function readPackageScripts(projectDir: string): Record<string, unknown> | undefined {
  const file = path.join(projectDir, "package.json");
  if (!fs.existsSync(file)) return undefined;

  try {
    const pkg = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    if (!isRecord(pkg) || !isRecord(pkg.scripts)) return undefined;
    return pkg.scripts;
  } catch {
    return undefined;
  }
}

const NPM_NO_TEST = /no test specified/i;

/**
 * Minimal auto-detection: only the test script. Lint and build are opt-in via
 * `deus.json`, because a pre-existing lint failure would otherwise block every
 * run in the project.
 */
export function detectChecks(projectDir: string): CheckCommand[] {
  const scripts = readPackageScripts(projectDir);
  if (!scripts) return [];

  const test = scripts.test;
  if (typeof test === "string" && test.trim() && !NPM_NO_TEST.test(test)) {
    return [{ name: "test", command: "npm test" }];
  }

  return [];
}

export function resolveChecks(
  config: DeusConfig,
  projectDir: string,
): CheckCommand[] {
  return config.checks ?? detectChecks(projectDir);
}
