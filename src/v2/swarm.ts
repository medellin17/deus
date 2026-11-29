import fs from "node:fs";
import path from "node:path";

import type { AgentRef } from "./agents.ts";
import type { OpenCodeClient } from "./client.ts";
import { SessionExecutor } from "./executor.ts";
import { gitFingerprint } from "./gitflow.ts";
import { acquireProjectLock } from "./lock.ts";
import { resolveStepModel, type ModelProfile } from "./model.ts";
import { READ_ONLY_RULES } from "./pipelines.ts";
import type { PermissionPolicy } from "./permissions.ts";
import { isCostKnown, preflightCostCap } from "./pricing.ts";
import { runDirFor, validateRunId } from "./pipeline.ts";
import type { AgentRegistry } from "./registry.ts";
import { recordStepSession } from "./sessions.ts";
import type { Executor, PipelineStepDef, StepExecution } from "./types.ts";
import { stripJsonFence } from "./verdict.ts";

/** Errors that are the operator's fault, reported as `error: <code>: <text>`. */
export class SwarmError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SwarmError";
  }
}

export interface SwarmLimits {
  maxHandoffs: number;
  maxIterations: number;
  executionTimeoutMs: number;
  nodeTimeoutMs: number;
}

export const DEFAULT_SWARM_LIMITS: SwarmLimits = {
  maxHandoffs: 3,
  maxIterations: 8,
  executionTimeoutMs: 900_000,
  nodeTimeoutMs: 120_000,
};

const SWARM_LIMIT_KEYS = [
  "maxHandoffs",
  "maxIterations",
  "executionTimeoutMs",
  "nodeTimeoutMs",
] as const;

/** Defaults plus explicit overrides; every limit must stay a positive integer. */
export function resolveSwarmLimits(partial: Partial<SwarmLimits> = {}): SwarmLimits {
  const limits: SwarmLimits = { ...DEFAULT_SWARM_LIMITS };
  for (const key of SWARM_LIMIT_KEYS) {
    const value = partial[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value <= 0) {
      throw new SwarmError("invalid_input", `swarm ${key} must be a positive integer`);
    }
    limits[key] = value;
  }
  return limits;
}

export type SwarmSeverity = "critical" | "major" | "minor" | "info";

export interface SwarmFinding {
  severity: SwarmSeverity;
  problem: string;
  recommendation: string;
}

export interface SwarmReport {
  summary: string;
  findings: SwarmFinding[];
  evidence: string[];
  openQuestions: string[];
}

export type SwarmAction = "continue" | "handoff" | "final";

export type SwarmMessage =
  | { action: "continue"; report: string; evidence: string[] }
  | { action: "handoff"; to: string; report: string; evidence: string[] }
  | { action: "final"; report: SwarmReport };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${where} must be a non-empty string`);
  }
  return value.trim();
}

function stringArray(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be an array`);
  return value.map((item, index) => requiredString(item, `${where}[${index}]`));
}

function parseFinding(value: unknown, index: number): SwarmFinding {
  const where = `report.findings[${index}]`;
  if (!isRecord(value)) throw new Error(`${where} must be an object`);

  const severity = value.severity;
  if (
    severity !== "critical" &&
    severity !== "major" &&
    severity !== "minor" &&
    severity !== "info"
  ) {
    throw new Error(`${where}.severity must be critical, major, minor or info`);
  }

  return {
    severity,
    problem: requiredString(value.problem, `${where}.problem`),
    recommendation: requiredString(value.recommendation, `${where}.recommendation`),
  };
}

/** Strict, fail-closed parser for the final swarm report. */
export function parseSwarmReport(value: unknown): SwarmReport {
  if (!isRecord(value)) throw new Error("report must be an object");

  if (!Array.isArray(value.findings)) throw new Error("report.findings must be an array");
  if (!Array.isArray(value.evidence)) throw new Error("report.evidence must be an array");
  if (!Array.isArray(value.openQuestions)) {
    throw new Error("report.openQuestions must be an array");
  }

  return {
    summary: requiredString(value.summary, "report.summary"),
    findings: value.findings.map(parseFinding),
    evidence: value.evidence.map((item, index) =>
      requiredString(item, `report.evidence[${index}]`),
    ),
    openQuestions: value.openQuestions.map((item, index) =>
      requiredString(item, `report.openQuestions[${index}]`),
    ),
  };
}

/**
 * One node's answer: continue with new context, hand off to an allowlisted
 * agent, or finish with the structured report. Anything else fails the swarm.
 */
