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

/** Resolved fan-out settings for a single phase (`plan_review` or `verify`). */
export interface FanoutPhaseSettings {
  /** Number of read-only sessions; 1 disables fan-out for the phase. */
  n: number;
  partition: "area" | "angle";
  /** Layout rotation, not a model sampling seed. */
  seed: number;
  /** Angle pool; always present for `verify`, optional for `review`. */
  angles?: string[];
}

/** Resolved plan fan-out settings for the `planning` phase (mode B). */
export interface FanoutPlanSettings {
  /** Number of planner sessions; 1 disables fan-out for planning. */
  n: number;
  select: "rubric" | "off";
}

/** Resolved implement fan-out settings for the `implement` phase. */
export interface FanoutImplementSettings {
  /** Implementation mode; "C1" opts in, "off" keeps the previous behavior. */
  mode: "off" | "C1";
  /** Number of parallel implement sessions (team pool); 1..8. */
  maxParallel: number;
}

/** Opt-in fan-out configuration from `deus.json`. */
export interface FanoutSettings {
  review: FanoutPhaseSettings;
  verify: FanoutPhaseSettings;
  plan?: FanoutPlanSettings;
  implement?: FanoutImplementSettings;
}

/** Config errors that must fail closed before any session starts. */
export class FanoutInputError extends Error {
  constructor(
    readonly code: "invalid_input",
    message: string,
  ) {
    super(message);
    this.name = "FanoutInputError";
  }
}

/** Peer context modes for the coding team; values and type share one source. */
export const TEAM_PEER_CONTEXT_VALUES = ["off", "summary", "full"] as const;

/** How much neighboring-branch context the coding team sees. */
export type TeamPeerContext = (typeof TEAM_PEER_CONTEXT_VALUES)[number];

export interface DeusConfig {
  model?: string;
  modelProfile?: ModelProfile;
  /** Per-step model overrides for static pipelines, keyed by step id. */
  stepModels?: Record<string, string>;
  /** Opt-in agent binding for static pipeline steps, keyed by step id. */
  pipelineAgents?: Record<string, string>;
  /** Bounded swarm limits; CLI flags take precedence. */
  swarm?: SwarmSettings;
  /** Opt-in fan-out settings for `plan_review`/`verify`; absent means off. */
  fanout?: FanoutSettings;
  /** Team settings; absent means defaults (peer context off). */
  team?: { peerContext: TeamPeerContext };
  timeoutSeconds?: number;
  maxCost?: number;
  pipeline?: string;
  worktree?: boolean;
  merge?: boolean;
  /** Compare checks with the untouched worktree; defaults to true. */
  baseline?: boolean;
  /** Path to a permission policy, relative to the project root. */
  policy?: string;
  /** Path to a mission contract; pointer only, resolved by the CLI. */
  mission?: string;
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

const FANOUT_KEYS = ["review", "verify", "plan", "implement"] as const;
const FANOUT_PLAN_KEYS = ["n", "select"] as const;
const FANOUT_PHASE_KEYS = ["n", "partition", "seed", "angles"] as const;
const FANOUT_IMPLEMENT_KEYS = ["mode", "maxParallel"] as const;
const MAX_FANOUT_N = 5;
const MAX_FANOUT_ANGLES = 8;
const MAX_FANOUT_MAX_PARALLEL = 8;
const DEFAULT_VERIFY_ANGLES = ["spec", "regressions", "state", "security"];
const DEFAULT_FANOUT_MAX_PARALLEL = 3;

function invalidFanout(message: string): FanoutInputError {
  return new FanoutInputError("invalid_input", message);
}

function parseFanoutAngles(file: string, key: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FANOUT_ANGLES) {
    throw invalidFanout(
      `${file}: "${key}" must be an array of 1..${MAX_FANOUT_ANGLES} angles`,
    );
  }