export function parseSwarmMessage(text: string): SwarmMessage {
  const body = stripJsonFence(text);
  if (!body.startsWith("{") || !body.endsWith("}")) {
    throw new Error("swarm response must be one JSON object, optionally in one json fence");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw new Error(
      `swarm response is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(raw)) throw new Error("swarm response must be a JSON object");

  const action = raw.action;
  if (action === "final") {
    return { action, report: parseSwarmReport(raw.report) };
  }
  if (action !== "continue" && action !== "handoff") {
    throw new Error('swarm action must be "continue", "handoff" or "final"');
  }

  const report = requiredString(raw.report, "swarm report");
  const evidence = stringArray(raw.evidence, "swarm evidence");
  if (action === "handoff") {
    return {
      action,
      to: requiredString(raw.to, "swarm handoff target"),
      report,
      evidence,
    };
  }
  return { action, report, evidence };
}

export interface SwarmNodeRecord {
  index: number;
  agent: string;
  model: string;
  sessionID: string;
  status: "succeeded" | "failed";
  action?: SwarmAction;
  to?: string;
  report?: string;
  evidence: string[];
  error?: string;
  cost?: number;
  costKnown?: boolean;
  durationMs: number;
}

export type SwarmStatus = "running" | "succeeded" | "failed" | "interrupted";

export interface SwarmRunRecord {
  version: 1;
  kind: "swarm";
  runId: string;
  task: string;
  entryAgent: string;
  agents: string[];
  models: Record<string, string>;
  limits: SwarmLimits;
  status: SwarmStatus;
  reason?: string;
  report?: SwarmReport;
  nodes: SwarmNodeRecord[];
  iterations: number;
  handoffs: number;
  cost: number;
  costKnown: boolean;
  git: { before: string; after?: string; changed: boolean };
  startedAt: string;
  updatedAt: string;
}

export interface SwarmOptions {
  projectDir: string;
  /** Must match `^run-[0-9A-Za-z]+$`: it names the artifacts directory. */
  runId: string;
  task: string;
  entryAgent: string;
  /** Every agent a handoff may target; the entry agent must be included. */
  agents: string[];
  model: string;
  modelProfile?: ModelProfile;
  /** An explicit --model disables profile and frontmatter overrides. */
  modelExplicit?: boolean;
  registry?: AgentRegistry;
  /** Live agents, used to reject an unknown allowlist before any session. */
  liveAgents?: AgentRef[];
  policy?: PermissionPolicy;
  limits?: Partial<SwarmLimits>;
  maxCost?: number;
  signal?: AbortSignal;
  /** Test seam: replaces the session executor. */
  executor?: Executor;
  /** Test seam: replaces the wall clock. */
  now?: () => number;
  onProgress?: (message: string) => void;
}

export interface SwarmResult {
  runId: string;
  status: SwarmStatus;
  reason?: string;
  report?: SwarmReport;
  nodes: SwarmNodeRecord[];
  iterations: number;
  handoffs: number;
  cost: number;
  costKnown: boolean;
  gitChanged: boolean;
}

export function swarmExitCode(result: Pick<SwarmResult, "status">): number {
  return result.status === "succeeded" ? 0 : 1;
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf-8");
  fs.renameSync(tmp, file);
}

function formatCost(cost: number, costKnown: boolean): string {
  return costKnown ? `~$${cost.toFixed(4)}` : "unknown";
}

function renderReport(report: SwarmReport): string[] {
  const lines = ["## Final report", "", "### Summary", "", report.summary, "", "### Findings", ""];
  if (report.findings.length === 0) {
    lines.push("No findings.");
  } else {
    for (const finding of report.findings) {
      lines.push(
        `- **[${finding.severity}]** ${finding.problem}`,
        `  Recommendation: ${finding.recommendation}`,
      );
    }
  }

  lines.push("", "### Evidence", "");
  lines.push(...(report.evidence.length > 0 ? report.evidence.map((item) => `- ${item}`) : ["None."]));
  lines.push("", "### Open questions", "");
  lines.push(
    ...(report.openQuestions.length > 0
      ? report.openQuestions.map((item) => `- ${item}`)
      : ["None."]),
  );
  return lines;
}

function renderSwarmMarkdown(record: SwarmRunRecord): string {
  const lines: Array<string | undefined> = [
    "# Swarm report",
    "",
    `- Run: \`${record.runId}\``,
    `- Task: ${record.task}`,
    `- Entry: \`${record.entryAgent}\``,
    `- Allowlist: ${record.agents.map((agent) => `\`${agent}\``).join(", ")}`,
    `- Status: **${record.status}**`,
    record.reason ? `- Reason: ${record.reason}` : undefined,
    `- Iterations: ${record.iterations}/${record.limits.maxIterations}`,
    `- Handoffs: ${record.handoffs}/${record.limits.maxHandoffs}`,
    `- Cost: ${formatCost(record.cost, record.costKnown)}`,
    `- Git: ${record.git.changed ? "**changed**" : "unchanged"}`,
    "",
    "## Nodes",
    "",
    "| # | Agent | Model | Action | To | Status | Cost |",
    "|---|---|---|---|---|---|---|",
  ];

  for (const node of record.nodes) {
    lines.push(
      `| ${node.index} | ${node.agent} | ${node.model} | ${node.action ?? "-"} | ` +
        `${node.to ?? "-"} | ${node.status} | ${formatCost(node.cost ?? 0, node.costKnown === true)} |`,
    );
  }

  if (record.report !== undefined) {
    lines.push("", ...renderReport(record.report));
  } else {
    lines.push(
      "",
      "## Final report",
      "",
      record.status === "running" ? "Swarm is still running." : "No final report.",
    );
  }

  lines.push("", "## Node reports", "");
  if (record.nodes.length === 0) {
    lines.push("No nodes yet.");
  } else {
    for (const node of record.nodes) {
      const target = node.action === "handoff" && node.to ? ` → ${node.to}` : "";
      lines.push(
        `### ${node.index}. ${node.agent} (${node.action ?? node.status})${target}`,
        "",
        node.report ?? node.error ?? "(no report)",
        "",
      );
      if (node.evidence.length > 0) {
        lines.push("Evidence:", ...node.evidence.map((item) => `- ${item}`), "");
      }
    }
  }

  return `${lines.filter((line): line is string => line !== undefined).join("\n")}\n`;
}