  const seen = new Set<string>();
  const angles: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw invalidFanout(`${file}: "${key}" angles must be non-empty strings`);
    }
    if (/[\r\n]/.test(raw)) {
      throw invalidFanout(`${file}: "${key}" angles must not contain line breaks`);
    }
    const angle = raw.trim();
    if (seen.has(angle)) {
      throw invalidFanout(`${file}: "${key}" angles must be unique`);
    }
    seen.add(angle);
    angles.push(angle);
  }
  return angles;
}

function parseFanoutN(file: string, key: string, value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_FANOUT_N) {
    throw invalidFanout(`${file}: "${key}" must be an integer from 1 to ${MAX_FANOUT_N}`);
  }
  return value;
}

function parseFanoutSeed(file: string, key: string, value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalidFanout(`${file}: "${key}" must be null or a non-negative integer`);
  }
  return value;
}

function parseFanoutPartition(
  file: string,
  key: string,
  value: unknown,
  phase: "review" | "verify",
  fallback: "area" | "angle",
): "area" | "angle" {
  if (value === undefined) return fallback;
  if (phase === "verify") {
    if (value !== "angle") {
      throw invalidFanout(`${file}: "${key}.partition" must be "angle"`);
    }
    return "angle";
  }
  if (value !== "area" && value !== "angle") {
    throw invalidFanout(`${file}: "${key}.partition" must be "area" or "angle"`);
  }
  return value;
}

function parseFanoutPhase(
  file: string,
  phase: "review" | "verify",
  value: unknown,
): FanoutPhaseSettings {
  const key = `fanout.${phase}`;
  const defaults =
    phase === "review"
      ? ({ partition: "area", angles: undefined } as const)
      : ({ partition: "angle", angles: DEFAULT_VERIFY_ANGLES } as const);

  if (value === undefined) {
    return {
      n: 1,
      partition: defaults.partition,
      seed: 0,
      ...(defaults.angles ? { angles: [...defaults.angles] } : {}),
    };
  }
  if (!isRecord(value)) {
    throw invalidFanout(`${file}: "${key}" must be an object`);
  }

  for (const entry of Object.keys(value)) {
    if (!(FANOUT_PHASE_KEYS as readonly string[]).includes(entry)) {
      throw invalidFanout(`${file}: "${key}.${entry}" is not a known fanout key`);
    }
  }

  const n = parseFanoutN(file, `${key}.n`, value.n);
  const partition = parseFanoutPartition(file, key, value.partition, phase, defaults.partition);
  const seed = parseFanoutSeed(file, `${key}.seed`, value.seed);
  const angles =
    value.angles === undefined
      ? defaults.angles
        ? [...defaults.angles]
        : undefined
      : parseFanoutAngles(file, `${key}.angles`, value.angles);

  if (partition === "angle") {
    if (n > 1 && angles === undefined) {
      throw invalidFanout(
        `${file}: "${key}.angles" is required when partition is "angle" and n > 1`,
      );
    }
    if (n > 1 && angles !== undefined && n > angles.length) {
      throw invalidFanout(
        `${file}: "${key}.n" (${n}) must not exceed the angle pool size (${angles.length})`,
      );
    }
  }

  return { n, partition, seed, ...(angles !== undefined ? { angles } : {}) };
}

function parseFanoutPlan(file: string, value: unknown): FanoutPlanSettings {
  const key = "fanout.plan";
  if (!isRecord(value)) {
    throw invalidFanout(`${file}: "${key}" must be an object`);
  }

  for (const entry of Object.keys(value)) {
    if (!(FANOUT_PLAN_KEYS as readonly string[]).includes(entry)) {
      throw invalidFanout(`${file}: "${key}.${entry}" is not a known fanout key`);
    }
  }

  const n = parseFanoutN(file, `${key}.n`, value.n);
  let select: FanoutPlanSettings["select"] = "rubric";
  if (value.select !== undefined) {
    if (value.select !== "rubric" && value.select !== "off") {
      throw invalidFanout(
        `${file}: "${key}.select" must be "rubric" or "off"`,
      );
    }
    select = value.select;
  }
  if (n > 1 && select === "off") {
    throw invalidFanout(
      `${file}: "${key}.select" must be "rubric" when n > 1`,
    );
  }

  return { n, select };
}