/** The record is written after every node, so an abort still leaves evidence. */
function writeSwarmArtifacts(projectDir: string, record: SwarmRunRecord): void {
  const dir = runDirFor(projectDir, record.runId);
  writeAtomic(path.join(dir, "swarm.json"), `${JSON.stringify(record, null, 2)}\n`);
  writeAtomic(path.join(dir, "swarm.md"), renderSwarmMarkdown(record));
}

function modelForAgent(options: SwarmOptions, agent: string): string {
  const step: PipelineStepDef = { id: `swarm-${agent}`, agent, task: "" };
  return resolveStepModel({
    step,
    explicitModel: options.modelExplicit ? options.model : undefined,
    profile: options.modelProfile,
    registry: options.registry,
    fallback: options.model,
  });
}

function resolveModels(options: SwarmOptions): Record<string, string> {
  return Object.fromEntries(options.agents.map((agent) => [agent, modelForAgent(options, agent)]));
}

function assertLiveAgents(agents: string[], live: AgentRef[] | undefined): void {
  if (live === undefined) return;
  const known = new Set(live.map((agent) => agent.id));
  for (const agent of agents) {
    if (known.has(agent)) continue;
    const available = [...known].sort().join(", ") || "none";
    throw new SwarmError(
      "unknown_agent",
      `swarm agent "${agent}" is not available; available agents: ${available}`,
    );
  }
}

const MAX_HISTORY_REPORT_CHARS = 2_000;

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function formatHistory(nodes: SwarmNodeRecord[]): string {
  if (nodes.length === 0) return "(пока пусто)";
  return nodes
    .map((node) => {
      const target = node.action === "handoff" && node.to ? ` → ${node.to}` : "";
      const body = node.report ?? node.error ?? "(нет отчёта)";
      return `### ${node.index}. ${node.agent} (${node.action ?? node.status})${target}\n\n${clip(body, MAX_HISTORY_REPORT_CHARS)}`;
    })
    .join("\n\n");
}

interface PromptInput {
  task: string;
  agent: string;
  index: number;
  limits: SwarmLimits;
  handoffs: number;
  agents: string[];
  history: string;
}

function swarmPrompt(input: PromptInput): string {
  return `Ты — узел ограниченного read-only swarm. Исследуй задачу и передай управление или заверши.

## Задача

${input.task}

## Твой узел

- Агент: ${input.agent}
- Итерация: ${input.index} из ${input.limits.maxIterations}
- Allowlist для handoff: ${input.agents.join(", ")}
- Сделано handoff: ${input.handoffs} из ${input.limits.maxHandoffs}

## Что уже выяснили

${input.history}

## Действия

- continue — продолжить самому с новым контекстом.
- handoff — передать другому агенту из allowlist (поле to).
- final — завершить swarm и вернуть итоговый отчёт.

## Правила

- Только чтение: не меняй файлы, не запускай команды, не коммить.
- Проверяй конкурирующие гипотезы по коду и не выдумывай evidence.
- Верни один JSON-объект, без текста вокруг; один json-fence допустим.

## Формат

continue: {"action":"continue","report":"что выяснено","evidence":["файл:строка"]}
handoff: {"action":"handoff","to":"reviewer","report":"что выяснено","evidence":["файл:строка"]}
final: {"action":"final","report":{"summary":"...","findings":[{"severity":"critical|major|minor|info","problem":"...","recommendation":"..."}],"evidence":["..."],"openQuestions":["..."]}}`;
}

function nodeFrom(
  index: number,
  agent: string,
  model: string,
  execution: StepExecution,
): SwarmNodeRecord {
  return {
    index,
    agent,
    model,
    sessionID: execution.sessionID,
    status: execution.status,
    evidence: [],
    error: execution.error,
    cost: execution.cost,
    costKnown: isCostKnown(execution),
    durationMs: execution.durationMs,
  };
}

function addNodeCost(record: SwarmRunRecord, node: SwarmNodeRecord): void {
  record.cost += node.cost ?? 0;
  if (node.costKnown !== true) record.costKnown = false;
}