function parseFanoutImplement(file: string, value: unknown): FanoutImplementSettings {
  const key = "fanout.implement";
  if (!isRecord(value)) {
    throw invalidFanout(`${file}: "${key}" must be an object`);
  }

  for (const entry of Object.keys(value)) {
    if (!(FANOUT_IMPLEMENT_KEYS as readonly string[]).includes(entry)) {
      throw invalidFanout(`${file}: "${key}.${entry}" is not a known fanout key`);
    }
  }

  let mode: FanoutImplementSettings["mode"] = "off";
  if (value.mode !== undefined) {
    if (value.mode !== "off" && value.mode !== "C1") {
      throw invalidFanout(`${file}: "${key}.mode" must be "off" or "C1"`);
    }
    mode = value.mode;
  }

  let maxParallel = DEFAULT_FANOUT_MAX_PARALLEL;
  if (value.maxParallel !== undefined) {
    if (
      typeof value.maxParallel !== "number" ||
      !Number.isInteger(value.maxParallel) ||
      value.maxParallel < 1 ||
      value.maxParallel > MAX_FANOUT_MAX_PARALLEL
    ) {
      throw invalidFanout(
        `${file}: "${key}.maxParallel" must be an integer from 1 to ${MAX_FANOUT_MAX_PARALLEL}`,
      );
    }
    maxParallel = value.maxParallel;
  }

  return { mode, maxParallel };
}

function parseFanout(file: string, value: unknown): FanoutSettings | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw invalidFanout(`${file}: "fanout" must be an object`);
  }

  for (const entry of Object.keys(value)) {
    if (!(FANOUT_KEYS as readonly string[]).includes(entry)) {
      throw invalidFanout(`${file}: "fanout.${entry}" is not a known fanout phase`);
    }
  }

  return {
    review: parseFanoutPhase(file, "review", value.review),
    verify: parseFanoutPhase(file, "verify", value.verify),
    ...(value.plan !== undefined ? { plan: parseFanoutPlan(file, value.plan) } : {}),
    ...(value.implement !== undefined
      ? { implement: parseFanoutImplement(file, value.implement) }
      : {}),
  };
}

const TEAM_KEYS = ["peerContext"] as const;

function parseTeam(file: string, value: unknown): { peerContext: TeamPeerContext } | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${file}: "team" must be an object`);
  }

  for (const entry of Object.keys(value)) {
    if (!(TEAM_KEYS as readonly string[]).includes(entry)) {
      throw new Error(`${file}: "team.${entry}" is not a known team key`);
    }
  }

  let peerContext: TeamPeerContext = "off";
  if (value.peerContext !== undefined) {
    if (!(TEAM_PEER_CONTEXT_VALUES as readonly unknown[]).includes(value.peerContext)) {
      throw new Error(
        `${file}: "team.peerContext" must be "off", "summary", or "full"`,
      );
    }
    peerContext = value.peerContext as TeamPeerContext;
  }

  return { peerContext };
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
    fanout: parseFanout(CONFIG_FILE, raw.fanout),
    team: parseTeam(CONFIG_FILE, raw.team),
    timeoutSeconds: optionalPositiveNumber(CONFIG_FILE, "timeoutSeconds", raw.timeoutSeconds),
    maxCost: optionalNumber(CONFIG_FILE, "maxCost", raw.maxCost),
    pipeline: optionalString(CONFIG_FILE, "pipeline", raw.pipeline),
    worktree: optionalBoolean(CONFIG_FILE, "worktree", raw.worktree),
    merge: optionalBoolean(CONFIG_FILE, "merge", raw.merge),
    baseline: optionalBoolean(CONFIG_FILE, "baseline", raw.baseline),
    policy: optionalString(CONFIG_FILE, "policy", raw.policy),
    mission: optionalString(CONFIG_FILE, "mission", raw.mission),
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