/** One public entry: validate, take the project lock, converse, persist. */
export async function runSwarm(
  client: OpenCodeClient,
  options: SwarmOptions,
): Promise<SwarmResult> {
  const task = options.task.trim();
  if (task.length === 0) throw new SwarmError("invalid_input", "--swarm requires a task");

  validateRunId(options.runId);
  const entryAgent = options.entryAgent.trim();
  if (entryAgent.length === 0) {
    throw new SwarmError("invalid_input", "swarm entry agent must be non-empty");
  }

  const agents = [...new Set(options.agents.map((agent) => agent.trim()).filter(Boolean))];
  if (agents.length === 0) {
    throw new SwarmError("invalid_input", "swarm allowlist must contain at least one agent");
  }
  if (!agents.includes(entryAgent)) {
    throw new SwarmError(
      "invalid_input",
      `swarm entry agent "${entryAgent}" is not in the allowlist (${agents.join(", ")})`,
    );
  }
  assertLiveAgents(agents, options.liveAgents);

  const limits = resolveSwarmLimits(options.limits);
  const models = resolveModels({ ...options, agents });
  preflightCostCap(options.maxCost, [...new Set(Object.values(models))], "swarm");

  const lock = acquireProjectLock(options.projectDir, options.runId, "swarm");
  try {
    const before = gitFingerprint(options.projectDir);
    if (before === undefined) {
      throw new SwarmError(
        "invalid_input",
        `--swarm requires a readable git repository: ${options.projectDir}`,
      );
    }

    const executor =
      options.executor ??
      new SessionExecutor(client, {
        model: options.model,
        policy: options.policy,
        onLog: (line) => options.onProgress?.(line),
        modelFor: (step) => models[step.agent],
      });
    const now = options.now ?? Date.now;
    const startedAt = new Date().toISOString();
    const deadline = now() + limits.executionTimeoutMs;
    const record: SwarmRunRecord = {
      version: 1,
      kind: "swarm",
      runId: options.runId,
      task,
      entryAgent,
      agents,
      models,
      limits,
      status: "running",
      nodes: [],
      iterations: 0,
      handoffs: 0,
      cost: 0,
      costKnown: true,
      git: { before, changed: false },
      startedAt,
      updatedAt: startedAt,
    };

    const persist = (): void => {
      record.updatedAt = new Date().toISOString();
      try {
        writeSwarmArtifacts(options.projectDir, record);
      } catch (error) {
        options.onProgress?.(
          `warning: cannot write swarm artifacts: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    };
    persist();

    options.onProgress?.(
      `entry ${entryAgent}; allowlist ${agents.join(",")}; models ${Object.entries(models)
        .map(([agent, model]) => `${agent}=${model}`)
        .join(",")}`,
    );

    const agentSet = new Set(agents);
    const edges = new Set<string>();
    let current = entryAgent;
    let handoffs = 0;
    let finalReport: SwarmReport | undefined;
    let status: SwarmStatus = "failed";
    let reason: string | undefined;

    for (let index = 1; index <= limits.maxIterations; index++) {
      if (options.signal?.aborted) {
        status = "interrupted";
        reason = "run interrupted";
        break;
      }

      const remaining = deadline - now();
      if (remaining <= 0) {
        reason = `execution timeout after ${limits.executionTimeoutMs}ms`;
        break;
      }

      const step: PipelineStepDef = {
        id: `swarm-${index}`,
        agent: current,
        task: "",
        permissions: READ_ONLY_RULES,
      };
      const execution = await executor.run({
        step,
        prompt: swarmPrompt({
          task,
          agent: current,
          index,
          limits,
          handoffs,
          agents,
          history: formatHistory(record.nodes),
        }),
        runId: options.runId,
        index: index - 1,
        workDir: options.projectDir,
        timeoutMs: Math.min(limits.nodeTimeoutMs, remaining),
        signal: options.signal,
      });

      if (execution.sessionID) {
        // Same session trace as team steps: wake and follow-up can find it.
        recordStepSession(options.projectDir, options.runId, {
          stepId: `swarm-${index}`,
          sessionID: execution.sessionID,
          agent: current,
        });
      }

      const node = nodeFrom(index, current, models[current] ?? options.model, execution);
      record.nodes.push(node);
      record.iterations = index;
      addNodeCost(record, node);

      if (options.signal?.aborted) {
        status = "interrupted";
        reason = "run interrupted";
      } else if (execution.status !== "succeeded") {
        reason = execution.error ?? "swarm node failed";
      } else if (options.maxCost !== undefined && !record.costKnown) {
        reason = "cost is unknown; --max-cost cannot be enforced safely";
      } else if (options.maxCost !== undefined && record.cost >= options.maxCost) {
        reason = `cost cap reached (${formatCost(record.cost, record.costKnown)}), stopping`;
      }

      if (reason === undefined && status === "failed") {
        try {
          const message = parseSwarmMessage(execution.text);
          node.action = message.action;

          if (message.action === "final") {
            node.report = message.report.summary;
            finalReport = message.report;
            status = "succeeded";
          } else {
            node.report = message.report;
            node.evidence = message.evidence;

            if (message.action === "handoff") {
              node.to = message.to;
              if (!agentSet.has(message.to)) {
                reason = `handoff target "${message.to}" is not in the allowlist (${agents.join(", ")})`;
              } else {
                handoffs++;
                if (handoffs > limits.maxHandoffs) {
                  reason = `maxHandoffs ${limits.maxHandoffs} exceeded`;
                } else {
                  const edge = `${current}->${message.to}`;
                  if (edges.has(edge)) {
                    reason = `repeated handoff ${current} → ${message.to}`;
                  } else {
                    edges.add(edge);
                    current = message.to;
                  }
                }
              }
            }
          }
        } catch (error) {
          node.error = error instanceof Error ? error.message : String(error);
          reason = `invalid swarm response: ${node.error}`;
        }
      }

      record.handoffs = handoffs;
      persist();
      options.onProgress?.(
        `node ${index}: ${node.agent} ${node.action ?? node.status}` +
          `${node.to ? ` → ${node.to}` : ""}` +
          `${node.cost !== undefined ? ` cost=${formatCost(node.cost, node.costKnown === true)}` : ""}` +
          `${reason ? ` (${reason})` : ""}`,
      );

      if (status === "succeeded" || reason !== undefined) break;
    }

    if (status === "failed" && reason === undefined && finalReport === undefined) {
      reason = `no final report after ${record.iterations} iteration(s)`;
    }

    const after = gitFingerprint(options.projectDir);
    const changed = after === undefined || after !== before;
    if (changed) {
      status = "failed";
      reason = `project files changed during swarm${reason ? `; ${reason}` : ""}`;
    }

    record.status = status;
    record.reason = reason;
    record.report = finalReport;
    record.git.after = after;
    record.git.changed = changed;
    persist();

    return {
      runId: record.runId,
      status,
      reason,
      report: finalReport,
      nodes: record.nodes,
      iterations: record.iterations,
      handoffs: record.handoffs,
      cost: record.cost,
      costKnown: record.costKnown,
      gitChanged: changed,
    };
  } finally {
    lock.release();
  }
}
